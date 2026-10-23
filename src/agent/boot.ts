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

/** Synchronous; never throws. Must finish before Node-RED reads flows_cred.json. */
export function bootAgent(o: BootOpts): void {
  const out = (m: string) => o.print(PREFIX + m);
  const fail = (e: unknown) => out(`error ${e instanceof Error ? e.message : String(e)}`);
  try {
    // Key material and replay state are independent of credentialSecret: plain, 0600.
    const meta = new LocalStore(o.userDir, false);
    let key = meta.readJson<{ publicKey: string; privateKey: string }>(KEY_FILE);
    if (!key?.publicKey || !key?.privateKey) {
      key = generateKeyPair();
      meta.writeJson(KEY_FILE, key);
    }
    out(`pubkey ${key.publicKey}`);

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
    if (incoming) receive(incoming, key.privateKey, key.publicKey, meta, vault, out, fail);

    // Collect vault values for node ids present in the flow file.
    const flowPath = resolve(o.userDir, o.flowFile || "flows.json");
    if (!existsSync(flowPath)) return;
    let flows: unknown;
    try { flows = JSON.parse(readFileSync(flowPath, "utf8")); } catch { return out("error flow file is not valid JSON"); }
    const ids = new Set<string>(Array.isArray(flows) ? flows.filter((n) => isObj(n) && typeof n.id === "string").map((n) => n.id) : []);
    const fromVault: Creds = {};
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
          continue;
        }
        const plain = new Vault(new LocalStore(o.userDir, false)).getShared(flowId);
        vault.setShared(flowId, plain);
        c = plain;
      }
      for (const [n, v] of Object.entries(c)) {
        if (UNSAFE.has(n) || !ids.has(n) || !isObj(v)) continue;
        fromVault[n] = { ...(fromVault[n] ?? {}), ...v };
      }
    }
    if (Object.keys(fromVault).length === 0) return;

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
    for (const [n, v] of Object.entries(base)) if (!UNSAFE.has(n)) merged[n] = v;
    // A node the vault knows is REPLACED, not merged: a field cleared locally must disappear on the device too.
    for (const [n, v] of Object.entries(fromVault)) merged[n] = { ...v };
    const plainObj = { ...merged };
    writeAtomic(credPath, secret === false ? plainObj : { $: encryptNr(secret, plainObj) });
  } catch (e) {
    fail(e);
  }
}

function receive(
  bundle: string, priv: string, pub: string, meta: LocalStore, vault: Vault,
  out: (m: string) => void, fail: (e: unknown) => void,
): void {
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
    if (last !== undefined && msg.sentAt <= last) return; // replay: ignore, no ack
    vault.setShared(msg.flowId, msg.creds as Creds);
    meta.writeJson(STATE_FILE, { ...state, [msg.flowId]: msg.sentAt });
    out(`cred-ack ${msg.flowId} ${msg.sentAt}`);
  } catch (e) {
    const m = (e as Error)?.message;
    fail(new Error(`credential bundle rejected: ${m === "cannot decrypt" || m === "malformed credential bundle" ? m : "unknown"}`));
  }
}
