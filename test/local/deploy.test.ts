import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeFetch, Call } from "../helpers/fakeFetch";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { Session } from "../../src/local/session";
import { SerialQueue } from "../../src/ops/queue";
import { generateKeyPair, fingerprint, open } from "../../src/crypto/sealed";
import { AgentKeys, Handoff } from "../../src/local/handoff";
import { DeployService, isDeployDone, isDeployFailed } from "../../src/local/deploy";
import { EnebularHttpError } from "../../src/enebular/client";

const P = "[enebular-plugin] ";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-")); });

// Real shape of GET .../agent/:aid/deploys (verified): { deploys: [{ id, assetVersionId, status, createdAt, ... }] }.
const LATER = "2100-01-01T00:00:00.000Z";
const dep = (status: string, v = "V1", createdAt = LATER) => ({ id: `d-${status}-${v}`, assetVersionId: v, status, actionType: "deviceStateFlow", createdAt });
const deps = (...d: ReturnType<typeof dep>[]) => ({ deploys: d });

describe("isDeployDone / isDeployFailed", () => {
  it("matches by version id and status", () => {
    expect(isDeployDone(deps(dep("deployed")), "V1")).toBe(true);
    expect(isDeployDone(deps(dep("deployed", "V0")), "V1")).toBe(false);
    expect(isDeployDone(deps(dep("deploying")), "V1")).toBe(false);
    expect(isDeployDone(null, "V1")).toBe(false);
    expect(isDeployDone([dep("deployed")], "V1")).toBe(false); // not the real shape
    expect(isDeployFailed(deps(dep("fail")), "V1")).toBe(true);
    expect(isDeployFailed(deps(dep("deployFail")), "V1")).toBe(true); // verified real status
    expect(isDeployFailed(deps(dep("deployed")), "V1")).toBe(false);
  });
  it("ignores deploys of the same version made before `since`, and the newest entry decides", () => {
    const since = Date.parse("2026-10-23T00:00:00Z");
    const old = dep("deployed", "V1", "2026-10-22T00:00:00.000Z");
    expect(isDeployDone(deps(old), "V1", since)).toBe(false);
    const newer = dep("fail", "V1", "2026-10-23T00:00:05.000Z");
    const newest = dep("deployed", "V1", "2026-10-23T00:00:09.000Z");
    expect(isDeployDone(deps(newest, newer, old), "V1", since)).toBe(true);
    expect(isDeployFailed(deps(newer, old), "V1", since)).toBe(true);
  });
});

function setup(deploysFor: (aid: string, n: number) => unknown, opts: { failDeploy?: boolean; gateLogs?: Promise<void> } = {}) {
  const keyPairs: Record<string, ReturnType<typeof generateKeyPair>> = { A: generateKeyPair(), B: generateKeyPair() };
  const envs: Record<string, Record<string, string>> = { A: {}, B: {} };
  const opened: Record<string, any> = {};
  const polls: Record<string, number> = { A: 0, B: 0 };
  const base = "/projects/P1/execution-environment/agent/";
  const f = fakeFetch(async (c: Call) => {
    if (c.url.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
    if (c.method === "POST" && c.url.endsWith("/deploys/flow")) return opts.failDeploy ? { status: 500, body: {} } : { status: 200, body: {} };
    const [aid, rest] = (c.url.split(base)[1] ?? "").split("/");
    if (rest === "deploys") return { status: 200, body: deploysFor(aid, ++polls[aid]) };
    if (c.method === "GET" && rest === undefined) return { status: 200, body: { device: { id: aid, deviceInfo: { envVariables: { ...envs[aid] } } } } };
    if (c.method === "PUT") { envs[aid] = { ...(c.body as any).envVariables }; return { status: 200, body: {} }; }
    if (rest === "logs") {
      if (opts.gateLogs) await opts.gateLogs;
      const events: any[] = [{ message: `${P}pubkey ${keyPairs[aid].publicKey}`, timestamp: 1 }];
      const sealed = envs[aid].NRPE_PLUGIN_CRED;
      if (sealed) {
        const body = JSON.parse(open(keyPairs[aid].privateKey, sealed, fingerprint(keyPairs[aid].publicKey)).toString());
        opened[aid] = body;
        events.push({ message: `${P}cred-ack ${body.flowId} ${body.sentAt}`, timestamp: 2 });
      }
      return { status: 200, body: { events } };
    }
    return { status: 404, body: {} };
  });
  const store = new LocalStore(dir, "sec");
  const session = new Session(store, f.fetchImpl);
  const vault = new Vault(store);
  vault.setShared("F1", { n1: { password: "seed" } }); // a flow with credentials unless a test replaces it
  const clock = { t: 5_000 };
  const o = { timeoutMs: 60_000, pollMs: 1_000, now: () => clock.t, sleep: async (ms: number) => { clock.t += ms; } };
  const plain = new LocalStore(dir, false);
  const handoff = new Handoff(session, vault, new AgentKeys(store), { ...o, plain });
  const svc = new DeployService(session, new SerialQueue(), handoff, { ...o, timeoutMs: 10_000 });
  return { f, session, vault, svc, opened, envs, clock, plain };
}
const settle = async (svc: DeployService, id: string) => {
  for (let i = 0; i < 200 && !["done", "failed"].includes(svc.job(id)!.state); i++) await new Promise((r) => setTimeout(r, 5));
  return svc.job(id)!;
};

describe("DeployService", () => {
  it("deploy job runs handoff per agent with its own overrides", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    t.vault.setShared("F1", { n1: { password: "shared" } });
    t.vault.setOverride("F1", "B", { n1: { password: "bee" } });
    const id = t.svc.start("F1", "V1", ["A", "B"]);
    expect(id).toMatch(/^[0-9a-f]{16,}$/);
    expect(t.svc.job(id)!.state).toBe("deploying");
    const job = await settle(t.svc, id);
    expect(job.state).toBe("done");
    expect(job.perAgent.A).toEqual({ deploy: "done", cred: "acked" });
    expect(job.perAgent.B).toEqual({ deploy: "done", cred: "acked" });
    expect(t.opened.A.creds.n1.password).toBe("shared");
    expect(t.opened.B.creds.n1.password).toBe("bee");
    const dc = t.f.calls.find((c) => c.url.endsWith("/deploys/flow"))!;
    expect(dc.body).toEqual({ assetId: "F1", assetVersionId: "V1", targetIds: ["A", "B"] });
    expect(t.envs.A).not.toHaveProperty("NRPE_PLUGIN_CRED");
    expect(t.envs.B).not.toHaveProperty("NRPE_PLUGIN_CRED");
  });
  it("a flow without credentials skips the handoff: cred none, job done, no env PUT, no pending record", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    t.vault.setShared("F1", { n1: { password: "" } }); // empty values count as nothing
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.state).toBe("done");
    expect(job.perAgent.A).toEqual({ deploy: "done", cred: "none" });
    expect(job.perAgent.B).toEqual({ deploy: "done", cred: "none" });
    expect(t.f.calls.filter((c) => c.method === "PUT")).toEqual([]);
    expect(t.f.calls.some((c) => c.url.endsWith("/logs"))).toBe(false); // not even a key lookup
    expect(t.opened).toEqual({});
  });
  it("mixed: one agent has overrides, the other has nothing", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    t.vault.setShared("F1", { n1: { password: "" } });
    t.vault.setOverride("F1", "B", { n1: { password: "bee" } });
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.state).toBe("done");
    expect(job.perAgent.A.cred).toBe("none");
    expect(job.perAgent.B.cred).toBe("acked");
    expect(t.opened.A).toBeUndefined();
    expect(t.opened.B.creds.n1.password).toBe("bee");
    expect(t.f.calls.filter((c) => c.method === "PUT" && c.url.includes("/agent/A/"))).toEqual([]);
  });
  it("the cred state is sending while the handoff runs (deterministic: the logs reply is gated)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")), { gateLogs: gate });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    t.vault.setShared("F1", { n1: { password: "x" } });
    const id = t.svc.start("F1", "V1", ["A"]);
    const seen = new Set<string>();
    for (let i = 0; i < 2000 && !seen.has("sending"); i++) { seen.add(t.svc.job(id)!.perAgent.A.cred); await new Promise((r) => setTimeout(r, 1)); }
    expect(seen.has("pending")).toBe(true);
    expect(seen.has("sending")).toBe(true);
    expect(t.svc.job(id)!.state).not.toBe("done");
    release();
    expect((await settle(t.svc, id)).perAgent.A.cred).toBe("acked");
  });
  it("stale credentials: after a non-empty handoff, an empty flow sends one empty bundle to clear the device, then the record is dropped", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const rec = () => (t.plain.readJson<Record<string, Record<string, boolean>>>("handed-off.json") ?? {});
    t.vault.setShared("F1", { n1: { password: "x" } });
    expect((await settle(t.svc, t.svc.start("F1", "V1", ["A"]))).perAgent.A.cred).toBe("acked");
    expect(rec()).toEqual({ F1: { A: true } });
    expect(t.opened.A.creds).toEqual({ n1: { password: "x" } });
    t.vault.setShared("F1", {}); // the credentials were cleared in the editor
    const putsBefore = t.f.calls.filter((c) => c.method === "PUT").length;
    const j2 = await settle(t.svc, t.svc.start("F1", "V1", ["A"]));
    expect(j2.perAgent.A.cred).toBe("acked");
    expect(t.opened.A.creds).toEqual({}); // the empty bundle reached the device
    expect(t.f.calls.filter((c) => c.method === "PUT").length).toBeGreaterThan(putsBefore);
    expect(rec()).toEqual({});
    // and now it is a plain skip again
    const putsAfter = t.f.calls.filter((c) => c.method === "PUT").length;
    expect((await settle(t.svc, t.svc.start("F1", "V1", ["A"]))).perAgent.A.cred).toBe("none");
    expect(t.f.calls.filter((c) => c.method === "PUT").length).toBe(putsAfter);
  });
  it("handed-off records of agents that no longer exist are pruned (per flow)", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(t.plain.readJson("handed-off.json")).toEqual({ F1: { A: true, B: true } });
    (t.svc as any).handoff.pruneAgents("F1", new Set(["B"]));
    expect(t.plain.readJson("handed-off.json")).toEqual({ F1: { B: true } });
    (t.svc as any).handoff.pruneAgents("F1", new Set([])); // an empty list (failed/unrecognized response) prunes nothing
    expect(t.plain.readJson("handed-off.json")).toEqual({ F1: { B: true } });
    (t.svc as any).handoff.pruneAgents("F1", new Set(["Z"]));
    expect(t.plain.readJson("handed-off.json")).toEqual({});
  });
  it("deploy-current: prepare runs first (state preparing) and its version is deployed", async () => {
    const t = setup((_a, n) => deps(dep(n < 2 ? "deploying" : "deployed", "VN")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const id = t.svc.startCurrent("F1", ["A"], async () => ({ versionId: "VN", created: true }));
    expect(t.svc.job(id)!.state).toBe("preparing");
    const job = await settle(t.svc, id);
    expect(job).toMatchObject({ state: "done", versionId: "VN", versionCreated: true });
    expect(t.f.calls.find((c) => c.url.endsWith("/deploys/flow"))!.body).toEqual({ assetId: "F1", assetVersionId: "VN", targetIds: ["A"] });
  });
  it("deploy-current: a failing prepare fails the job with the reason and deploys nothing", async () => {
    const t = setup(() => deps());
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const id = t.svc.startCurrent("F1", ["A"], async () => { throw new Error("could not save the flow to enebular: boom"); });
    const job = await settle(t.svc, id);
    expect(job.state).toBe("failed");
    expect(job.error).toBe("could not save the flow to enebular: boom");
    expect(t.f.calls.some((c) => c.url.endsWith("/deploys/flow"))).toBe(false);
  });
  it("deploy-current conflict: the job fails with the reason 'conflict' and deploys nothing", async () => {
    const { ConflictError } = await import("../../src/local/flows");
    const t = setup(() => deps());
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.startCurrent("F1", ["A"], async () => { throw new ConflictError(); }));
    expect(job.state).toBe("failed");
    expect(job.error).toBe("conflict");
    expect(t.f.calls.some((c) => c.url.endsWith("/deploys/flow"))).toBe(false);
  });
  it("failed deploy skips handoff for that agent", async () => {
    const t = setup((a) => deps(dep(a === "A" ? "fail" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.state).toBe("failed");
    expect(job.perAgent.A).toEqual({ deploy: "failed", cred: "skipped" });
    expect(job.perAgent.B.cred).toBe("acked");
  });
  it("a flow deploy that ends deployFail (verified real status) fails that agent and skips its handoff", async () => {
    const t = setup((a) => deps(dep(a === "A" ? "deployFail" : "deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.state).toBe("failed");
    expect(job.perAgent.A).toEqual({ deploy: "failed", cred: "skipped" });
    expect(job.perAgent.B).toEqual({ deploy: "done", cred: "acked" });
    expect(t.envs.A).not.toHaveProperty("NRPE_PLUGIN_CRED");
  });
  it("with several records of the same version, the newest decides (older deployed, newer deployFail)", async () => {
    const older = { ...dep("deployed", "V1", "2100-01-01T00:00:00.000Z"), id: "d-old" };
    const newer = { ...dep("deployFail", "V1", "2100-01-01T00:00:09.000Z"), id: "d-new" };
    const t = setup(() => deps(older, newer)); // list order must not matter
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A"]));
    expect(job.perAgent.A).toEqual({ deploy: "failed", cred: "skipped" });
    const t2 = setup(() => deps({ ...older, status: "deployFail" }, { ...newer, status: "deployed" }));
    await t2.session.login("a@b.c", "pw");
    t2.session.setProject("P1");
    const job2 = await settle(t2.svc, t2.svc.start("F1", "V1", ["A"]));
    expect(job2.perAgent.A).toEqual({ deploy: "done", cred: "acked" });
  });
  it("deploy timeout and API failure", async () => {
    const t = setup(() => deps(dep("deploying")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A"]));
    expect(job.state).toBe("failed");
    expect(job.perAgent.A).toEqual({ deploy: "timeout", cred: "skipped" });
    const t2 = setup(() => deps(), { failDeploy: true });
    await t2.session.login("a@b.c", "pw");
    t2.session.setProject("P1");
    const j2 = await settle(t2.svc, t2.svc.start("F1", "V1", ["A"]));
    expect(j2.state).toBe("failed");
  });
  it("incomplete when a handoff is not acked", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const orig = t.svc as any;
    orig.handoff.send = async (_f: string, a: string) => (a === "A" ? "acked" : "timeout");
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.state).toBe("incomplete");
    expect(job.perAgent.B.cred).toBe("timeout");
  });
  it("timeout then a late ack: the job shows recheckPending, then acked-late and done; without it the final state stays timeout", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const hand = (t.svc as any).handoff;
    let late: (() => void) | undefined;
    hand.send = async (_f: string, a: string, h: any) => {
      if (a === "A") return "acked";
      h.onScheduled();
      late = () => h.onLate();
      return "timeout";
    };
    const id = t.svc.start("F1", "V1", ["A", "B"]);
    const job = await settle(t.svc, id);
    expect(job.state).toBe("incomplete");
    expect(job.recheckPending).toBe(true);
    expect(job.perAgent.B.cred).toBe("timeout");
    late!(); // the +5 min read found the ack
    expect(t.svc.job(id)!.perAgent.B.cred).toBe("acked-late");
    expect(t.svc.job(id)!.state).toBe("done");
    expect(t.svc.job(id)!.recheckPending).toBe(false);

    const t2 = setup(() => deps(dep("deployed")));
    await t2.session.login("a@b.c", "pw");
    t2.session.setProject("P1");
    let giveUp: (() => void) | undefined;
    (t2.svc as any).handoff.send = async (_f: string, _a: string, h: any) => { h.onScheduled(); giveUp = () => h.onGiveUp(); return "timeout"; };
    const j2id = t2.svc.start("F1", "V1", ["A"]);
    expect((await settle(t2.svc, j2id)).recheckPending).toBe(true);
    giveUp!();
    expect(t2.svc.job(j2id)).toMatchObject({ state: "incomplete", recheckPending: false });
    expect(t2.svc.job(j2id)!.perAgent.A.cred).toBe("timeout");
  });
  it("a late ack that lands while another environment's handoff is still running does not leave the job incomplete", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    (t.svc as any).handoff.send = async (_f: string, a: string, h: any) => {
      if (a === "A") { h.onScheduled(); h.onLate(); return "timeout"; } // late ack lands before send() even returns
      await new Promise((r) => setTimeout(r, 20)); // B is still sending afterwards
      return "acked";
    };
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A", "B"]));
    expect(job.perAgent.A.cred).toBe("acked-late");
    expect(job.perAgent.B.cred).toBe("acked");
    expect(job.state).toBe("done");
    expect(job.recheckPending).toBe(false);
  });
  it("superseded is shown as such and counts like a timeout (incomplete); a recheck error does not matter", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    let sup!: () => void;
    (t.svc as any).handoff.send = async (_f: string, _a: string, h: any) => { h.onScheduled(); sup = () => h.onSuperseded(); return "timeout"; };
    const id = t.svc.start("F1", "V1", ["A"]);
    await settle(t.svc, id);
    sup();
    expect(t.svc.job(id)).toMatchObject({ state: "incomplete", recheckPending: false });
    expect(t.svc.job(id)!.perAgent.A.cred).toBe("superseded");
  });
  it("a failed job (error set) is not changed by a late recheck outcome", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    let late!: () => void;
    (t.svc as any).handoff.send = async (_f: string, _a: string, h: any) => { h.onScheduled(); late = () => h.onLate(); return "timeout"; };
    const id = t.svc.start("F1", "V1", ["A"]);
    await settle(t.svc, id);
    t.svc.job(id)!.error = "boom";
    late();
    expect(t.svc.job(id)!.state).toBe("incomplete"); // untouched: job.error is set
  });
  it("ended jobs without pending rechecks are evicted after 30 minutes (on access and by the sweep); pending ones stay", async () => {
    const { JOB_RETENTION_MS } = await import("../../src/local/deploy");
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const svc2 = new DeployService(t.session, new SerialQueue(), (t.svc as any).handoff, { now: () => t.clock.t, sleep: async () => {}, pollMs: 1, timeoutMs: 10_000, sweepMs: 5 });
    t.vault.setShared("F1", {});
    const done = svc2.start("F1", "V1", ["A"]);
    expect((await settle(svc2, done)).state).toBe("done");
    let late!: () => void;
    (svc2 as any).handoff.send = async (_f: string, _a: string, h: any) => { h.onScheduled(); late = () => h.onLate(); return "timeout"; };
    t.vault.setShared("F1", { n1: { password: "x" } });
    const pend = svc2.start("F1", "V1", ["A"]);
    expect((await settle(svc2, pend)).recheckPending).toBe(true);
    t.clock.t += JOB_RETENTION_MS - 1000;
    expect(svc2.job(done)).toBeDefined();
    t.clock.t += 2000; // past 30 min
    await new Promise((r) => setTimeout(r, 30)); // the unref'd sweep runs by itself
    expect((svc2 as any).jobs.has(done)).toBe(false);
    expect(svc2.job(done)).toBeUndefined();
    expect(svc2.job(pend)).toBeDefined(); // a pending recheck keeps it
    late();
    expect(svc2.job(pend)).toMatchObject({ state: "done", recheckPending: false });
    t.clock.t += JOB_RETENTION_MS + 1000;
    expect(svc2.job(pend)).toBeUndefined();
  });
  it("jobs that end with an error or by a rejected queue run are evicted too (recheck ending, queue failure)", async () => {
    const { JOB_RETENTION_MS } = await import("../../src/local/deploy");
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const svc2 = new DeployService(t.session, new SerialQueue(), (t.svc as any).handoff, { now: () => t.clock.t, sleep: async () => {}, pollMs: 1, timeoutMs: 10_000, sweepMs: 100_000 });
    // a recheck outcome on a job that carries job.error
    let late!: () => void;
    (svc2 as any).handoff.send = async (_f: string, _a: string, h: any) => { h.onScheduled(); late = () => h.onLate(); return "timeout"; };
    const id = svc2.start("F1", "V1", ["A"]);
    await settle(svc2, id);
    svc2.job(id)!.error = "boom";
    late();
    t.clock.t += JOB_RETENTION_MS + 1000;
    expect(svc2.job(id)).toBeUndefined();
    // the queue run itself rejects
    const rejecting = new DeployService(t.session, { run: () => Promise.reject(new Error("queue down")) } as any, (t.svc as any).handoff, { now: () => t.clock.t, sweepMs: 100_000 });
    const rid = rejecting.start("F1", "V1", ["A"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(rejecting.job(rid)!.state).toBe("failed");
    t.clock.t += JOB_RETENTION_MS + 1000;
    expect(rejecting.job(rid)).toBeUndefined();
  });
  it("a handoff error from enebular shows only method, path and status in the job", async () => {
    const t = setup(() => deps(dep("deployed")));
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    (t.svc as any).handoff.send = async () => { throw new EnebularHttpError(500, { message: "echo of the sealed bundle" }, "PUT", "/projects/P1/execution-environment/agent/A/env-variables"); };
    const job = await settle(t.svc, t.svc.start("F1", "V1", ["A"]));
    expect(job.perAgent.A.cred).toBe("error: enebular PUT /projects/P1/execution-environment/agent/A/env-variables failed with 500");
    expect(JSON.stringify(job)).not.toContain("echo");
  });
  it("rejects invalid agent ids before any request", () => {
    const t = setup(() => deps());
    expect(() => t.svc.start("F1", "V1", ["A", "../x"])).toThrow(/invalid agentId/);
    expect(t.f.calls).toHaveLength(0);
  });
  it("unknown job id", () => {
    const t = setup(() => deps());
    expect(t.svc.job("nope")).toBeUndefined();
  });
});
