import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeFetch, Call } from "../helpers/fakeFetch";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { SerialQueue } from "../../src/ops/queue";
import { Session } from "../../src/local/session";
import { FlowService } from "../../src/local/flows";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-")); });

function setup(remote: { flow: any[]; packages?: any; credentialIds?: string[] }, authOk = true) {
  const f = fakeFetch((c: Call) => {
    if (c.url.endsWith("/auth/login")) return authOk ? { status: 200, body: { token: "T" } } : { status: 401, body: {} };
        if (c.method === "GET" && /\/flows\/F1$/.test(c.url))
      return { status: 200, body: { assetItem: { sourceCode: { flow: remote.flow, packages: remote.packages ?? {}, credentialIds: remote.credentialIds ?? [] } } } };
    if (c.method === "PUT") return { status: 200, body: {} };
    if (c.method === "POST" && c.url.endsWith("/versions")) return { status: 200, body: { id: "V1" } };
    return { status: 404, body: {} };
  });
  const store = new LocalStore(dir, "sec");
  const session = new Session(store, f.fetchImpl);
  const vault = new Vault(store);
  const svc = new FlowService(session, vault, new SerialQueue());
  return { f, store, session, vault, svc };
}

describe("Session", () => {
  it("login verifies before persisting; restart keeps session; logout clears", async () => {
    const bad = setup({ flow: [] }, false);
    await expect(bad.session.login("a@b.c", "pw")).rejects.toThrow();
    expect(bad.session.config().email).toBeUndefined();
    expect(() => bad.session.client()).toThrow();

    const ok = setup({ flow: [] });
    await ok.session.login("a@b.c", "pw");
    ok.session.setProject("P1");
    ok.session.setOpenFlow("F1", "My");
    const again = new Session(new LocalStore(dir, "sec"), ok.f.fetchImpl);
    expect(again.config()).toMatchObject({ email: "a@b.c", projectId: "P1", openFlowId: "F1", openFlowTitle: "My" });
    expect(again.client()).toBeTruthy();
    again.logout();
    expect(again.config()).toEqual({});
    expect(() => again.client()).toThrow();
  });
});

describe("FlowService", () => {
  it("save sends packages and empty credentialIds; vault only gets non-empty creds", async () => {
    const { f, session, vault, svc } = setup({ flow: [] });
    await session.login("a@b.c", "pw");
    session.setProject("P1");
    vault.setShared("F1", { gone: { p: "old" } });
    const flows = [{ id: "t", type: "tab" }, { id: "b", type: "mqtt-broker", credentials: { password: "x" } }, { id: "c", type: "x" }];
    await svc.save("F1", flows, { "node-red-contrib-x": "1.0.0" }, (id) => (id === "b" ? { password: "x" } : id === "c" ? {} : undefined));
    const put = f.calls.find((c) => c.method === "PUT")!;
    expect(put.body).toEqual({
      flow: [{ id: "t", type: "tab" }, { id: "b", type: "mqtt-broker" }, { id: "c", type: "x" }],
      packages: { "node-red-contrib-x": "1.0.0" },
      credentialIds: [],
    });
    expect(vault.getShared("F1")).toEqual({ b: { password: "x" } });
  });

  it("createVersion refuses when remote differs", async () => {
    const { f, session, svc } = setup({ flow: [{ id: "a", type: "t" }] });
    await session.login("a@b.c", "pw");
    session.setProject("P1");
    await expect(svc.createVersion("F1", "t", "d", [{ id: "a", type: "t", z: 1 }])).rejects.toThrow("enebular flow differs from local; save first");
    expect(f.calls.some((c) => c.method === "POST" && c.url.endsWith("/versions"))).toBe(false);
  });

  it("createVersion posts when equal (credentials/order ignored)", async () => {
    const { f, session, svc } = setup({ flow: [{ id: "a", type: "t" }, { id: "b", type: "u" }] });
    await session.login("a@b.c", "pw");
    session.setProject("P1");
    const r = await svc.createVersion("F1", "t", "d", [{ id: "b", type: "u", credentials: { p: 1 } }, { id: "a", type: "t" }]);
    expect(r).toEqual({ id: "V1" });
    expect(f.calls.find((c) => c.url.endsWith("/versions") && c.method === "POST")!.body).toEqual({ title: "t", description: "d" });
  });

  it("openPayload merges vault creds and warns on enebular-side credentials", async () => {
    const { session, vault, svc } = setup({ flow: [{ id: "a", type: "t" }, { id: "b", type: "u" }], credentialIds: ["cid"] });
    await session.login("a@b.c", "pw");
    session.setProject("P1");
    vault.setShared("F1", { a: { password: "s" } });
    const p = await svc.openPayload("F1");
    expect(p.flows).toEqual([{ id: "a", type: "t", credentials: { password: "s" } }, { id: "b", type: "u" }]);
    expect(p.warnings).toEqual(["enebular-side credentials are not carried over"]);
  });

  it("openPayload has no warnings when credentialIds empty", async () => {
    const { session, svc } = setup({ flow: [] });
    await session.login("a@b.c", "pw");
    session.setProject("P1");
    expect((await svc.openPayload("F1")).warnings).toEqual([]);
  });
});

import { versionTitle, VERSION_DESCRIPTION } from "../../src/local/flows";

describe("FlowService.ensureCurrentVersion (deploy-current)", () => {
  type V = { id: string; createdAt: string; sourceCode: { flow: any[]; packages?: Record<string, string> } };
  function world(o: { remote: any[]; versions: V[]; failPut?: boolean; raceFlow?: any[]; responseFlow?: any[]; remotePackages?: Record<string, string> }) {
    const state = { remote: o.remote, versions: o.versions, packages: o.remotePackages ?? {} };
    const f = fakeFetch((c: Call) => {
      if (c.url.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
      if (c.method === "GET" && /\/flows\/F1$/.test(c.url)) return { status: 200, body: { assetItem: { sourceCode: { flow: state.remote, packages: state.packages, credentialIds: [] } } } };
      if (c.method === "PUT" && c.url.endsWith("/flows/F1/source")) {
        if (o.failPut) return { status: 500, body: {} };
        state.remote = (c.body as any).flow; state.packages = (c.body as any).packages; return { status: 200, body: {} };
      }
      if (c.method === "GET" && /\/flows\/F1\/versions/.test(c.url)) return { status: 200, body: { items: state.versions, pageCount: 1 } };
      if (c.method === "POST" && c.url.endsWith("/flows/F1/versions")) {
        state.versions = [...state.versions, { id: "VNEW", createdAt: new Date().toISOString(), sourceCode: { flow: o.raceFlow ?? state.remote } }];
        return { status: 200, body: { id: "VNEW", ...(o.responseFlow ? { sourceCode: { flow: o.responseFlow } } : {}) } };
      }
      return { status: 404, body: {} };
    });
    const store = new LocalStore(dir, "sec");
    const session = new Session(store, f.fetchImpl);
    const vault = new Vault(store);
    return { f, session, vault, svc: new FlowService(session, vault, new SerialQueue()) };
  }
  const ready = async (w: ReturnType<typeof world>) => { await w.session.login("a@b.c", "pw"); w.session.setProject("P1"); };
  const NOW = new Date(2026, 9, 23, 7, 5);
  const local = [{ id: "a", type: "t", z: 1 }];
  const creds = (id: string) => (id === "a" ? { password: "pw" } : undefined);
  const puts = (w: ReturnType<typeof world>) => w.f.calls.filter((c) => c.method === "PUT");
  const posts = (w: ReturnType<typeof world>) => w.f.calls.filter((c) => c.method === "POST" && c.url.endsWith("/versions"));

  it("title is 'Node-RED YYYY-MM-DD HH:mm' in local time, within 30 characters", () => {
    expect(versionTitle(NOW)).toBe("Node-RED 2026-10-23 07:05");
    expect([...versionTitle(NOW)].length).toBeLessThanOrEqual(30);
  });
  it("reuses the newest version when it is the same flow; no save, no new version; creds are synced", async () => {
    const w = world({ remote: local, versions: [
      { id: "V-old", createdAt: "2026-10-01T00:00:00Z", sourceCode: { flow: [{ id: "a", type: "t", z: 0 }] } },
      { id: "V-new", createdAt: "2026-10-22T00:00:00Z", sourceCode: { flow: local } },
    ] });
    await ready(w);
    expect(await w.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).toEqual({ versionId: "V-new", created: false });
    expect(puts(w)).toEqual([]);
    expect(posts(w)).toEqual([]);
    expect(w.vault.getShared("F1")).toEqual({ a: { password: "pw" } });
  });
  it("creates a version when the newest one differs (an older same-flow version does not count)", async () => {
    const w = world({ remote: local, versions: [
      { id: "V-old", createdAt: "2026-10-01T00:00:00Z", sourceCode: { flow: local } },
      { id: "V-new", createdAt: "2026-10-22T00:00:00Z", sourceCode: { flow: [{ id: "a", type: "t", z: 9 }] } },
    ] });
    await ready(w);
    expect(await w.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).toEqual({ versionId: "VNEW", created: true });
    expect(posts(w)[0].body).toEqual({ title: "Node-RED 2026-10-23 07:05", description: VERSION_DESCRIPTION });
    expect(VERSION_DESCRIPTION).toBe("deployed from Node-RED (@eucassoc/node-red-plugin-enebular)");
  });
  it("re-saves first when enebular is stale (the last save failed), then makes the version", async () => {
    const w = world({ remote: [{ id: "a", type: "t", z: 0 }], versions: [] });
    await ready(w);
    const r = await w.svc.ensureCurrentVersion("F1", local, { "node-red-contrib-x": "1.0.0" }, creds, NOW);
    expect(r).toEqual({ versionId: "VNEW", created: true });
    expect(puts(w)).toHaveLength(1);
    expect((puts(w)[0].body as any).packages).toEqual({ "node-red-contrib-x": "1.0.0" });
    // order: PUT before the version POST
    expect(w.f.calls.indexOf(puts(w)[0])).toBeLessThan(w.f.calls.indexOf(posts(w)[0]));
    expect(w.vault.getShared("F1")).toEqual({ a: { password: "pw" } });
  });
  it("fails with a clear reason when the re-save fails, creating nothing", async () => {
    const w = world({ remote: [], versions: [], failPut: true });
    await ready(w);
    await expect(w.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).rejects.toThrow(/could not save the flow to enebular: .*500/);
    expect(posts(w)).toEqual([]);
    expect(w.vault.getShared("F1")).toEqual({});
  });
  it("race: if the new version is not what we meant to deploy (someone saved in between), it fails with a ConflictError", async () => {
    const w = world({ remote: local, versions: [], raceFlow: [{ id: "a", type: "t", z: 99 }] });
    await ready(w);
    await expect(w.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).rejects.toBeInstanceOf(ConflictError);
  });
  it("the created version is verified from the create response's sourceCode when present (no list lookup)", async () => {
    const ok = world({ remote: local, versions: [], responseFlow: local });
    await ready(ok);
    expect(await ok.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).toEqual({ versionId: "VNEW", created: true });
    // list is read once (before), not again for verification
    expect(ok.f.calls.filter((c) => c.method === "GET" && /\/versions/.test(c.url))).toHaveLength(1);
    const bad = world({ remote: local, versions: [], responseFlow: [{ id: "a", type: "t", z: 7 }] });
    await ready(bad);
    await expect(bad.svc.ensureCurrentVersion("F1", local, {}, creds, NOW)).rejects.toBeInstanceOf(ConflictError);
  });
  it("a packages difference triggers a re-save and prevents reusing a version with other packages; omitted packages never do", async () => {
    const pk = { "node-red-contrib-x": "1.0.0" };
    const w = world({ remote: local, remotePackages: {}, versions: [{ id: "V-old", createdAt: "2026-10-22T00:00:00Z", sourceCode: { flow: local, packages: {} } }] });
    await ready(w);
    expect(await w.svc.ensureCurrentVersion("F1", local, pk, creds, NOW)).toEqual({ versionId: "VNEW", created: true });
    expect(puts(w)).toHaveLength(1);
    const w2 = world({ remote: local, remotePackages: { a: "1" }, versions: [{ id: "V-old", createdAt: "2026-10-22T00:00:00Z", sourceCode: { flow: local, packages: { a: "1" } } }] });
    await ready(w2);
    expect(await w2.svc.ensureCurrentVersion("F1", local, undefined, creds, NOW)).toEqual({ versionId: "V-old", created: false });
    expect(puts(w2)).toEqual([]);
  });
});

import { ConflictError } from "../../src/local/flows";
import { flowHash } from "../../src/flow/sanitize";

describe("conflict detection (baseline per flow)", () => {
  function world() {
    const state = { remote: [{ id: "a", type: "t", z: 1 }] as any[], versions: [] as any[] };
    const f = fakeFetch((c: Call) => {
      if (c.url.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
      if (c.method === "GET" && /\/flows\/F1$/.test(c.url)) return { status: 200, body: { assetItem: { sourceCode: { flow: state.remote, packages: {}, credentialIds: [] } } } };
      if (c.method === "PUT" && c.url.endsWith("/flows/F1/source")) { state.remote = (c.body as any).flow; return { status: 200, body: {} }; }
      if (c.method === "GET" && /\/versions/.test(c.url)) return { status: 200, body: { items: state.versions, pageCount: 1 } };
      if (c.method === "POST" && c.url.endsWith("/versions")) { state.versions = [{ id: "VNEW", createdAt: new Date().toISOString(), sourceCode: { flow: state.remote } }]; return { status: 200, body: { id: "VNEW" } }; }
      return { status: 404, body: {} };
    });
    const store = new LocalStore(dir, "sec");
    const plain = new LocalStore(dir, false);
    const session = new Session(store, f.fetchImpl);
    const vault = new Vault(store);
    const mk = () => new FlowService(session, vault, new SerialQueue(), plain);
    return { f, state, session, plain, mk, svc: mk() };
  }
  const ready = async (w: ReturnType<typeof world>) => { await w.session.login("a@b.c", "pw"); w.session.setProject("P1"); };
  const puts = (w: ReturnType<typeof world>) => w.f.calls.filter((c) => c.method === "PUT");
  const mine = [{ id: "a", type: "t", z: 1 }, { id: "b", type: "u" }];
  const theirs = [{ id: "a", type: "t", z: 2 }];
  const none = () => undefined;

  it("hash ignores credentials and node order", () => {
    expect(flowHash([{ id: "b", type: "u", credentials: { p: 1 } }, { id: "a", type: "t" }])).toBe(flowHash([{ id: "a", type: "t" }, { id: "b", type: "u" }]));
    expect(flowHash([{ id: "a", type: "t", z: 1 }])).not.toBe(flowHash([{ id: "a", type: "t", z: 2 }]));
  });
  it("a normal save (remote unchanged since the baseline) goes through and moves the baseline", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", w.state.remote);
    await w.svc.save("F1", mine, {}, none);
    expect(puts(w)).toHaveLength(1);
    expect(w.svc.baseline("F1")).toBe(flowHash(mine));
  });
  it("a conflict (someone else saved) is detected before the PUT: ConflictError, no PUT, baseline kept", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", w.state.remote);
    const before = w.svc.baseline("F1");
    w.state.remote = theirs;
    await expect(w.svc.save("F1", mine, {}, none)).rejects.toBeInstanceOf(ConflictError);
    expect(puts(w)).toEqual([]);
    expect(w.svc.baseline("F1")).toBe(before);
  });
  it("force overwrites", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", w.state.remote);
    w.state.remote = theirs;
    await w.svc.save("F1", mine, {}, none, true);
    expect(puts(w)).toHaveLength(1);
    expect(w.state.remote).toEqual(mine);
    expect(w.svc.baseline("F1")).toBe(flowHash(mine));
  });
  it("remote equal to local passes without a conflict and the baseline follows", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", [{ id: "a", type: "t", z: 0 }]);
    w.state.remote = mine; // someone made the identical change
    await w.svc.save("F1", mine, {}, none);
    expect(w.svc.baseline("F1")).toBe(flowHash(mine));
  });
  it("no baseline yet (older install): the current remote becomes the baseline at the first save, which proceeds", async () => {
    const w = world(); await ready(w);
    const info: string[] = [];
    const svc = new FlowService(w.session, new Vault(new LocalStore(dir, "sec")), new SerialQueue(), w.plain, (m) => info.push(m));
    w.state.remote = theirs;
    await svc.save("F1", mine, {}, none);
    expect(puts(w)).toHaveLength(1);
    expect(info.join()).toMatch(/no baseline/);
    expect(svc.takeNotices()).toEqual(["baseline-adopted"]);
    expect(svc.takeNotices()).toEqual([]); // one-time
  });
  it("the baseline survives a service restart", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", w.state.remote);
    const again = w.mk(); // new instance, same plain store
    expect(again.baseline("F1")).toBe(w.svc.baseline("F1"));
    w.state.remote = theirs;
    await expect(again.save("F1", mine, {}, none)).rejects.toBeInstanceOf(ConflictError);
  });
  it("deploy-current: a conflict fails with ConflictError before any PUT, force saves", async () => {
    const w = world(); await ready(w);
    w.svc.setBaseline("F1", w.state.remote);
    w.state.remote = theirs;
    await expect(w.svc.ensureCurrentVersion("F1", mine, {}, none)).rejects.toBeInstanceOf(ConflictError);
    expect(puts(w)).toEqual([]);
    expect(await w.svc.ensureCurrentVersion("F1", mine, {}, none, new Date(), true)).toEqual({ versionId: "VNEW", created: true });
    expect(puts(w)).toHaveLength(1);
  });
});
