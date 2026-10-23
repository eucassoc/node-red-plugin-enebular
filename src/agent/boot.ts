import { chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { decryptNr, encryptNr } from "../crypto/nrcred";
import { fingerprint, generateKeyPair, open } from "../crypto/sealed";
import { LocalStore } from "../store/files";
import { Vault, type Creds } from "../store/vault";

const PREFIX = "[enebular-plugin] ";
// enebular rejects agent env names starting with "ENEBULAR_" (PUT env-variables answers HTTP 400, verified), hence NRPE_.
const ENV_CRED = "NRPE_PLUGIN_CRED";
const KEY_FILE = "agent-key.json";
const STATE_FILE = "agent-state.json";
/** node id -> the flow whose bundle last set or removed it. Flows may share node ids (duplicated flows); only the owner's vault entry is overlaid. */
const OWNERS_FILE = "agent-owners.json";
const ID = /^[A-Za-z0-9_-]+$/;
const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

export type BootOpts = {
  userDir: string;
  flowFile: string; // default "flows.json"
  /** Explicit credentials file (settings.credentialsFile); relative paths resolve against userDir. */
  credentialsFile?: string;
  /** The device's credentialSecret. false = plaintext; undefined/"" = not known (yet). */
  secret: string | false | undefined;
  env: NodeJS.ProcessEnv;
  print: (line: string) => void;
  /** Starts a one-shot timer that must not keep the process alive. Default: setTimeout(...).unref(). */
  timer?: (fn: () => void, ms: number) => void;
};
/**
 * enebular's log stream loses lines around a Node-RED restart (every handoff causes one), so the lines this boot produced
 * (pubkey, and an ack if one was produced) are printed again at these delays after boot. The device journal keeps them all.
 */
export const REPEAT_MS = [30_000, 60_000, 120_000];
const defaultTimer = (fn: () => void, ms: number): void => {
  const h = setTimeout(fn, ms) as unknown as { unref?: () => void };
  h.unref?.();
};

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const hasEnc = (v: unknown): v is { $: string } => isObj(v) && Object.keys(v).length === 1 && typeof (v as any).$ === "string";

function readCredFile(path: string): unknown | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeAtomic(path: string, body: unknown): void {
  const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** Mirrors Node-RED: explicit credentialsFile, else "<flow base>_cred<ext>" in userDir if present, else next to the flow file. */
function credFilePath(userDir: string, flowFile: string, credentialsFile?: string): string {
  if (credentialsFile) return isAbsolute(credentialsFile) ? credentialsFile : resolve(userDir, credentialsFile);
  const flowPath = resolve(userDir, flowFile || "flows.json");
  const ext = extname(flowPath);
  const name = basename(flowPath, ext) + "_cred" + ext;
  const inUserDir = join(userDir, name);
  return existsSync(inUserDir) ? inUserDir : join(dirname(flowPath), name);
}

/** The installed plugin's package.json version (dist/agent -> package root), or undefined. */
function pluginVersion(): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && /^[0-9A-Za-z.+-]+$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Synchronous; never throws. Must finish before Node-RED reads flows_cred.json. */
export function bootAgent(o: BootOpts): void {
  const out = (m: string) => o.print(PREFIX + m);
  // Lines this boot actually produced and that are worth repeating; never anything invented or from an earlier boot.
  const repeat: string[] = [];
  const outKeep = (m: string) => { out(m); repeat.push(m); };
  const fail = (e: unknown) => out(`error ${e instanceof Error ? e.message : String(e)}`);
  try {
    // Key material and replay state are independent of credentialSecret: plain, 0600.
    const meta = new LocalStore(o.userDir, false);
    let key = meta.readJson<{ publicKey: string; privateKey: string }>(KEY_FILE);
    if (!key?.publicKey || !key?.privateKey) {
      key = generateKeyPair();
      meta.writeJson(KEY_FILE, key);
    }
    outKeep(`pubkey ${key.publicKey}`);
    const ver = pluginVersion();
    if (ver) outKeep(`version ${ver}`);

    const credPath = credFilePath(o.userDir, o.flowFile, o.credentialsFile);
    let existing: unknown;
    try {
      existing = readCredFile(credPath);
    } catch {
      return out("error credentials file is not valid JSON");
    }

    const secretKnown = o.secret === false || (typeof o.secret === "string" && o.secret !== "");
    if (!secretKnown && hasEnc(existing)) return out("error no credentialSecret");
    const secret: string | false = secretKnown ? (o.secret as string | false) : false;

    const store = new LocalStore(o.userDir, secret);
    const vault = new Vault(store);

    const incoming = o.env[ENV_CRED];
    const received = incoming ? receive(incoming, key.privateKey, key.publicKey, meta, vault, fail) : undefined;
    // The ack is printed (and the replay state recorded) only after flows_cred.json was brought up to date, so that
    // the local side never drops its record of what this device holds while the device still has the old values.
    const removals = new Set<string>(); // ids this bundle removed (filled once the flow file is known)
    const finish = () => {
      if (!received) return;
      const state = meta.readJson<Record<string, number>>(STATE_FILE) ?? {};
      meta.writeJson(STATE_FILE, { ...state, [received.flowId]: received.sentAt });
      const owners = meta.readJson<Record<string, string>>(OWNERS_FILE) ?? {};
      for (const n of [...received.keep, ...removals]) if (!UNSAFE.has(n)) owners[n] = received.flowId;
      meta.writeJson(OWNERS_FILE, owners);
      outKeep(`cred-ack ${received.flowId} ${received.sentAt}`);
    };

    // Ids the bundle's flow had before and no longer has are removals whether or not a flow file exists yet.
    if (received) for (const n of received.prev) if (!received.keep.has(n)) removals.add(n);

    // Collect vault values for node ids present in the flow file.
    const flowPath = resolve(o.userDir, o.flowFile || "flows.json");
    if (!existsSync(flowPath)) return finish(); // nothing to rewrite: the vault holds the values
    let flows: unknown;
    try { flows = JSON.parse(readFileSync(flowPath, "utf8")); } catch { return out("error flow file is not valid JSON"); }
    const ids = new Set<string>(Array.isArray(flows) ? flows.filter((n) => isObj(n) && typeof n.id === "string").map((n) => n.id) : []);
    // A received bundle is authoritative for its flow: nodes that were in the previous set for that flow, or that are in
    // the flow file, but are missing from the new set lose their credentials on the device (an empty bundle clears them all).
    if (received) {
      for (const n of [...received.prev, ...ids]) if (!received.keep.has(n)) removals.add(n);
    }
    const owners = meta.readJson<Record<string, string>>(OWNERS_FILE) ?? {};
    if (received) for (const n of [...received.keep, ...removals]) if (!UNSAFE.has(n)) owners[n] = received.flowId; // this bundle takes the ids over
    const fromVault: Creds = {};
    let vaultReadFailed = false; // a vault entry that cannot be read may hold ids we would wrongly forget
    const vaultIds = new Set<string>(); // every node id any flow's vault entry holds (for pruning the owners)
    for (const f of store.list("credentials")) {
      if (!f.endsWith(".json")) continue;
      const flowId = f.slice(0, -5);
      if (!ID.test(flowId)) continue;
      let c: Creds;
      try {
        c = vault.getShared(flowId);
      } catch (e) {
        if (!secretKnown || secret === false) throw e;
        // Stored before the secret was known (plain): re-seal under the secret.
        // Only fall back when the raw file is genuinely plain; otherwise it is a decryption failure.
        let raw: unknown;
        try { raw = JSON.parse(readFileSync(join(o.userDir, ".enebular", "credentials", f), "utf8")); } catch { raw = undefined; }
        if (raw === undefined || hasEnc(raw)) {
          out(`error cannot decrypt stored credentials for ${flowId}`);
          vaultReadFailed = true;
          continue;
        }
        const plain = new Vault(new LocalStore(o.userDir, false)).getShared(flowId);
        vault.setShared(flowId, plain);
        c = plain;
      }
      for (const n of Object.keys(c)) vaultIds.add(n);
      for (const [n, v] of Object.entries(c)) {
        if (UNSAFE.has(n) || !ids.has(n) || !isObj(v)) continue;
        // Another flow's vault entry must not bring back a node this bundle's flow just removed or replaced.
        if (received && flowId !== received.flowId && (removals.has(n) || received.keep.has(n))) continue;
        // A node id owned by another flow (its bundle set or removed it) is not brought back from this flow's vault entry.
        if (Object.prototype.hasOwnProperty.call(owners, n) && owners[n] !== flowId) continue;
        fromVault[n] = { ...(fromVault[n] ?? {}), ...v };
      }
    }
    // An owner entry whose id is in neither the flow file nor any vault entry has nothing left to protect: forget it.
    if (!vaultReadFailed) {
      const persisted = meta.readJson<Record<string, string>>(OWNERS_FILE) ?? {};
      const pruned = Object.fromEntries(Object.entries(persisted).filter(([n]) => ids.has(n) || vaultIds.has(n)));
      if (Object.keys(pruned).length !== Object.keys(persisted).length) meta.writeJson(OWNERS_FILE, pruned);
    }
    if (Object.keys(fromVault).length === 0 && removals.size === 0) return finish();

    let base: Record<string, any> = {};
    if (existing !== undefined) {
      if (hasEnc(existing)) {
        if (secret === false) return out("error flows_cred.json is encrypted but credentialSecret is false");
        try {
          base = decryptNr(secret, existing.$) as Record<string, any>;
        } catch {
          return out("error cannot decrypt existing flows_cred.json (wrong credentialSecret)");
        }
      } else if (isObj(existing)) base = existing;
    }
    const merged: Record<string, any> = Object.create(null);
    for (const [n, v] of Object.entries(base)) if (!UNSAFE.has(n) && !removals.has(n)) merged[n] = v;
    // A node the vault knows is REPLACED, not merged: a field cleared locally must disappear on the device too.
    for (const [n, v] of Object.entries(fromVault)) merged[n] = { ...v };
    const plainObj = { ...merged };
    writeAtomic(credPath, secret === false ? plainObj : { $: encryptNr(secret, plainObj) });
    finish();
  } catch (e) {
    fail(e);
  } finally {
    if (repeat.length) {
      const timer = o.timer ?? defaultTimer;
      for (const ms of REPEAT_MS) timer(() => { for (const m of repeat) out(m); }, ms);
    }
  }
}

type Received = { flowId: string; sentAt: number; prev: string[]; keep: Set<string> };

/** Decrypts and validates the bundle and stores it in the vault. Does not ack: the caller acks after flows_cred.json is rewritten. */
function receive(bundle: string, priv: string, pub: string, meta: LocalStore, vault: Vault, fail: (e: unknown) => void): Received | undefined {
  try {
    // aad is always the fingerprint of this agent's own public key (R1).
    let plain: Buffer;
    try { plain = open(priv, bundle, fingerprint(pub)); } catch { throw new Error("cannot decrypt"); }
    let msg: any;
    try { msg = JSON.parse(plain.toString("utf8")); } catch { throw new Error("malformed credential bundle"); }
    if (!isObj(msg) || typeof msg.flowId !== "string" || !ID.test(msg.flowId) || typeof msg.sentAt !== "number" ||
      !Number.isFinite(msg.sentAt) || !isObj(msg.creds)) throw new Error("malformed credential bundle");
    const state = meta.readJson<Record<string, number>>(STATE_FILE) ?? {};
    const last = Object.prototype.hasOwnProperty.call(state, msg.flowId) ? state[msg.flowId] : undefined;
    if (last !== undefined && msg.sentAt <= last) return undefined; // replay: ignore, no ack
    let prev: string[] = [];
    try { prev = Object.keys(vault.getShared(msg.flowId)); } catch { /* undecryptable old set: the flow file ids still apply */ }
    vault.setShared(msg.flowId, msg.creds as Creds);
    return { flowId: msg.flowId, sentAt: msg.sentAt, prev, keep: new Set(Object.keys(msg.creds)) };
  } catch (e) {
    const m = (e as Error)?.message;
    fail(new Error(`credential bundle rejected: ${m === "cannot decrypt" || m === "malformed credential bundle" ? m : "unknown"}`));
    return undefined;
  }
}
