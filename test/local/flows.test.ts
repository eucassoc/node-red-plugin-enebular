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
    if (c.method === "GET" && c.url.endsWith("/projects")) return { status: 200, body: [] };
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
