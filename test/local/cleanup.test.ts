import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeFetch, Call } from "../helpers/fakeFetch";
import { LocalStore } from "../../src/store/files";
import { Session } from "../../src/local/session";
import { PendingCleanup } from "../../src/local/cleanup";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-c-")); });

function world(o: { env?: Record<string, string>; failDelete?: number; failEnv?: boolean; agentGone?: boolean } = {}) {
  let env: Record<string, string> = { ...(o.env ?? {}) };
  const envPuts: Record<string, string>[] = [];
  const f = fakeFetch((c: Call) => {
    const u = c.url;
    if (u.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
    if (c.method === "DELETE" && u.endsWith("/projects/P1/assets/AS1")) return o.failDelete ? { status: o.failDelete, body: {} } : { status: 200 };
    if (c.method === "GET" && u.endsWith("/execution-environment/agent/A1")) {
      if (o.agentGone) return { status: 404, body: {} };
      return { status: 200, body: { device: { id: "A1", deviceInfo: Object.keys(env).length ? { envVariables: { ...env } } : {} } } };
    }
    if (c.method === "PUT" && u.endsWith("/agent/A1/env-variables")) {
      if (o.failEnv) return { status: 500, body: {} };
      env = { ...(c.body as any).envVariables };
      envPuts.push(env);
      return { status: 200, body: {} };
    }
    return { status: 404, body: {} };
  });
  const session = new Session(new LocalStore(dir, "sec"), f.fetchImpl);
  const pending = new PendingCleanup(new LocalStore(dir, false));
  return { f, session, pending, envPuts, getEnv: () => env };
}
const login = async (w: ReturnType<typeof world>) => { await w.session.login("a@b.c", "pw"); };

describe("PendingCleanup", () => {
  it("stores plain JSON with ids and variable names only", () => {
    const w = world();
    const id = w.pending.add({ kind: "asset", projectId: "P1", name: "enebular-plugin-installer.sh" });
    w.pending.setAssetId(id, "AS1");
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    const raw = JSON.parse(readFileSync(join(dir, ".enebular", "pending-cleanup.json"), "utf8"));
    expect(raw.items).toEqual([
      expect.objectContaining({ kind: "asset", projectId: "P1", assetId: "AS1" }),
      expect.objectContaining({ kind: "env", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] }),
    ]);
    w.pending.remove(id);
    expect(w.pending.list()).toHaveLength(1);
  });

  it("sweep deletes the asset and removes the env variables, keeping NRPE_PLUGIN=1 and other variables", async () => {
    const w = world({ env: { FOO: "bar", NRPE_PLUGIN: "1", NRPE_PLUGIN_CRED: "sealed", NRPE_PLUGIN_RESTART: "123" } });
    await login(w);
    const a = w.pending.add({ kind: "asset", projectId: "P1", name: "enebular-plugin-installer.sh" });
    w.pending.setAssetId(a, "AS1");
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_RESTART"] });
    const r = await w.pending.sweep(w.session);
    expect(r.failed).toEqual([]);
    expect(r.done).toEqual([
      "deleted installer asset AS1 in project P1",
      "removed NRPE_PLUGIN_CRED from agent A1",
      "removed NRPE_PLUGIN_RESTART from agent A1",
    ]);
    expect(w.f.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(w.getEnv()).toEqual({ FOO: "bar", NRPE_PLUGIN: "1" });
    expect(w.envPuts.every((e) => Object.keys(e).length > 0 && e.NRPE_PLUGIN === "1")).toBe(true);
    expect(w.pending.list()).toEqual([]);
  });

  it("never sends an empty env set and skips the PUT when the variable is already gone", async () => {
    const only = world({ env: { NRPE_PLUGIN_CRED: "sealed" } });
    await login(only);
    only.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    await only.pending.sweep(only.session);
    expect(only.envPuts).toEqual([{ NRPE_PLUGIN: "1" }]);

    const clean = world({ env: { FOO: "bar" } });
    await login(clean);
    clean.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    const r = await clean.pending.sweep(clean.session);
    expect(clean.envPuts).toEqual([]);
    expect(r.done).toEqual(["agent A1 had no NRPE_PLUGIN_CRED left"]);
    expect(clean.pending.list()).toEqual([]);
  });

  it("a failed sweep keeps the record for the next sweep", async () => {
    const w = world({ env: { NRPE_PLUGIN: "1", NRPE_PLUGIN_CRED: "sealed" }, failDelete: 500, failEnv: true });
    await login(w);
    const a = w.pending.add({ kind: "asset", projectId: "P1", name: "x" });
    w.pending.setAssetId(a, "AS1");
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    const r = await w.pending.sweep(w.session);
    expect(r.done).toEqual([]);
    expect(r.failed).toEqual([
      "installer asset AS1 in project P1: enebular DELETE /projects/P1/assets/AS1 failed with 500",
      "NRPE_PLUGIN_CRED on agent A1: enebular PUT /projects/P1/execution-environment/agent/A1/env-variables failed with 500",
    ]);
    expect(w.pending.list()).toHaveLength(2);
  });

  it("treats a 404 (asset or agent gone) as done; an asset without a known id is reported and dropped", async () => {
    const w = world({ failDelete: 404, agentGone: true });
    await login(w);
    const a = w.pending.add({ kind: "asset", projectId: "P1", name: "x" });
    w.pending.setAssetId(a, "AS1");
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    w.pending.add({ kind: "asset", projectId: "P1", name: "enebular-plugin-installer.sh" });
    const r = await w.pending.sweep(w.session);
    expect(r.failed).toEqual([]);
    expect(r.done[0]).toMatch(/already gone/);
    expect(r.done[1]).toMatch(/no longer exists/);
    expect(r.done[2]).toMatch(/check project P1 for a file asset named enebular-plugin-installer.sh/);
    expect(w.pending.list()).toEqual([]);
  });

  it("without a login the sweep fails and keeps everything", async () => {
    const w = world();
    w.pending.add({ kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"] });
    const r = await w.pending.sweep(w.session);
    expect(r.failed[0]).toMatch(/not logged in/);
    expect(w.pending.list()).toHaveLength(1);
  });
});
