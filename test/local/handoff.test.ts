import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeFetch, Call } from "../helpers/fakeFetch";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { Session } from "../../src/local/session";
import { generateKeyPair, fingerprint, open } from "../../src/crypto/sealed";
import { logTimeMs, parsePluginLines, AgentKeys, Handoff, KEY_LIST_LOOKBACK_MS, KEY_LOOKBACK_MS } from "../../src/local/handoff";
import { PendingCleanup } from "../../src/local/cleanup";

const P = "[enebular-plugin] ";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-")); });

export type World = ReturnType<typeof world>;
export function world(opts: { env?: Record<string, string>; agentExtra?: Record<string, unknown>; agentShape?: "legacy"; ackMode?: "match" | "never" | "wrong-sentAt" | "late"; lateAt?: number; failPut?: number[]; failLogsWhileCred?: boolean; dir: string }) {
  const kp = generateKeyPair();
  const state = {
    env: { ...(opts.env ?? {}) } as Record<string, string>,
    pubkey: kp.publicKey as string | undefined,
    putCount: 0,
    puts: [] as Record<string, string>[],
    opened: [] as any[],
    lastBody: undefined as any,
    pendingAtPut: [] as any[][],
  };
  const pending = new PendingCleanup(new LocalStore(opts.dir, false));
  const clock = { t: 1_000_000 };
  const base = "/projects/P1/execution-environment/agent/";
  const f = fakeFetch((c: Call) => {
    if (c.url.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
    const m = c.url.split(base)[1];
    if (!m) return { status: 404, body: {} };
    const [aid, rest] = m.split("/");
    if (c.method === "GET" && rest === undefined && opts.agentShape === "legacy") return { status: 200, body: { id: aid, envVariables: { ...state.env } } };
    if (c.method === "GET" && rest === undefined) return { status: 200, body: { device: { id: aid, status: "connected", deviceInfo: { ...(Object.keys(state.env).length ? { envVariables: { ...state.env } } : {}) }, ...(opts.agentExtra ?? {}) } } };
    if (c.method === "PUT" && rest === "env-variables") {
      state.pendingAtPut.push(JSON.parse(JSON.stringify(pending.list())));
      state.putCount++;
      if (opts.failPut?.includes(state.putCount)) return { status: 500, body: {} };
      state.env = { ...(c.body as any).envVariables };
      state.puts.push(state.env);
      return { status: 200, body: {} };
    }
    if (c.method === "GET" && rest === "logs") {
      if (opts.failLogsWhileCred && state.env.NRPE_PLUGIN_CRED) return { status: 500, body: {} };
      const events: { message: string; timestamp: number }[] = [];
      if (state.pubkey) events.push({ message: `${P}pubkey ${state.pubkey}`, timestamp: 1 });
      const sealed = state.env.NRPE_PLUGIN_CRED;
      if (opts.ackMode === "late") {
        // the ack line exists on the device but enebular delivers it to the log only from `lateAt` on
        if (sealed && sealed !== "stale") state.lastBody = JSON.parse(open(kp.privateKey, sealed, fingerprint(kp.publicKey)).toString());
        if (state.lastBody && clock.t >= (opts.lateAt ?? Infinity)) events.push({ message: `${P}cred-ack ${state.lastBody.flowId} ${state.lastBody.sentAt}`, timestamp: 2 });
      } else if (sealed && sealed !== "stale" && opts.ackMode !== "never") {
        const body = JSON.parse(open(kp.privateKey, sealed, fingerprint(kp.publicKey)).toString());
        state.opened.push(body);
        const at = opts.ackMode === "wrong-sentAt" ? body.sentAt + 1 : body.sentAt;
        events.push({ message: `${P}cred-ack ${body.flowId} ${at}`, timestamp: 2 });
      }
      return { status: 200, body: { events } };
    }
    return { status: 404, body: {} };
  });
  const store = new LocalStore(opts.dir, "sec");
  const session = new Session(store, f.fetchImpl);
  const vault = new Vault(store);
  const keys = new AgentKeys(store);
  const sleeps: number[] = [];
  const hopts = { pending, timeoutMs: 60_000, pollMs: 15_000, now: () => clock.t, sleep: async (ms: number) => { sleeps.push(ms); clock.t += ms; } };
  const handoff = new Handoff(session, vault, keys, hopts);
  return { kp, state, clock, f, store, session, vault, keys, handoff, hopts, sleeps, pending };
}
export async function ready(w: World) {
  await w.session.login("a@b.c", "pw");
  w.session.setProject("P1");
}

describe("logTimeMs", () => {
  it("normalizes numbers, numeric strings and ISO strings to ms", () => {
    expect(logTimeMs(1_700_000_000)).toBe(1_700_000_000_000);
    expect(logTimeMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(logTimeMs("1700000000")).toBe(1_700_000_000_000);
    expect(logTimeMs("2023-11-14T22:13:20.000Z")).toBe(1_700_000_000_000);
    expect(logTimeMs("nope")).toBeUndefined();
    expect(logTimeMs(undefined)).toBeUndefined();
    expect(logTimeMs("")).toBeUndefined();
  });
  it("parsePluginLines orders mixed timestamp formats by real time", () => {
    const r = parsePluginLines([
      { message: `${P}pubkey NEW`, timestamp: 1_700_000_100 as number },
      { message: `${P}pubkey OLD`, timestamp: "2023-11-14T22:13:20.000Z" as unknown as number },
    ]);
    expect(r.pubkey).toBe("NEW");
  });
});

describe("plugin version line", () => {
  it("parsePluginLines takes the latest version line", () => {
    expect(parsePluginLines([{ message: `${P}version 0.1.0`, timestamp: 1 }, { message: `${P}version 0.2.0`, timestamp: 2 }]).version).toBe("0.2.0");
    expect(parsePluginLines([{ message: `${P}pubkey AAA`, timestamp: 1 }]).version).toBeUndefined();
  });
  it("a version text that is not a plain version is ignored", () => {
    for (const bad of ["<script>x</script>", "1.0 beta", "a".repeat(65), "1.0\u0000", "../../x"]) {
      expect(parsePluginLines([{ message: `${P}version ${bad}`, timestamp: 1 }]).version).toBeUndefined();
    }
    expect(parsePluginLines([{ message: `${P}version 1.2.3-rc.1+build5`, timestamp: 1 }]).version).toBe("1.2.3-rc.1+build5");
  });
  it("agents.json is written only when the version actually changes", async () => {
    const w = world({ dir });
    await ready(w);
    const pub = w.kp.publicKey;
    const orig = w.f.fetchImpl;
    const f2 = (async (u: any, i: any) => /logs\/filter\?/.test(String(u))
      ? new Response(JSON.stringify({ events: [{ message: `${P}pubkey ${pub}`, timestamp: 1 }, { message: `${P}version 0.3.0`, timestamp: 2 }] }), { status: 200, headers: { "content-type": "application/json" } })
      : orig(u, i)) as typeof fetch;
    const s2 = new Session(new LocalStore(dir, "sec"), f2);
    const store = new LocalStore(dir, false);
    const keys = new AgentKeys(store);
    await keys.refresh(s2, "A1");
    const spy = vi.spyOn(store, "writeJson");
    await keys.refresh(s2, "A1");
    await keys.refresh(s2, "A1");
    expect(spy).not.toHaveBeenCalled();
  });
  it("AgentKeys records the version from the logs and updates it without touching the pinned key", async () => {
    const w = world({ dir });
    await ready(w);
    const pub = w.kp.publicKey;
    let version = "0.1.0";
    const orig = w.f.fetchImpl;
    const f2 = (async (u: any, i: any) => {
      const url = String(u);
      if (/logs\/filter\?/.test(url)) return new Response(JSON.stringify({ events: [{ message: `${P}pubkey ${pub}`, timestamp: 1 }, { message: `${P}version ${version}`, timestamp: 2 }] }), { status: 200, headers: { "content-type": "application/json" } });
      return orig(u, i);
    }) as typeof fetch;
    const s2 = new Session(new LocalStore(dir, "sec"), f2);
    const keys = new AgentKeys(new LocalStore(dir, false));
    expect((await keys.refresh(s2, "A1"))?.version).toBe("0.1.0");
    version = "0.2.0";
    const r = await keys.refresh(s2, "A1");
    expect(r?.version).toBe("0.2.0");
    expect(r?.keyChanged).toBeUndefined();
    expect(keys.get("A1")?.version).toBe("0.2.0");
    expect(keys.get("A1")?.publicKey).toBe(pub);
  });
});

describe("parsePluginLines", () => {
  it("accepts the agent's 'Output: ' prefix on asset-script lines", () => {
    const r = parsePluginLines([{ message: `Output: ${P}install-ok 1.2.3`, timestamp: 1 }]);
    expect(r.install).toEqual({ ok: true, detail: "1.2.3" });
  });
  it("takes the latest pubkey/install and collects acks", () => {
    const r = parsePluginLines([
      { message: `${P}pubkey AAA`, timestamp: 1 },
      { message: "noise", timestamp: 2 },
      { message: `${P}cred-ack F1 123`, timestamp: 3 },
      { message: `${P}pubkey BBB`, timestamp: 4 },
      { message: `${P}install-fail oops`, timestamp: 5 },
      { message: `${P}install-ok 1.2`, timestamp: 6 },
      { message: `${P}cred-ack F2 456\n${P}cred-ack F1 789`, timestamp: 7 },
    ]);
    expect(r.pubkey).toBe("BBB");
    expect(r.install).toEqual({ ok: true, detail: "1.2" });
    expect(r.acks).toEqual([{ flowId: "F1", sentAt: 123 }, { flowId: "F2", sentAt: 456 }, { flowId: "F1", sentAt: 789 }]);
    expect(parsePluginLines([])).toEqual({ acks: [] });
  });
});

describe("AgentKeys (TOFU)", () => {
  it("stores first key, keeps it when a different one appears", async () => {
    const w = world({ dir });
    await ready(w);
    const a = await w.keys.refresh(w.session, "A1");
    expect(a?.publicKey).toBe(w.kp.publicKey);
    expect(a?.fingerprint).toBe(fingerprint(w.kp.publicKey));
    expect(a?.keyChanged).toBeFalsy();
    expect(new AgentKeys(w.store).get("A1")?.publicKey).toBe(w.kp.publicKey);
    w.state.pubkey = generateKeyPair().publicKey;
    const b = await w.keys.refresh(w.session, "A1");
    expect(b?.keyChanged).toBe(true);
    expect(b?.publicKey).toBe(w.kp.publicKey);
    expect(w.keys.get("A1")?.publicKey).toBe(w.kp.publicKey);
  });
  it("reports the new fingerprint on a key change; forget() lets the next refresh re-pin", async () => {
    const w = world({ dir });
    await ready(w);
    await w.keys.refresh(w.session, "A1");
    const next = generateKeyPair().publicKey;
    w.state.pubkey = next;
    const b = await w.keys.refresh(w.session, "A1");
    expect(b).toMatchObject({ keyChanged: true, fingerprint: fingerprint(w.kp.publicKey), newPublicKey: next, newFingerprint: fingerprint(next) });
    expect(w.keys.forget("A1")).toBe(true);
    expect(w.keys.get("A1")).toBeUndefined();
    expect(w.keys.forget("A1")).toBe(false);
    const c = await w.keys.refresh(w.session, "A1");
    expect(c?.keyChanged).toBeFalsy();
    expect(c?.publicKey).toBe(next);
    expect(w.keys.get("A1")?.fingerprint).toBe(fingerprint(next));
    expect(() => w.keys.forget("../x")).toThrow(/invalid agentId/);
  });
  it("returns stored key when logs have none; undefined when nothing known; ignores garbage keys", async () => {
    const w = world({ dir });
    await ready(w);
    w.state.pubkey = "not-a-key";
    expect(await w.keys.refresh(w.session, "A1")).toBeUndefined();
    w.state.pubkey = w.kp.publicKey;
    await w.keys.refresh(w.session, "A1");
    w.state.pubkey = undefined;
    expect((await w.keys.refresh(w.session, "A1"))?.publicKey).toBe(w.kp.publicKey);
  });
});

describe("AgentKeys.refresh log window (fix round 1)", () => {
  function keyWorld(pagesWithToken: boolean) {
    const older = generateKeyPair().publicKey;
    const newest = generateKeyPair().publicKey;
    const starts: number[] = [];
    const f = fakeFetch((c: Call) => {
      if (c.url.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
      if (c.url.includes("/agent/A1/logs/filter?")) {
        starts.push(Number(new URL(c.url).searchParams.get("startTime")));
        const first = !new URL(c.url).searchParams.get("nextToken");
        return { status: 200, body: { events: first ? [{ message: `${P}pubkey ${older}`, timestamp: Date.now() - 60_000 }] : [], ...(pagesWithToken ? { nextToken: `t${starts.length}` } : {}) } };
      }
      if (c.url.endsWith("/agent/A1/logs")) return { status: 200, body: { logEventsInfo: { events: [{ message: `${P}pubkey ${newest}`, timestamp: Date.now() - 1000 }] } } };
      return { status: 404, body: {} };
    });
    const store = new LocalStore(dir, "sec");
    const session = new Session(store, f.fetchImpl);
    const warnings: string[] = [];
    const keys = new AgentKeys(store, (m) => warnings.push(m));
    return { f, session, keys, warnings, starts, older, newest };
  }

  it("a truncated window still finds the newest pubkey (merged from the latest stream) and warns", async () => {
    const k = keyWorld(true);
    await k.session.login("a@b.c", "pw");
    k.session.setProject("P1");
    const r = await k.keys.refresh(k.session, "A1");
    expect(r?.publicKey).toBe(k.newest);
    expect(k.warnings.some((w) => /truncated/.test(w))).toBe(true);
    expect(k.f.calls.some((c) => c.url.endsWith("/agent/A1/logs"))).toBe(true);
  });

  it("listing looks back 30 min; the pre-handoff refresh 6 h; no warning when not truncated", async () => {
    const k = keyWorld(false);
    await k.session.login("a@b.c", "pw");
    k.session.setProject("P1");
    const t0 = Date.now();
    expect((await k.keys.refresh(k.session, "A1"))?.publicKey).toBe(k.older);
    await k.keys.refresh(k.session, "A1", KEY_LOOKBACK_MS);
    expect(KEY_LIST_LOOKBACK_MS).toBe(30 * 60_000);
    expect(Math.abs(t0 - KEY_LIST_LOOKBACK_MS - k.starts[0])).toBeLessThan(5_000);
    expect(Math.abs(t0 - KEY_LOOKBACK_MS - k.starts[1])).toBeLessThan(5_000);
    expect(k.warnings).toEqual([]);
    expect(k.f.calls.some((c) => c.url.endsWith("/agent/A1/logs"))).toBe(false);
  });
});

describe("Handoff", () => {
  it("acked path removes env", async () => {
    const w = world({ dir, env: { FOO: "bar" } });
    await ready(w);
    w.vault.setShared("F1", { n1: { password: "s3cret" } });
    expect(await w.handoff.send("F1", "A1")).toBe("acked");
    expect(w.state.puts).toHaveLength(2);
    expect(w.state.puts[0].NRPE_PLUGIN_CRED).toBeTruthy();
    expect(w.state.puts[0].NRPE_PLUGIN).toBe("1");
    expect(w.state.puts[1]).not.toHaveProperty("NRPE_PLUGIN_CRED");
    expect(w.state.puts[1].NRPE_PLUGIN).toBe("1");
    // enebular answers 400 to any env name starting with ENEBULAR_ (verified)
    for (const p of w.state.puts) expect(Object.keys(p).filter((k) => k.startsWith("ENEBULAR_"))).toEqual([]);
    const body = w.state.opened[0];
    // the pre-handoff key refresh looks back 6 h (fix round 1); the listing default is 30 min
    const firstStart = Number(new URL(w.f.calls.find((c) => c.url.includes("/logs/filter?"))!.url).searchParams.get("startTime"));
    expect(Date.now() - firstStart).toBeGreaterThan(KEY_LOOKBACK_MS - 60_000);
    // R11: the ack poll asks logs/filter for [sentAt - 60 s, now]
    const q = w.f.calls.filter((c) => c.url.includes("/logs/filter?")).map((c) => new URL(c.url).searchParams);
    const ackPoll = q.find((p) => Number(p.get("startTime")) === body.sentAt - 60_000);
    expect(ackPoll).toBeDefined();
    expect(Number(ackPoll!.get("endTime"))).toBeGreaterThanOrEqual(body.sentAt);
    expect(body).toMatchObject({ flowId: "F1", creds: { n1: { password: "s3cret" } } });
    expect(typeof body.sentAt).toBe("number");
    // plaintext credential never appears in any request sent to enebular
    expect(JSON.stringify(w.f.calls.filter((c) => c.method === "PUT"))).not.toContain("s3cret");
  });
  it("records NRPE_PLUGIN_CRED before the PUT and clears the record after removal", async () => {
    const w = world({ dir, env: { FOO: "bar" } });
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("acked");
    expect(w.state.pendingAtPut[0]).toEqual([expect.objectContaining({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] })]);
    expect(w.pending.list()).toEqual([]);
  });
  it("keeps the record when NRPE_PLUGIN_CRED cannot be removed", async () => {
    const w = world({ dir, failPut: [2, 3, 4] });
    await ready(w);
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow(/failed to remove NRPE_PLUGIN_CRED/);
    expect(w.pending.list()).toEqual([expect.objectContaining({ kind: "env", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] })]);
  });
  it("timeout still removes env", async () => {
    const w = world({ dir, ackMode: "never" });
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("timeout");
    expect(w.state.puts).toHaveLength(2);
    expect(w.state.puts[1]).not.toHaveProperty("NRPE_PLUGIN_CRED");
    expect(w.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(60_000 + 15_000);
  });
  describe("late ack recheck (enebular drops log lines around the agent restart)", () => {
    // clock starts at 1_000_000; the 60 s wait ends between 1_060_000 and 1_075_000
    const T0 = 1_000_000 + 75_000;
    const hooksFor = () => {
      const ev: string[] = [];
      return { ev, hooks: { onScheduled: () => ev.push("scheduled"), onLate: () => ev.push("late"), onGiveUp: () => ev.push("giveup"), onSuperseded: () => ev.push("superseded") } };
    };
    it("timeout keeps the result and removes the env as before; an ack appearing by the +5 min read is reported late and recorded", async () => {
      const w = world({ dir, ackMode: "late", lateAt: T0 + 4 * 60_000 }); // after +2 min, before +5 min
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      const { ev, hooks } = hooksFor();
      expect(await w.handoff.send("F1", "A1", hooks)).toBe("timeout");
      expect(w.state.puts[1]).not.toHaveProperty("NRPE_PLUGIN_CRED");
      expect(ev).toEqual(["scheduled"]);
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true); // a timed-out non-empty send is recorded at once (the ack may only be lost)
      await w.handoff.idle();
      expect(ev).toEqual(["scheduled", "late"]);
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true);
      // the reads covered [sentAt - 60 s, now]
      const reads = w.f.calls.filter((c) => c.method === "GET" && /logs\/filter\?/.test(c.url));
      expect(reads.length).toBeGreaterThanOrEqual(3);
    });
    it("no ack by +10 min: gives up (final timeout), the timed-out non-empty send stays recorded", async () => {
      const w = world({ dir, ackMode: "never" });
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      const { ev, hooks } = hooksFor();
      expect(await w.handoff.send("F1", "A1", hooks)).toBe("timeout");
      await w.handoff.idle();
      expect(ev).toEqual(["scheduled", "giveup"]);
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true); // still recorded: the device may hold the secrets
    });
    it("a logout aborts the pending sleeps at once (the chain ends without the sleep ever finishing)", async () => {
      const w = world({ dir, ackMode: "never" });
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      const h2 = new Handoff(w.session, w.vault, w.keys, { ...w.hopts, sleep: async (ms: number) => { w.clock.t += ms; if (ms >= 120_000) await new Promise<void>(() => {}); } }); // the recheck sleeps never wake by themselves
      const { ev, hooks } = hooksFor();
      expect(await h2.send("F1", "A1", hooks)).toBe("timeout");
      w.session.logout();
      await h2.idle();
      expect(ev).toEqual(["scheduled", "giveup"]);
    });
    it("a failing EMPTY-bundle PUT does not supersede the older chain or the latest record", async () => {
      const o: any = { dir, ackMode: "never", failPut: [] as number[] };
      const w = world(o);
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const h2 = new Handoff(w.session, w.vault, w.keys, { ...w.hopts, sleep: async (ms: number) => { w.clock.t += ms; if (ms >= 120_000) await gate; } });
      const first = hooksFor();
      expect(await h2.send("F1", "A1", first.hooks)).toBe("timeout"); // PUT 1 (send) and 2 (removal)
      w.vault.setShared("F1", {}); // the next send is an empty clear
      o.failPut = [3]; // its PUT fails
      await expect(h2.send("F1", "A1")).rejects.toThrow();
      release();
      await h2.idle();
      expect(first.ev).toEqual(["scheduled", "giveup"]); // never "superseded": the failed send replaced nothing
    });
    it("a timed-out NON-empty send counts as handed off, so a later empty deploy still sends a clearing bundle", async () => {
      const w = world({ dir, ackMode: "never" });
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      expect(await w.handoff.send("F1", "A1")).toBe("timeout");
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true);
      // an empty-bundle timeout does not change the record
      w.vault.setShared("F1", {});
      expect(await w.handoff.send("F1", "A1")).toBe("timeout");
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true);
    });
    it("a throwing non-empty PUT supersedes an older clear whose recheck is running: its late ack cannot unmark the pair", async () => {
      const o: any = { dir, ackMode: "match", failPut: [] as number[] };
      const w = world(o);
      await ready(w);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const h2 = new Handoff(w.session, w.vault, w.keys, { ...w.hopts, sleep: async (ms: number) => { w.clock.t += ms; if (ms >= 120_000) await gate; } });
      w.vault.setShared("F1", { n1: { password: "x" } });
      expect(await h2.send("F1", "A1")).toBe("acked");
      expect(h2.wasHandedOff("F1", "A1")).toBe(true);
      // an empty clear times out (its ack is only lost) and its recheck is waiting
      w.vault.setShared("F1", {});
      o.ackMode = "never";
      const clear = hooksFor();
      expect(await h2.send("F1", "A1", clear.hooks)).toBe("timeout");
      // a non-empty send whose PUT throws (it may have been applied)
      w.vault.setShared("F1", { n1: { password: "y" } });
      o.failPut = [w.state.putCount + 1];
      await expect(h2.send("F1", "A1")).rejects.toThrow();
      expect(h2.wasHandedOff("F1", "A1")).toBe(true);
      // the old chain now wakes: it is superseded and may not touch the record (even though the ack is in the log)
      o.ackMode = "match";
      release();
      await h2.idle();
      expect(clear.ev).toEqual(["scheduled", "superseded"]);
      expect(h2.wasHandedOff("F1", "A1")).toBe(true);
    });
    it("a first PUT that throws after a non-empty bundle still marks the pair as handed off (it may have been applied); an empty bundle does not", async () => {
      const w = world({ dir, ackMode: "match", failPut: [1] });
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      await expect(w.handoff.send("F1", "A1")).rejects.toThrow();
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true);
      const e = world({ dir: mkdtempSync(join(tmpdir(), "enb-")), ackMode: "match", failPut: [1] });
      await ready(e);
      e.vault.setShared("F1", {});
      await expect(e.handoff.send("F1", "A1")).rejects.toThrow();
      expect(e.handoff.wasHandedOff("F1", "A1")).toBe(false);
    });
    it("a stale late ack cannot corrupt handed-off: clear times out, a newer non-empty send is acked, the old chain is superseded", async () => {
      const o: any = { dir, ackMode: "match" };
      const w = world(o);
      await ready(w);
      // 1. a non-empty handoff is acked: the device holds secrets
      w.vault.setShared("F1", { n1: { password: "x" } });
      expect(await w.handoff.send("F1", "A1")).toBe("acked");
      expect(w.handoff.wasHandedOff("F1", "A1")).toBe(true);
      // 2. the user clears the credentials; the clearing (empty bundle) times out and a recheck chain starts
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const h2 = new Handoff(w.session, w.vault, w.keys, { ...w.hopts, plain: undefined, sleep: async (ms: number) => { w.clock.t += ms; if (ms >= 120_000) await gate; } });
      // (h2 shares the world's session/vault; its own memo stands in for the same pair record)
      w.vault.setShared("F1", { n1: { password: "x" } });
      expect(await h2.send("F1", "A1")).toBe("acked");
      w.vault.setShared("F1", {});
      o.ackMode = "never";
      const clear = hooksFor();
      expect(await h2.send("F1", "A1", clear.hooks)).toBe("timeout");
      // 3. a newer non-empty send for the same pair is acked
      w.vault.setShared("F1", { n1: { password: "y" } });
      o.ackMode = "match";
      const again = hooksFor();
      expect(await h2.send("F1", "A1", again.hooks)).toBe("acked");
      expect(h2.wasHandedOff("F1", "A1")).toBe(true);
      // 4. the late ack for the clear would have arrived now: the old chain is superseded and touches nothing
      release();
      await h2.idle();
      expect(clear.ev).toEqual(["scheduled", "superseded"]);
      expect(h2.wasHandedOff("F1", "A1")).toBe(true); // the device holds secrets again; the record says so
    });
    it("a logout stops the rechecks (no log reads after it)", async () => {
      const w = world({ dir, ackMode: "late", lateAt: T0 + 4 * 60_000 });
      await ready(w);
      w.vault.setShared("F1", { n1: { password: "x" } });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const h2 = new Handoff(w.session, w.vault, w.keys, { ...w.hopts, sleep: async (ms: number) => { w.clock.t += ms; if (ms >= 120_000) await gate; } });
      const { ev, hooks } = hooksFor();
      expect(await h2.send("F1", "A1", hooks)).toBe("timeout");
      const readsBefore = w.f.calls.filter((c) => /logs\/filter\?/.test(c.url)).length;
      w.session.logout();
      release();
      await h2.idle();
      expect(ev).toEqual(["scheduled", "giveup"]);
      expect(w.f.calls.filter((c) => /logs\/filter\?/.test(c.url)).length).toBe(readsBefore);
    });
  });
  it("an ack for another sentAt does not count", async () => {
    const w = world({ dir, ackMode: "wrong-sentAt" });
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("timeout");
  });
  it("skips handoff without pubkey", async () => {
    const w = world({ dir });
    w.state.pubkey = undefined;
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("no-pubkey");
    expect(w.state.putCount).toBe(0);
  });
  it("key-changed blocks send", async () => {
    const w = world({ dir });
    await ready(w);
    await w.keys.refresh(w.session, "A1");
    w.state.pubkey = generateKeyPair().publicKey;
    expect(await w.handoff.send("F1", "A1")).toBe("key-changed");
    expect(w.state.putCount).toBe(0);
  });
  it("existing user env vars are preserved", async () => {
    const w = world({ dir, env: { FOO: "bar" } });
    await ready(w);
    await w.handoff.send("F1", "A1");
    expect(w.state.puts[0].FOO).toBe("bar");
    expect(w.state.puts[1].FOO).toBe("bar");
  });
  it("removal picks up env changes made in the meantime and drops a stale cred", async () => {
    const w = world({ dir, env: { FOO: "bar", NRPE_PLUGIN_CRED: "stale" } });
    await ready(w);
    await w.handoff.send("F1", "A1");
    expect(w.state.puts[1]).toEqual({ FOO: "bar", NRPE_PLUGIN: "1" });
  });
  it("bundle too large throws before any PUT", async () => {
    const w = world({ dir });
    await ready(w);
    w.vault.setShared("F1", { n1: { blob: "x".repeat(10_000) } });
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow("credential bundle too large");
    expect(w.state.putCount).toBe(0);
  });
  it("error while waiting still removes env and rethrows", async () => {
    const w = world({ dir, failLogsWhileCred: true });
    await ready(w);
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow();
    expect(w.state.puts).toHaveLength(2);
    expect(w.state.puts[1]).not.toHaveProperty("NRPE_PLUGIN_CRED");
  });
  it("first PUT failure still attempts removal and propagates the original error", async () => {
    const w = world({ dir, failPut: [1] });
    await ready(w);
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow(/500|fail/i);
    expect(w.state.putCount).toBe(2);
    expect(w.state.puts).toHaveLength(1);
    expect(w.state.puts[0]).not.toHaveProperty("NRPE_PLUGIN_CRED");
  });
  it("first PUT and removal both failing surfaces both errors", async () => {
    const w = world({ dir, failPut: [1, 2, 3, 4] });
    await ready(w);
    const e: any = await w.handoff.send("F1", "A1").then(() => undefined, (x) => x);
    expect(e).toBeInstanceOf(AggregateError);
    expect(e.errors).toHaveLength(2);
    expect(w.state.putCount).toBe(4);
  });
  it("removal retried up to 3 times then surfaced", async () => {
    const w = world({ dir, failPut: [2, 3, 4] });
    await ready(w);
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow();
    expect(w.state.putCount).toBe(4);
  });
  it("removal succeeds on the third attempt", async () => {
    const w = world({ dir, failPut: [2, 3] });
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("acked");
    expect(w.state.putCount).toBe(4);
    expect(w.state.env).not.toHaveProperty("NRPE_PLUGIN_CRED");
  });
  it("keeps the agent's other env variables (read from device.deviceInfo.envVariables)", async () => {
    const w = world({ dir, env: { MQTT_HOST: "h", NRPE_PLUGIN: "1" } });
    await ready(w);
    expect(await w.handoff.send("F1", "A1")).toBe("acked");
    expect(w.state.puts[0]).toMatchObject({ MQTT_HOST: "h", NRPE_PLUGIN: "1" });
    expect(w.state.puts[0]).toHaveProperty("NRPE_PLUGIN_CRED");
    expect(w.state.env).toEqual({ MQTT_HOST: "h", NRPE_PLUGIN: "1" });
  });
  it("does not send when the agent response has an unexpected shape", async () => {
    const w = world({ dir, agentShape: "legacy" });
    await ready(w);
    await expect(w.handoff.send("F1", "A1")).rejects.toThrow(/deviceInfo/);
    expect(w.state.putCount).toBe(0);
  });
});
