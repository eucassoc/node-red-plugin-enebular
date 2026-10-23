import { createPublicKey } from "node:crypto";
import { fingerprint, seal } from "../crypto/sealed";
import { getAgent, getAgentLogs, LOG_MAX_PAGES, putAgentEnv } from "../enebular/api";
import { describeError } from "../enebular/client";
import type { LocalStore } from "../store/files";
import type { PendingCleanup } from "./cleanup";
import type { Vault } from "../store/vault";
import type { Session } from "./session";

const PREFIX = "[enebular-plugin] ";
// enebular rejects agent env names starting with "ENEBULAR_" (PUT env-variables answers HTTP 400, verified), hence NRPE_.
// NRPE_PLUGIN=1 always stays, so the env set sent to enebular is never empty.
const ENV_MARK = "NRPE_PLUGIN";
const ENV_CRED = "NRPE_PLUGIN_CRED";
const MAX_ENV_VALUE_BYTES = 8000;
const REMOVE_ATTEMPTS = 3;
const REMOVE_RETRY_MS = 1000;
const ID = /^[A-Za-z0-9_-]+$/;
const HANDED_OFF_FILE = "handed-off.json";
/** Agent log timestamps come from another clock: log windows start this much before our own send/start time (R11). */
export const LOG_SKEW_MS = 60_000;
/** How far back the pre-handoff key refresh looks for the agent's boot-time pubkey line (keys are stored once learned). */
export const KEY_LOOKBACK_MS = 6 * 60 * 60_000;
/** The agent-list refresh (GET /agents, every sidebar refresh, all agents) looks back only this far. */
export const KEY_LIST_LOOKBACK_MS = 30 * 60_000;
export type Warn = (msg: string) => void;

/**
 * Normalizes an agent log timestamp to epoch ms. enebular returns epoch-ms numbers (verified); also accept
 * seconds or ms numbers, numeric strings and ISO strings; anything unparsable returns undefined.
 */
export function logTimeMs(t: unknown): number | undefined {
  let n: number;
  let numeric = true;
  if (typeof t === "number") n = t;
  else if (typeof t === "string" && t.trim() !== "") {
    if (/^\s*-?\d+(\.\d+)?\s*$/.test(t)) n = Number(t);
    else { n = Date.parse(t); numeric = false; }
  } else return undefined;
  if (!Number.isFinite(n)) return undefined;
  return numeric && n < 1e12 ? n * 1000 : n;
}

/** Keeps log lines at or after `sinceMs` (minus slack); lines with an unparsable timestamp are kept (treated as fresh). */
export function logsSince<T extends { timestamp: unknown }>(logs: T[], sinceMs: number): T[] {
  return logs.filter((l) => {
    const t = logTimeMs(l.timestamp);
    return t === undefined || t >= sinceMs;
  });
}

export type PluginLines = {
  pubkey?: string;
  /** The plugin version the agent printed at boot (`[enebular-plugin] version <x>`). */
  version?: string;
  acks: { flowId: string; sentAt: number }[];
  install?: { ok: boolean; detail: string };
};

/** Parses the agent's `[enebular-plugin] ...` log lines. The latest pubkey / install line wins; all acks are kept. */
export function parsePluginLines(logs: { message: string; timestamp: number }[]): PluginLines {
  const out: PluginLines = { acks: [] };
  const key = (l: { timestamp: number }) => logTimeMs(l.timestamp) ?? Number.MAX_SAFE_INTEGER;
  const ordered = logs.map((l, i) => ({ l, i })).sort((a, b) => key(a.l) - key(b.l) || a.i - b.i);
  for (const { l } of ordered) {
    for (const raw of String(l.message).split("\n")) {
      // The agent logs asset-script output as "Output: <line>" (file-asset execSpawn), so accept that prefix too.
      const line = raw.trim().replace(/^Output:\s+/, "");
      if (!line.startsWith(PREFIX)) continue;
      const rest = line.slice(PREFIX.length);
      const sp = rest.indexOf(" ");
      const kind = sp < 0 ? rest : rest.slice(0, sp);
      const arg = sp < 0 ? "" : rest.slice(sp + 1).trim();
      if (kind === "pubkey" && arg) out.pubkey = arg;
      else if (kind === "version" && /^[0-9A-Za-z.+-]{1,64}$/.test(arg)) out.version = arg;
      else if (kind === "cred-ack") {
        const [flowId, at] = arg.split(/\s+/);
        const sentAt = Number(at);
        if (flowId && at !== undefined && Number.isFinite(sentAt)) out.acks.push({ flowId, sentAt });
      } else if (kind === "install-ok") out.install = { ok: true, detail: arg };
      else if (kind === "install-fail") out.install = { ok: false, detail: arg };
    }
  }
  return out;
}

export type AgentKey = { publicKey: string; fingerprint: string; firstSeen: string; version?: string };
/** keyChanged: the agent now reports another key than the pinned one (newPublicKey / newFingerprint). */
export type AgentKeyResult = AgentKey & { keyChanged?: boolean; newPublicKey?: string; newFingerprint?: string };

const FILE = "agents.json";

function validX25519(b64: string): boolean {
  try {
    const k = createPublicKey({ key: Buffer.from(b64, "base64"), format: "der", type: "spki" });
    return k.asymmetricKeyType === "x25519";
  } catch {
    return false;
  }
}

/** Trust-on-first-use store of agent public keys, persisted in agents.json. */
export class AgentKeys {
  constructor(
    private readonly store: LocalStore,
    private readonly warn: Warn = () => {},
  ) {}

  private all(): Record<string, AgentKey> {
    return this.store.readJson<Record<string, AgentKey>>(FILE) ?? {};
  }

  get(agentId: string): AgentKey | undefined {
    if (!ID.test(agentId)) return undefined;
    const all = this.all();
    return Object.prototype.hasOwnProperty.call(all, agentId) ? all[agentId] : undefined;
  }

  /** Removes the pinned key, so the next refresh pins the key the agent reports now (TOFU again). */
  forget(agentId: string): boolean {
    if (!ID.test(agentId)) throw new Error(`invalid agentId: ${JSON.stringify(agentId)}`);
    const all = this.all();
    if (!Object.prototype.hasOwnProperty.call(all, agentId)) return false;
    delete all[agentId];
    this.store.writeJson(FILE, all);
    return true;
  }

  /** Learns the agent's key from its logs (TOFU). lookbackMs: KEY_LIST_LOOKBACK_MS for listings, KEY_LOOKBACK_MS before a handoff. */
  async refresh(s: Session, agentId: string, lookbackMs: number = KEY_LIST_LOOKBACK_MS): Promise<AgentKeyResult | undefined> {
    if (!ID.test(agentId)) throw new Error(`invalid agentId: ${JSON.stringify(agentId)}`);
    const pid = s.config().projectId;
    if (!pid) throw new Error("no project selected");
    const known = this.get(agentId);
    const logs = await getAgentLogs(s.client(), pid, agentId, { startTime: Date.now() - lookbackMs });
    if (logs.truncated) this.warn(`agent ${agentId}: log window truncated at ${LOG_MAX_PAGES} pages; using the newest stream for the key`);
    const parsed = parsePluginLines(logs.events);
    const seen = parsed.pubkey;
    if (!seen || !validX25519(seen)) return known;
    // The plugin version only informs the "update plugin" display; it never changes trust.
    if (known && parsed.version && known.version !== parsed.version && seen === known.publicKey) {
      const upd = { ...known, version: parsed.version };
      this.store.writeJson(FILE, { ...this.all(), [agentId]: upd });
      return upd;
    }
    if (known) return seen === known.publicKey ? known : { ...known, keyChanged: true, newPublicKey: seen, newFingerprint: fingerprint(seen) };
    const rec: AgentKey = { publicKey: seen, fingerprint: fingerprint(seen), firstSeen: new Date().toISOString(), ...(parsed.version ? { version: parsed.version } : {}) };
    this.store.writeJson(FILE, { ...this.all(), [agentId]: rec });
    return rec;
  }
}

export type HandoffResult = "acked" | "timeout" | "no-pubkey" | "key-changed";
/**
 * enebular's log stream loses lines around an agent restart (every handoff causes one), so an ack that was never seen
 * may still arrive in the logs later. After a timeout the log is read again at these delays (after the timeout).
 */
export const LATE_RECHECK_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000];
export type LateHooks = {
  /** A recheck chain was started (called synchronously before send() returns "timeout"). */
  onScheduled(): void;
  /** The ack was found in a later read. */
  onLate(): void;
  /** The chain ended without finding it (also when stopped by a logout). */
  onGiveUp(): void;
  /** A newer send for the same flow/agent replaced this one: its late ack must not count. */
  onSuperseded(): void;
};
type Chain = { reason: "reset" | "superseded" | undefined; wait: Promise<void>; abort: (why: "reset" | "superseded") => void };
/** Per-agent credential state of a deploy job: pending (not started), sending, none (nothing to send), or a HandoffResult. */
export type HandoffOpts = {
  warn?: Warn;
  /** Plain store for handed-off.json: which flow/agent pairs received a non-empty bundle (ids only, no secrets). */
  plain?: LocalStore;
  /** Records NRPE_PLUGIN_CRED before it is sent, so a sweep removes it if this process stops mid-handoff. */
  pending?: PendingCleanup;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class Handoff {
  private readonly warn: Warn;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pending: PendingCleanup | undefined;
  private readonly plain: LocalStore | undefined;
  /** Without a store the pairs are only remembered until the process stops. */
  private readonly memo: Record<string, Record<string, true>> = {};

  constructor(
    private readonly s: Session,
    private readonly vault: Vault,
    private readonly keys: AgentKeys,
    opts: HandoffOpts = {},
  ) {
    this.warn = opts.warn ?? (() => {});
    this.pending = opts.pending;
    this.plain = opts.plain;
    this.s.onReset(() => this.abortAll());
    this.timeoutMs = opts.timeoutMs ?? 300_000;
    this.pollMs = opts.pollMs ?? 15_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => { const h = setTimeout(r, ms); h.unref?.(); }));
  }

  /** True when at least one node has a non-empty credential field for this agent (shared values with its overrides applied). */
  hasCreds(flowId: string, agentId: string): boolean {
    const creds = this.vault.resolveFor(flowId, agentId);
    return Object.values(creds).some((fields) =>
      Object.values(fields ?? {}).some((v) => v !== undefined && v !== null && v !== ""));
  }

  private handedOff(): Record<string, Record<string, true>> {
    return this.plain ? (this.plain.readJson<Record<string, Record<string, true>>>(HANDED_OFF_FILE) ?? {}) : this.memo;
  }
  /** True when this flow's non-empty credentials were acked by the agent before (so an empty bundle must clear them). */
  wasHandedOff(flowId: string, agentId: string): boolean {
    const m = this.handedOff();
    return Object.prototype.hasOwnProperty.call(m, flowId) && Object.prototype.hasOwnProperty.call(m[flowId], agentId);
  }
  /** Drops handed-off records of agents that no longer exist, for one flow (pass the complete agent list of its project). */
  pruneAgents(flowId: string, agentIds: Set<string>): void {
    // An empty list is more likely a failed/unrecognized response than "all agents deleted": do not prune then.
    if (agentIds.size === 0) return;
    const m = this.handedOff();
    if (!Object.prototype.hasOwnProperty.call(m, flowId)) return;
    const kept = Object.fromEntries(Object.entries(m[flowId]).filter(([a]) => agentIds.has(a))) as Record<string, true>;
    if (Object.keys(kept).length === Object.keys(m[flowId]).length) return;
    if (Object.keys(kept).length) m[flowId] = kept; else delete m[flowId];
    if (this.plain) this.plain.writeJson(HANDED_OFF_FILE, m);
  }
  private markHandedOff(flowId: string, agentId: string, on: boolean): void {
    const m = this.handedOff();
    const cur = Object.prototype.hasOwnProperty.call(m, flowId) ? { ...m[flowId] } : {};
    if (on) cur[agentId] = true; else delete cur[agentId];
    if (Object.keys(cur).length) m[flowId] = cur; else delete m[flowId];
    if (this.plain) this.plain.writeJson(HANDED_OFF_FILE, m);
  }

  private readonly background = new Set<Promise<void>>();
  /** The newest send per flow/agent pair (its sentAt) and the late-ack chain that belongs to an older one. */
  private readonly latest = new Map<string, number>();
  private readonly chains = new Map<string, Chain>();
  /** Resolves when every running late-ack recheck has ended (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.all([...this.background]);
  }
  /** Stops every late-ack chain at once (logout, project switch). */
  private abortAll(): void {
    for (const c of [...this.chains.values()]) c.abort("reset");
  }

  private async lateRecheck(pid: string, key: string, flowId: string, agentId: string, sentAt: number, nonEmpty: boolean, hooks: LateHooks, chain: Chain): Promise<void> {
    const end = () => (chain.reason === "superseded" ? hooks.onSuperseded() : hooks.onGiveUp());
    let waited = 0;
    try {
      for (const at of LATE_RECHECK_MS) {
        await Promise.race([this.sleep(at - waited), chain.wait]); // an abort wakes the sleep at once
        waited = at;
        if (chain.reason) return end();
        const cfg = this.s.config();
        if (!cfg.email || !cfg.password || cfg.projectId !== pid) return hooks.onGiveUp(); // logged out / another project
        try {
          const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: sentAt - LOG_SKEW_MS, endTime: this.now() });
          if (logs.truncated) this.warn(`agent ${agentId}: log window truncated at ${LOG_MAX_PAGES} pages while rechecking for a late cred-ack`);
          if (chain.reason) return end();
          if (parsePluginLines(logs.events).acks.some((a) => a.flowId === flowId && a.sentAt === sentAt)) {
            // A newer send for the same pair owns the record: a stale ack must not change what is recorded.
            if (this.latest.get(key) !== sentAt) return hooks.onSuperseded();
            this.markHandedOff(flowId, agentId, nonEmpty);
            return hooks.onLate();
          }
        } catch (e) {
          this.warn(`late cred-ack recheck for agent ${agentId} failed: ${describeError(e)}`);
        }
      }
      hooks.onGiveUp();
    } catch {
      hooks.onGiveUp();
    } finally {
      if (this.chains.get(key) === chain) this.chains.delete(key);
    }
  }

  async send(flowId: string, agentId: string, hooks?: LateHooks): Promise<HandoffResult> {
    const pid = this.s.config().projectId;
    if (!pid) throw new Error("no project selected");
    const key = await this.keys.refresh(this.s, agentId, KEY_LOOKBACK_MS);
    if (!key) return "no-pubkey";
    if (key.keyChanged) return "key-changed";
    const c = this.s.client();
    // GET agent/:id has no "flow enabled" flag (verified; flowIsRunning only says whether Node-RED runs right now),
    // so a disabled flow is not detected up front: the ack then times out and the credential is still removed (R3).
    const agent = await getAgent(c, pid, agentId);

    const sentAt = this.now();
    const pairKey = `${flowId}|${agentId}`;
    const nonEmpty = this.hasCreds(flowId, agentId);
    const plain = Buffer.from(JSON.stringify({ flowId, sentAt, creds: this.vault.resolveFor(flowId, agentId) }), "utf8");
    // AAD is the agent's key fingerprint (the agent opens with its own fingerprint).
    const bundle = seal(key.publicKey, plain, key.fingerprint);
    if (Buffer.byteLength(bundle, "utf8") > MAX_ENV_VALUE_BYTES) throw new Error("credential bundle too large");

    // Recorded before the PUT: if this process stops before removeCred, the next sweep removes the variable.
    const rec = this.pending?.add({ kind: "env", projectId: pid, agentId, vars: [ENV_CRED] });
    // The PUT may have been applied server-side even if it threw, so on failure still remove, then rethrow (R4).
    try {
      await putAgentEnv(c, pid, agentId, { ...agent.envVariables, [ENV_MARK]: "1", [ENV_CRED]: bundle });
    } catch (putErr) {
      // The PUT may have been applied although it threw: the device may hold the secrets, so a later empty deploy must clear them.
      if (nonEmpty) {
        this.markHandedOff(flowId, agentId, true);
        // This send is the newest for the pair now: an older clear's late ack must not unmark it.
        this.latest.set(pairKey, sentAt);
        this.chains.get(pairKey)?.abort("superseded");
      }
      try {
        await this.removeCred(pid, agentId);
        this.pending?.remove(rec);
      } catch (rmErr) {
        throw new AggregateError([putErr, rmErr], `credential PUT failed and cleanup failed: ${describeError(putErr)}; ${describeError(rmErr)}`);
      }
      throw putErr;
    }
    // Only a send whose PUT went through replaces the older one: a failed PUT leaves the older chain and record alone.
    this.latest.set(pairKey, sentAt);
    this.chains.get(pairKey)?.abort("superseded");
    let r: "acked" | "timeout";
    try {
      r = await this.waitForAck(pid, agentId, flowId, sentAt);
      if (r === "acked") this.markHandedOff(flowId, agentId, nonEmpty);
    } finally {
      await this.removeCred(pid, agentId); // throws if it cannot be removed: never report success then
      this.pending?.remove(rec);
    }
    // The device may well hold the secrets although the ack was lost (lost log lines): a later empty deploy must clear them.
    if (r === "timeout" && nonEmpty) this.markHandedOff(flowId, agentId, true);
    if (r === "timeout" && hooks) {
      hooks.onScheduled();
      let wake!: () => void;
      const chain: Chain = { reason: undefined, wait: new Promise<void>((r) => { wake = r; }), abort: (why) => { if (!chain.reason) { chain.reason = why; wake(); } } };
      this.chains.set(pairKey, chain);
      const p = this.lateRecheck(pid, pairKey, flowId, agentId, sentAt, nonEmpty, hooks, chain).finally(() => this.background.delete(p));
      this.background.add(p);
    }
    return r;
  }

  private async waitForAck(pid: string, agentId: string, flowId: string, sentAt: number): Promise<"acked" | "timeout"> {
    const deadline = this.now() + this.timeoutMs;
    for (;;) {
      await this.sleep(this.pollMs);
      const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: sentAt - LOG_SKEW_MS, endTime: this.now() });
      if (logs.truncated) this.warn(`agent ${agentId}: log window truncated at ${LOG_MAX_PAGES} pages while waiting for cred-ack`);
      if (parsePluginLines(logs.events).acks.some((a) => a.flowId === flowId && a.sentAt === sentAt)) return "acked";
      if (this.now() >= deadline) return "timeout";
    }
  }

  private async removeCred(pid: string, agentId: string): Promise<void> {
    let last: unknown;
    for (let i = 0; i < REMOVE_ATTEMPTS; i++) {
      try {
        const c = this.s.client();
        const cur = (await getAgent(c, pid, agentId)).envVariables;
        const { [ENV_CRED]: _drop, ...rest } = cur;
        await putAgentEnv(c, pid, agentId, { ...rest, [ENV_MARK]: "1" });
        return;
      } catch (e) {
        last = e;
        if (i < REMOVE_ATTEMPTS - 1) await this.sleep(REMOVE_RETRY_MS);
      }
    }
    const msg = describeError(last);
    throw new Error(`failed to remove ${ENV_CRED} from agent ${agentId} after ${REMOVE_ATTEMPTS} attempts: ${msg}`);
  }
}
