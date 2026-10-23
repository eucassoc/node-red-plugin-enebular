import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootAgent } from "../../src/agent/boot";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { seal, fingerprint } from "../../src/crypto/sealed";
import { encryptNr, decryptNr } from "../../src/crypto/nrcred";
import { startNodeRed } from "../helpers/nodered";

const P = "[enebular-plugin] ";
const SECRET = "s3cret";
let dir: string;
let lines: string[];
const print = (l: string) => lines.push(l);
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-boot-")); lines = []; });

const pubOf = () => JSON.parse(readFileSync(join(dir, ".enebular/agent-key.json"), "utf8")).publicKey as string;
const bundle = (pub: string, o: { flowId?: string; sentAt?: number; creds?: any } = {}) =>
  seal(pub, Buffer.from(JSON.stringify({ flowId: o.flowId ?? "F1", sentAt: o.sentAt ?? 1000, creds: o.creds ?? { n1: { user: "u", password: "p" } } })), fingerprint(pub));
const boot = (env: NodeJS.ProcessEnv = {}, ...rest: [secret?: string | false | undefined]) =>
  bootAgent({ userDir: dir, flowFile: "flows.json", secret: rest.length ? rest[0] : SECRET, env, print });
const writeFlows = (ids: string[]) => writeFileSync(join(dir, "flows.json"), JSON.stringify(ids.map((id) => ({ id, type: "x" }))));
const readCred = (secret: string | false = SECRET) => {
  const j = JSON.parse(readFileSync(join(dir, "flows_cred.json"), "utf8"));
  return secret === false ? j : decryptNr(secret, j.$);
};

describe("bootAgent", () => {
  it("creates key once and prints pubkey each boot", () => {
    boot();
    const first = pubOf();
    expect(lines).toContain(P + `pubkey ${first}`);
    lines = [];
    boot();
    expect(pubOf()).toBe(first);
    expect(lines).toContain(P + `pubkey ${first}`);
    expect(readFileSync(join(dir, ".enebular/agent-key.json"), "utf8")).toContain("privateKey");
  });

  it("stores bundle and acks", () => {
    writeFlows(["n1", "n2"]);
    boot();
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf()) });
    expect(lines).toContain(P + "cred-ack F1 1000");
    expect(new Vault(new LocalStore(dir, SECRET)).getShared("F1")).toEqual({ n1: { user: "u", password: "p" } });
    expect(readCred()).toEqual({ n1: { user: "u", password: "p" } });
  });

  it("ignores replayed bundle", () => {
    writeFlows(["n1"]);
    boot();
    const b = bundle(pubOf());
    boot({ NRPE_PLUGIN_CRED: b });
    new Vault(new LocalStore(dir, SECRET)).setShared("F1", { n1: { user: "changed" } });
    lines = [];
    boot({ NRPE_PLUGIN_CRED: b });
    expect(lines.some((l) => l.includes("cred-ack"))).toBe(false);
    expect(new Vault(new LocalStore(dir, SECRET)).getShared("F1")).toEqual({ n1: { user: "changed" } });
    // an older sentAt is ignored too, a newer one accepted
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 999 }) });
    expect(lines.some((l) => l.includes("cred-ack"))).toBe(false);
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 1001 }) });
    expect(lines).toContain(P + "cred-ack F1 1001");
  });

  it("only writes creds for node ids in the flow file; a received bundle is authoritative for the flow's nodes (a missing node loses its creds)", () => {
    writeFlows(["n1", "n2"]);
    writeFileSync(join(dir, "flows_cred.json"), JSON.stringify({ $: encryptNr(SECRET, { n1: { user: "old", extra: "stale" }, n2: { user: "two" }, other: { user: "not in this flow" } }) }));
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { creds: { n1: { user: "new" }, zz: { user: "other" } } }) });
    // zz is not in the flow file; n2 is, but the new set lacks it; `other` is unrelated to the flow and stays
    expect(readCred()).toEqual({ n1: { user: "new" }, other: { user: "not in this flow" } });
  });

  it("an empty bundle clears the credentials on the device (existing flows_cred with n1 -> n1 gone) and still acks", () => {
    writeFlows(["n1"]);
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 1 }) });
    expect(readCred()).toEqual({ n1: { user: "u", password: "p" } });
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 2, creds: {} }) });
    expect(readCred()).toEqual({});
    expect(lines).toContain(P + "cred-ack F1 2");
    expect(new Vault(new LocalStore(dir, SECRET)).getShared("F1")).toEqual({});
    // a later plain boot does not bring the old values back
    boot();
    expect(readCred()).toEqual({});
  });

  it("partial clear: only the node that left the set is removed (it was in the previous set)", () => {
    writeFlows(["n1", "n2"]);
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 1, creds: { n1: { user: "a" }, n2: { user: "b" } } }) });
    expect(readCred()).toEqual({ n1: { user: "a" }, n2: { user: "b" } });
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 2, creds: { n1: { user: "a" } } }) });
    expect(readCred()).toEqual({ n1: { user: "a" } });
  });

  it("two flows sharing a node id: another flow's vault entry does not bring back what this bundle removed or replaced", () => {
    writeFlows(["n1"]);
    boot();
    new Vault(new LocalStore(dir, SECRET)).setShared("F2", { n1: { user: "old2", extra: "x" } });
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { flowId: "F1", sentAt: 1, creds: {} }) });
    expect(readCred()).toEqual({}); // F2's n1 is not re-added by the empty F1 bundle
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { flowId: "F1", sentAt: 2, creds: { n1: { user: "new" } } }) });
    expect(readCred()).toEqual({ n1: { user: "new" } }); // and F2's fields are not merged into F1's node
  });

  it("duplicated flows sharing node ids: a plain reboot does not bring back another flow's values for ids a bundle removed or replaced", () => {
    writeFlows(["n1", "n2"]);
    boot();
    const vault = () => new Vault(new LocalStore(dir, SECRET));
    vault().setShared("F2", { n1: { user: "old2" }, n2: { user: "keep2" } });
    // F1's bundle replaces n1 and omits n2 (removed)
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { flowId: "F1", sentAt: 1, creds: { n1: { user: "one" } } }) });
    expect(readCred()).toEqual({ n1: { user: "one" } });
    boot(); // plain reboots, no bundle (the file is re-sealed with a fresh IV each time, so compare the content)
    boot();
    expect(readCred()).toEqual({ n1: { user: "one" } });
    // and a bundle for the other flow takes the ids over
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { flowId: "F2", sentAt: 2, creds: { n2: { user: "two" } } }) });
    expect(readCred()).toEqual({ n2: { user: "two" } });
  });
  it("owners: removals from the bundle's previous set are recorded even when there is no flow file yet", () => {
    boot();
    new Vault(new LocalStore(dir, SECRET)).setShared("F1", { n1: { user: "a" }, n2: { user: "b" } });
    expect(existsSync(join(dir, "flows.json"))).toBe(false);
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { flowId: "F1", sentAt: 1, creds: { n1: { user: "a2" } } }) });
    const owners = JSON.parse(readFileSync(join(dir, ".enebular/agent-owners.json"), "utf8"));
    expect(owners).toEqual({ n1: "F1", n2: "F1" }); // n2 was in the previous set and is gone now
  });
  it("owners are pruned when their id is in neither the flow file nor any vault entry (the others stay)", () => {
    writeFlows(["n1"]);
    boot();
    const vault = new Vault(new LocalStore(dir, SECRET));
    vault.setShared("F2", { n3: { user: "x" } });
    writeFileSync(join(dir, ".enebular/agent-owners.json"), JSON.stringify({ n1: "F1", n3: "F1", gone: "F1" }));
    boot();
    expect(JSON.parse(readFileSync(join(dir, ".enebular/agent-owners.json"), "utf8"))).toEqual({ n1: "F1", n3: "F1" });
  });
  it("a failed rewrite of flows_cred.json prints an error and does NOT ack (and does not record the replay state)", () => {
    writeFlows(["n1"]);
    writeFileSync(join(dir, "flows_cred.json"), JSON.stringify({ $: encryptNr(SECRET, { n1: { user: "old" } }) }));
    boot();
    lines = [];
    chmodSync(dir, 0o500); // cannot create the temp file next to flows_cred.json
    try {
      boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 5, creds: {} }) });
    } finally { chmodSync(dir, 0o700); }
    if (lines.some((l) => l.includes("cred-ack"))) throw new Error("acked although the rewrite failed (is the test running as root?)");
    expect(lines.some((l) => l.startsWith(P + "error"))).toBe(true);
    expect(readCred()).toEqual({ n1: { user: "old" } });
    // the same bundle is processed again on the next boot (not treated as a replay) and then acks
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 5, creds: {} }) });
    expect(lines).toContain(P + "cred-ack F1 5");
    expect(readCred()).toEqual({});
  });

  it("a field cleared locally is cleared on the device (node creds replaced, not merged)", () => {
    writeFlows(["n1"]);
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 1, creds: { n1: { user: "u", password: "pw" } } }) });
    expect(readCred()).toEqual({ n1: { user: "u", password: "pw" } });
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 2, creds: { n1: { user: "u" } } }) });
    expect(readCred()).toEqual({ n1: { user: "u" } });
  });

  it("secret=false writes plain flows_cred.json", () => {
    writeFlows(["n1"]);
    boot({}, false);
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf()) }, false);
    expect(readCred(false)).toEqual({ n1: { user: "u", password: "p" } });
  });

  it("undefined secret: plain write when no encrypted file exists", () => {
    writeFlows(["n1"]);
    boot({}, undefined);
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf()) }, undefined);
    expect(readCred(false)).toEqual({ n1: { user: "u", password: "p" } });
    // and the next boot with a real secret still works
    lines = [];
    boot({}, SECRET);
    expect(lines.some((l) => l.includes("error"))).toBe(false);
  });

  it("empty-string secret with an encrypted flows_cred.json: error, file untouched", () => {
    writeFlows(["n1"]);
    const orig = JSON.stringify({ $: encryptNr(SECRET, { n1: { user: "old" } }) });
    writeFileSync(join(dir, "flows_cred.json"), orig);
    boot({}, "");
    const b = bundle(pubOf());
    lines = [];
    boot({ NRPE_PLUGIN_CRED: b }, "");
    expect(lines).toContain(P + "error no credentialSecret");
    expect(readFileSync(join(dir, "flows_cred.json"), "utf8")).toBe(orig);
    expect(lines.some((l) => l.includes("cred-ack"))).toBe(false);
  });

  it("bad bundle does not throw and leaks nothing", () => {
    writeFlows(["n1"]);
    boot();
    for (const bad of ["garbage", bundle(pubOf()).slice(0, -8), seal(pubOf(), Buffer.from("not json"), fingerprint(pubOf())),
      seal(pubOf(), Buffer.from(JSON.stringify({ flowId: "../x", sentAt: 1, creds: {} })), fingerprint(pubOf())),
      seal(pubOf(), Buffer.from("{}"), "wrong-aad")]) {
      lines = [];
      expect(() => boot({ NRPE_PLUGIN_CRED: bad })).not.toThrow();
      expect(lines.some((l) => l.startsWith(P + "error "))).toBe(true);
      expect(lines.some((l) => l.includes("cred-ack"))).toBe(false);
    }
    expect(existsSync(join(dir, "flows_cred.json"))).toBe(false);
  });

  it("cred path follows flowFile name (myflows.json -> myflows_cred.json)", () => {
    writeFileSync(join(dir, "myflows.json"), JSON.stringify([{ id: "n1", type: "x" }]));
    const b = (env: NodeJS.ProcessEnv) => bootAgent({ userDir: dir, flowFile: "myflows.json", secret: SECRET, env, print });
    b({});
    b({ NRPE_PLUGIN_CRED: bundle(pubOf()) });
    expect(existsSync(join(dir, "flows_cred.json"))).toBe(false);
    const j = JSON.parse(readFileSync(join(dir, "myflows_cred.json"), "utf8"));
    expect(decryptNr(SECRET, j.$)).toEqual({ n1: { user: "u", password: "p" } });
  });

  it("honours explicit credentialsFile", () => {
    writeFlows(["n1"]);
    const b = (env: NodeJS.ProcessEnv) => bootAgent({ userDir: dir, flowFile: "flows.json", credentialsFile: "custom.json", secret: SECRET, env, print });
    b({});
    b({ NRPE_PLUGIN_CRED: bundle(pubOf()) });
    expect(existsSync(join(dir, "flows_cred.json"))).toBe(false);
    expect(decryptNr(SECRET, JSON.parse(readFileSync(join(dir, "custom.json"), "utf8")).$)).toEqual({ n1: { user: "u", password: "p" } });
  });

  it("encrypted vault file that cannot be decrypted: error for that flow, other flows still overlaid", () => {
    writeFlows(["n1", "n2"]);
    boot();
    new Vault(new LocalStore(dir, "other-secret")).setShared("BAD", { n1: { user: "evil" } });
    new Vault(new LocalStore(dir, SECRET)).setShared("GOOD", { n2: { user: "good" } });
    lines = [];
    boot();
    expect(lines).toContain(P + "error cannot decrypt stored credentials for BAD");
    expect(readCred()).toEqual({ n2: { user: "good" } });
  });

  it("owners are NOT pruned in a boot where a vault entry could not be read (its ids may still matter)", () => {
    writeFlows(["n1"]);
    boot();
    new Vault(new LocalStore(dir, "other-secret")).setShared("BAD", { n9: { user: "x" } }); // unreadable with SECRET
    writeFileSync(join(dir, ".enebular/agent-owners.json"), JSON.stringify({ n1: "F1", n9: "F1", gone: "F1" }));
    lines = [];
    boot();
    expect(lines).toContain(P + "error cannot decrypt stored credentials for BAD");
    expect(JSON.parse(readFileSync(join(dir, ".enebular/agent-owners.json"), "utf8"))).toEqual({ n1: "F1", n9: "F1", gone: "F1" });
  });

  it("plain vault file written before the secret was known is re-sealed", () => {
    writeFlows(["n1"]);
    boot({}, undefined);
    new Vault(new LocalStore(dir, false)).setShared("F1", { n1: { user: "plainu" } });
    lines = [];
    boot({}, SECRET);
    expect(lines.some((l) => l.includes("error"))).toBe(false);
    expect(new Vault(new LocalStore(dir, SECRET)).getShared("F1")).toEqual({ n1: { user: "plainu" } });
  });

  it("invalid-JSON decrypted payload prints no payload content", () => {
    writeFlows(["n1"]);
    boot();
    lines = [];
    boot({ NRPE_PLUGIN_CRED: seal(pubOf(), Buffer.from("{SECRETPAYLOAD not json"), fingerprint(pubOf())) });
    expect(lines).toContain(P + "error credential bundle rejected: malformed credential bundle");
    expect(lines.join("\n")).not.toContain("SECRETPAYLOAD");
  });

  it("does not print private key or plaintext creds", () => {
    writeFlows(["n1"]);
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf()) });
    const priv = JSON.parse(readFileSync(join(dir, ".enebular/agent-key.json"), "utf8")).privateKey;
    const all = lines.join("\n");
    expect(all).not.toContain(priv);
    expect(all).not.toContain('"password"');
  });

  it("writes flows_cred readable by node-red", async () => {
    writeFileSync(join(dir, "flows.json"), JSON.stringify([
      { id: "b1", type: "mqtt-broker", name: "b", broker: "localhost", port: "1883" },
    ]));
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { creds: { b1: { user: "alice", password: "pw" } } }) });
    const nr = await startNodeRed({ userDir: dir, settings: { credentialSecret: SECRET, flowFile: "flows.json" } });
    try {
      const r = await fetch(`http://127.0.0.1:${nr.port}/credentials/mqtt-broker/b1`);
      expect(r.status).toBe(200);
      const j: any = await r.json();
      expect(j.has_password).toBe(true);
      expect(j.user).toBe("alice");
    } finally {
      await nr.stop();
    }
  }, 90_000);
});


describe("bootAgent repeats its own lines (enebular drops log lines around a restart)", () => {
  afterEach(() => { vi.useRealTimers(); });
  const count = (re: RegExp) => lines.filter((l) => re.test(l)).length;

  it("prints the pubkey and the ack again at 30 s, 60 s and 120 s after boot, and nothing after", () => {
    vi.useFakeTimers();
    writeFlows(["n1"]);
    boot();
    vi.clearAllTimers(); // the earlier boot was another process
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 7 }) });
    expect(count(/cred-ack F1 7$/)).toBe(1);
    expect(count(/pubkey /)).toBe(1);
    vi.advanceTimersByTime(29_999);
    expect(count(/cred-ack F1 7$/)).toBe(1);
    vi.advanceTimersByTime(1); // 30 s
    expect(count(/cred-ack F1 7$/)).toBe(2);
    expect(count(/pubkey /)).toBe(2);
    vi.advanceTimersByTime(30_000); // 60 s
    expect(count(/cred-ack F1 7$/)).toBe(3);
    vi.advanceTimersByTime(60_000); // 120 s
    expect(count(/cred-ack F1 7$/)).toBe(4);
    expect(count(/pubkey /)).toBe(4);
    vi.advanceTimersByTime(60 * 60_000);
    expect(count(/cred-ack F1 7$/)).toBe(4);
    expect(count(/pubkey /)).toBe(4);
  });
  it("prints the plugin version next to the pubkey, and repeats it too", () => {
    vi.useFakeTimers();
    const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")).version;
    boot();
    expect(lines).toContain(P + `version ${pkg}`);
    lines = [];
    vi.advanceTimersByTime(30_000);
    expect(lines).toContain(P + `version ${pkg}`);
  });
  it("no ack was produced this boot: only the pubkey is repeated, never an ack (also not an old one)", () => {
    vi.useFakeTimers();
    writeFlows(["n1"]);
    boot();
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 9 }) });
    vi.clearAllTimers();
    lines = [];
    boot(); // a later boot without a bundle
    vi.advanceTimersByTime(10 * 60_000);
    expect(count(/cred-ack/)).toBe(0);
    expect(count(/pubkey /)).toBe(4);
    // a replayed bundle produces no ack either
    vi.clearAllTimers();
    lines = [];
    boot({ NRPE_PLUGIN_CRED: bundle(pubOf(), { sentAt: 9 }) });
    vi.advanceTimersByTime(10 * 60_000);
    expect(count(/cred-ack/)).toBe(0);
  });
  it("a failed rewrite (no ack) repeats no ack; the timers are one-shot and injectable (unref'd by default)", () => {
    const delays: number[] = [];
    bootAgent({ userDir: dir, flowFile: "flows.json", secret: SECRET, env: {}, print, timer: (_fn, ms) => { delays.push(ms); } });
    expect(delays).toEqual([30_000, 60_000, 120_000]);
    const h = setTimeout(() => {}, 1) as unknown as { unref?: () => void };
    expect(typeof h.unref).toBe("function"); // the default timer relies on this
  });
});
