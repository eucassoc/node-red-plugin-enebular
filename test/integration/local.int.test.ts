import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startNodeRed } from "../helpers/nodered";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { fingerprint, generateKeyPair } from "../../src/crypto/sealed";

const AGENT_KEY = generateKeyPair().publicKey;

const ROOT = resolve(__dirname, "../..");
const SECRET = "int-secret";
const FLOW = [
  { id: "t1", type: "tab", label: "T" },
  { id: "b1", type: "mqtt-broker", name: "br", broker: "localhost", port: "1883" },
  { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "b1", x: 1, y: 1, wires: [[]] },
];

type Fake = { url: string; puts: any[]; reqs: string[]; envPuts: any[]; agentEnv: Record<string, string>; setRemote: (f: any[]) => void; close: () => Promise<void> };
async function fakeEnebular(): Promise<Fake> {
  let remote: any[] = FLOW;
  let versionsList: any[] = [];
  const puts: any[] = [];
  const reqs: string[] = [];
  const envPuts: any[] = [];
  const state = { agentEnv: { FOO: "bar", NRPE_PLUGIN: "1", NRPE_PLUGIN_CRED: "sealed-leftover" } as Record<string, string> };
  const srv: Server = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      const send = (s: number, o: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      const u = req.url ?? "";
      reqs.push(`${req.method} ${u}`);
      if (u.endsWith("/auth/login")) return send(200, { token: "TOK" });
      if (req.method === "GET" && u === "/projects/P1/flows/F1") {
        return send(200, { assetItem: { sourceCode: { flow: remote, packages: {}, credentialIds: [] } } });
      }
      if (req.method === "GET" && u === "/projects") return send(200, [{ id: "P1", title: "Proj One" }, { id: "P2", title: "Proj Two" }]);
      if (req.method === "GET" && u === "/projects/P1/flows") return send(200, [{ id: "F1", title: "Demo" }]);
      if (req.method === "DELETE" && u === "/projects/P1/flows/F1") return send(200, {});
      if (req.method === "POST" && u === "/projects/P1/flows") { puts.push({ createFlow: JSON.parse(b) }); return send(200, { id: "F2", title: JSON.parse(b).title }); }
      if (req.method === "GET" && u === "/projects/P1/execution-environment/agent") return send(200, [{ id: "A1", title: "one" }, { id: "A2", title: "two" }]);
      if (req.method === "GET" && u.startsWith("/projects/P1/execution-environment/agent/A1/logs/filter?startTime=")) return send(200, { events: [{ message: `[enebular-plugin] pubkey ${AGENT_KEY}`, timestamp: Date.now() }] });
      if (req.method === "GET" && u.startsWith("/projects/P1/execution-environment/agent/A2/logs/filter?")) return send(500, {});
      if (req.method === "PUT" && u === "/projects/P1/flows/F1/source") { puts.push(JSON.parse(b)); return send(200, {}); }
      if (req.method === "GET" && u.startsWith("/projects/P1/flows/F1/versions")) return send(200, { items: versionsList, pageCount: 1 });
      if (req.method === "POST" && u === "/projects/P1/flows/F1/versions") { puts.push({ version: JSON.parse(b) }); versionsList = [{ id: "VN", createdAt: new Date().toISOString(), sourceCode: { flow: remote, packages: {} } }]; return send(200, { id: "VN" }); }
      if (req.method === "POST" && u === "/projects/P1/execution-environment/agent/deploys/flow") { puts.push({ deploy: JSON.parse(b) }); return send(200, {}); }
      if (req.method === "GET" && u === "/projects/P1/execution-environment/agent/A1/deploys") return send(200, { deploys: [{ id: "d1", assetVersionId: "VN", status: "deployed", createdAt: new Date().toISOString() }] });
      if (req.method === "DELETE" && u === "/projects/P1/assets/AS1") return send(200, {});
      if (req.method === "GET" && u === "/projects/P1/execution-environment/agent/A1") return send(200, { device: { id: "A1", deviceInfo: { envVariables: { ...state.agentEnv } } } });
      if (req.method === "PUT" && u === "/projects/P1/execution-environment/agent/A1/env-variables") {
        state.agentEnv = JSON.parse(b).envVariables;
        envPuts.push(state.agentEnv);
        return send(200, {});
      }
      send(404, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, setRemote: (f: any[]) => { remote = f; }, puts, reqs, envPuts, get agentEnv() { return state.agentEnv; }, close: () => new Promise((r) => { srv.close(() => r()); srv.closeAllConnections?.(); }) };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
beforeAll(() => { execSync("npm run build", { cwd: ROOT, stdio: "pipe" }); }, 120_000);

async function boot(o: { adminAuth?: boolean; role?: string; settings?: Record<string, unknown> } = {}) {
  const fake = await fakeEnebular();
  cleanups.push(() => fake.close());
  const userDir = mkdtempSync(join(tmpdir(), "enb-int-"));
  cleanups.push(() => rmSync(userDir, { recursive: true, force: true }));
  mkdirSync(join(userDir, "node_modules", "@eucassoc"), { recursive: true });
  symlinkSync(ROOT, join(userDir, "node_modules", "@eucassoc", "node-red-plugin-enebular"), "dir");
  const auth = o.adminAuth
    ? `adminAuth: { type: "credentials", users: [{ username: "admin", password: require(${JSON.stringify(join(ROOT, "node_modules/bcryptjs"))}).hashSync("pw", 8), permissions: "*" }] },`
    : "";
  const extra = `${auth}
    enebular: { ${o.role ? `role: ${JSON.stringify(o.role)},` : ""} fetch: (u, i) => fetch(String(u).replace("https://enebular.com/api/v1", ${JSON.stringify(fake.url)}), i) }`;
  const nr = await startNodeRed({ userDir, settings: { credentialSecret: SECRET, ...(o.settings ?? {}) }, extraSettingsJs: extra });
  cleanups.push(() => nr.stop());
  const base = `http://127.0.0.1:${nr.port}`;
  let token: string | undefined;
  if (o.adminAuth) {
    const r = await fetch(`${base}/auth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: "node-red-admin", grant_type: "password", scope: "*", username: "admin", password: "pw" }),
    });
    token = ((await r.json()) as any).access_token;
  }
  const call = async (method: string, path: string, body?: unknown, auth = true) => {
    const r = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", "Node-RED-API-Version": "v1", ...(auth && token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json: any; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, json, text };
  };
  /** A POST without Content-Type (what a cross-site form or a simple request could send). */
  const rawPost = async (path: string) => (await fetch(base + path, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} })).status;
  return { fake, userDir, call, base, rawPost, log: nr.log };
}

async function loggedInAndOpened(h: Awaited<ReturnType<typeof boot>>) {
  new Vault(new LocalStore(h.userDir, SECRET)).setShared("F1", { b1: { user: "u", password: "s3cret-pw" } });
  expect((await h.call("POST", "/enebular/login", { email: "a@b.c", password: "hunter2" })).status).toBe(200);
  expect((await h.call("POST", "/enebular/project", { projectId: "P1" })).status).toBe(200);
  return h.call("POST", "/enebular/open", { flowId: "F1" });
}

describe("local role", () => {
  it("status hides secrets", async () => {
    const h = await boot();
    await h.call("POST", "/enebular/login", { email: "a@b.c", password: "hunter2" });
    await h.call("POST", "/enebular/project", { projectId: "P1" });
    const s = await h.call("GET", "/enebular/status");
    expect(s.status).toBe(200);
    expect(s.json).toMatchObject({ loggedIn: true, email: "a@b.c", projectId: "P1", openFlow: null, plaintext: false });
    expect(s.text).not.toContain("hunter2");
    expect(s.text).not.toContain("TOK");
  }, 90_000);

  it("open adds the flow and sets credentials", async () => {
    const h = await boot();
    const o = await loggedInAndOpened(h);
    expect(o.status).toBe(200);
    expect(o.json).toEqual({ warnings: [], tab: "t1" });
    const flows = (await h.call("GET", "/flows")).json as any[];
    expect(flows.map((n) => n.id).sort()).toEqual(["b1", "m1", "t1"]);
    const c = await h.call("GET", "/credentials/mqtt-broker/b1");
    expect(c.json).toMatchObject({ user: "u", has_password: true });
    expect(c.text).not.toContain("s3cret-pw");
    const st = (await h.call("GET", "/enebular/status")).json;
    expect(st.openFlow).toEqual({ id: "F1", title: "Demo", tabs: ["t1"], projectId: "P1", projectTitle: "Proj One", here: true });
  }, 90_000);

  it("open writes a backup", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const dir = join(h.userDir, ".enebular", "backups");
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d/);
    expect(files[0]).not.toContain(":");
  }, 90_000);

  it("open writes a plain 0600 backup; restore-backup puts the previous flows back and unbinds the flow", async () => {
    const h = await boot({ adminAuth: true });
    const orig = [{ id: "o1", type: "tab", label: "Orig" }, { id: "o2", type: "inject", z: "o1", x: 1, y: 1, wires: [[]] }];
    expect((await h.call("POST", "/flows", orig)).status).toBeLessThan(300);
    expect((await h.call("GET", "/enebular/status")).json.hasBackup).toBe(false);
    expect((await loggedInAndOpened(h)).status).toBe(200);
    const dir = join(h.userDir, ".enebular", "backups");
    const [file] = readdirSync(dir);
    const backup = JSON.parse(readFileSync(join(dir, file), "utf8"));
    expect(Array.isArray(backup)).toBe(true); // plain JSON, not {"$": ...}
    expect(backup.map((n: any) => n.id).sort()).toEqual(["o1", "o2"]);
    expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    expect((await h.call("GET", "/enebular/status")).json).toMatchObject({ hasBackup: true, openFlow: { id: "F1" } });

    expect(await h.rawPost("/enebular/restore-backup")).toBe(415);
    expect(((await h.call("GET", "/flows")).json as any[]).map((n) => n.id).sort()).toEqual(["b1", "m1", "o1", "o2", "t1"]);
    const r = await h.call("POST", "/enebular/restore-backup", {});
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, backup: file });
    expect(((await h.call("GET", "/flows")).json as any[]).map((n) => n.id).sort()).toEqual(["o1", "o2"]);
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toBeNull();
    // the admin API call carried the caller's token: without it the plugin endpoint itself is refused
    expect((await h.call("POST", "/enebular/restore-backup", {}, false)).status).toBe(401);
  }, 90_000);

  it("open keeps the user's flows and their credentials; save, reopen and the field list only touch the enebular tab", async () => {
    const h = await boot();
    const mine = [
      { id: "u1", type: "tab", label: "Mine" },
      { id: "ub", type: "mqtt-broker", name: "home", broker: "localhost", port: "1883", credentials: { user: "me", password: "my-pw" } },
      { id: "un", type: "mqtt in", z: "u1", topic: "y", broker: "ub", x: 1, y: 1, wires: [[]] },
    ];
    expect((await h.call("POST", "/flows", mine)).status).toBeLessThan(300);
    expect((await loggedInAndOpened(h)).status).toBe(200);
    const after = (await h.call("GET", "/flows")).json as any[];
    expect(after.map((n) => n.id)).toEqual(["u1", "ub", "un", "t1", "b1", "m1"]);
    expect((await h.call("GET", "/credentials/mqtt-broker/ub")).json).toMatchObject({ user: "me", has_password: true });

    // save: only the enebular flow's nodes go to enebular
    expect((await h.call("POST", "/enebular/save", { flowId: "F1", flows: after, packages: {} })).status).toBe(200);
    expect(h.fake.puts.at(-1).flow.map((n: any) => n.id).sort()).toEqual(["b1", "m1", "t1"]);
    expect(JSON.stringify(h.fake.puts)).not.toContain("my-pw");

    // device values list only the enebular flow's credential nodes
    const nodes = [{ id: "ub", type: "mqtt-broker", defs: { password: { type: "password" } } }, { id: "b1", type: "mqtt-broker", defs: { password: { type: "password" } } }];
    const fl = await h.call("POST", "/enebular/agents/A1/overrides/fields", { nodes, flows: after });
    expect(fl.json.fields.map((f: any) => f.nodeId)).toEqual(["b1"]);

    // reopen after a change on enebular: its tab is refreshed, the user's tab stays
    h.fake.setRemote([FLOW[0], FLOW[1], { ...FLOW[2], topic: "changed" }]);
    expect((await h.call("POST", "/enebular/open", { flowId: "F1" })).status).toBe(200);
    const re = (await h.call("GET", "/flows")).json as any[];
    expect(re.map((n) => n.id).sort()).toEqual(["b1", "m1", "t1", "u1", "ub", "un"]);
    expect(re.find((n) => n.id === "m1").topic).toBe("changed");
    expect((await h.call("GET", "/credentials/mqtt-broker/ub")).json).toMatchObject({ user: "me", has_password: true });

    // deleting every tab of the enebular flow unbinds it instead of saving an empty flow
    const puts = h.fake.puts.length;
    const s = await h.call("POST", "/enebular/save", { flowId: "F1", flows: mine.map(({ credentials: _c, ...n }) => n), packages: {} });
    expect(s.json).toEqual({ ok: true, unlinked: true });
    expect(h.fake.puts.length).toBe(puts);
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toBeNull();
  }, 90_000);

  it("new creates an empty flow on enebular and opens it in a new tab, closing the open enebular flow's tabs only", async () => {
    const h = await boot();
    const mine = [{ id: "u1", type: "tab", label: "Mine" }, { id: "un", type: "inject", z: "u1", x: 1, y: 1, wires: [[]] }];
    expect((await h.call("POST", "/flows", mine)).status).toBeLessThan(300);
    expect((await loggedInAndOpened(h)).status).toBe(200);
    expect((await h.call("POST", "/enebular/flows", { title: "  " })).status).toBe(400);
    const r = await h.call("POST", "/enebular/flows", { title: "Fresh" });
    expect(r.status).toBe(200);
    expect(r.json.flowId).toBe("F2");
    expect(h.fake.puts.find((p) => p.createFlow).createFlow).toEqual({ title: "Fresh", description: "", projectId: "P1" });
    const after = (await h.call("GET", "/flows")).json as any[];
    // F1's tab and nodes are gone; the user's flows stay; a new empty tab named after the flow is added
    expect(after.map((n) => n.id)).toEqual(["u1", "un", r.json.tab]);
    expect(after[2]).toMatchObject({ type: "tab", label: "Fresh" });
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toEqual({ id: "F2", title: "Fresh", tabs: [r.json.tab], projectId: "P1", projectTitle: "Proj One", here: true });
    expect(readdirSync(join(h.userDir, ".enebular", "backups")).length).toBe(2);
  }, 90_000);

  it("delete removes the flow on enebular; the open flow's tabs stay in the editor unbound, and what was kept for it is dropped", async () => {
    const h = await boot();
    expect((await loggedInAndOpened(h)).status).toBe(200);
    expect(await h.rawPost("/enebular/flows/F1/delete")).toBe(415);
    expect((await h.call("POST", "/enebular/flows/..%2Fx/delete", {})).status).toBe(400);
    const r = await h.call("POST", "/enebular/flows/F1/delete", {});
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, wasOpen: true });
    expect(h.fake.reqs).toContain("DELETE /projects/P1/flows/F1");
    expect(((await h.call("GET", "/flows")).json as any[]).map((n) => n.id).sort()).toEqual(["b1", "m1", "t1"]);
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toBeNull();
    expect(new Vault(new LocalStore(h.userDir, SECRET)).getShared("F1")).toEqual({});
    expect(existsSync(join(h.userDir, ".enebular", "credentials", "F1.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(h.userDir, ".enebular", "flow-tabs.json"), "utf8"))).toEqual({});
  }, 90_000);

  it("the open flow stays open, as project/flow, when another project is selected; save goes to its own project, deploy is refused", async () => {
    const h = await boot();
    expect((await loggedInAndOpened(h)).status).toBe(200);
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toMatchObject({ id: "F1", projectId: "P1", projectTitle: "Proj One", here: true });
    expect((await h.call("POST", "/enebular/project", { projectId: "P2" })).status).toBe(200);
    const st = (await h.call("GET", "/enebular/status")).json;
    expect(st.projectId).toBe("P2");
    expect(st.openFlow).toEqual({ id: "F1", title: "Demo", tabs: ["t1"], projectId: "P1", projectTitle: "Proj One", here: false });
    const flows = (await h.call("GET", "/flows")).json as any[];
    expect((await h.call("POST", "/enebular/save", { flowId: "F1", flows, packages: {} })).status).toBe(200);
    expect(h.fake.reqs).toContain("PUT /projects/P1/flows/F1/source");
    const d = await h.call("POST", "/enebular/deploy-current", { agentIds: ["A1"] });
    expect(d.status).toBe(400);
    expect(d.json).toEqual({ error: "the open flow is in another project" });
    expect((await h.call("POST", "/enebular/project", { projectId: "P1" })).status).toBe(200);
    expect((await h.call("GET", "/enebular/status")).json.openFlow.here).toBe(true);
  }, 90_000);

  it("tabs: a local tab is added to the open flow (and saved with it) and taken out again; the last tab stays", async () => {
    const h = await boot();
    const mine = [{ id: "u1", type: "tab", label: "Mine" }, { id: "un", type: "inject", z: "u1", x: 1, y: 1, wires: [[]] }];
    expect((await h.call("POST", "/flows", mine)).status).toBeLessThan(300);
    expect((await loggedInAndOpened(h)).status).toBe(200);
    const all = (await h.call("GET", "/flows")).json as any[];
    expect((await h.call("POST", "/enebular/tabs", { flowId: "OTHER", tabId: "u1", add: true, flows: all })).status).toBe(409);
    expect((await h.call("POST", "/enebular/tabs", { flowId: "F1", tabId: "un", add: true, flows: all })).json).toEqual({ error: "no such tab in this editor" });
    const a = await h.call("POST", "/enebular/tabs", { flowId: "F1", tabId: "u1", add: true, flows: all });
    expect(a.json).toEqual({ ok: true, tabs: ["t1", "u1"] });
    expect((await h.call("GET", "/enebular/status")).json.openFlow.tabs).toEqual(["t1", "u1"]);
    expect((await h.call("POST", "/enebular/save", { flowId: "F1", flows: all, packages: {} })).status).toBe(200);
    expect(h.fake.puts.at(-1).flow.map((n: any) => n.id).sort()).toEqual(["b1", "m1", "t1", "u1", "un"]);
    const r = await h.call("POST", "/enebular/tabs", { flowId: "F1", tabId: "u1", add: false, flows: all });
    expect(r.json).toEqual({ ok: true, tabs: ["t1"] });
    const last = await h.call("POST", "/enebular/tabs", { flowId: "F1", tabId: "t1", add: false, flows: all });
    expect(last.status).toBe(400);
    expect(last.json).toEqual({ error: "cannot remove the last tab" });
  }, 90_000);

  it("open is refused (409 'ids in use', nothing written) when another node in the editor has an id of the enebular flow", async () => {
    const h = await boot();
    const clash = [{ id: "u1", type: "tab", label: "Mine" }, { id: "m1", type: "inject", z: "u1", x: 1, y: 1, wires: [[]] }];
    expect((await h.call("POST", "/flows", clash)).status).toBeLessThan(300);
    const o = await loggedInAndOpened(h);
    expect(o.status).toBe(409);
    expect(o.json).toEqual({ error: "ids in use", count: 1 });
    expect(((await h.call("GET", "/flows")).json as any[]).map((n) => n.id)).toEqual(["u1", "m1"]);
    expect(existsSync(join(h.userDir, ".enebular", "backups"))).toBe(false);
    expect((await h.call("GET", "/enebular/status")).json.openFlow).toBeNull();
  }, 90_000);

  it("body-less mutating POSTs require Content-Type application/json (415)", async () => {
    const h = await boot();
    await h.call("POST", "/enebular/login", { email: "a@b.c", password: "hunter2" });
    await h.call("POST", "/enebular/project", { projectId: "P1" });
    const n = h.fake.reqs.length;
    for (const p of ["/enebular/logout", "/enebular/agents/A1/install", "/enebular/agents/A1/forget-key", "/enebular/restore-backup"]) {
      expect(await h.rawPost(p), p).toBe(415);
    }
    expect(h.fake.reqs.length).toBe(n);
    expect((await h.call("GET", "/enebular/status")).json.loggedIn).toBe(true); // logout did not happen
    expect((await h.call("POST", "/enebular/logout", {})).status).toBe(200);
    expect((await h.call("GET", "/enebular/status")).json.loggedIn).toBe(false);
  }, 90_000);

  it("GET /agents reports a changed key with both fingerprints; forget-key lets the next refresh re-pin", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const pinned = generateKeyPair().publicKey;
    new LocalStore(h.userDir, SECRET).writeJson("agents.json", { A1: { publicKey: pinned, fingerprint: fingerprint(pinned), firstSeen: "2026-01-01T00:00:00Z" } });
    const r = await h.call("GET", "/enebular/agents");
    const a1 = r.json.find((a: any) => a.id === "A1");
    expect(a1).toMatchObject({ hasPlugin: true, keyChanged: true, fingerprint: fingerprint(pinned), newFingerprint: fingerprint(AGENT_KEY) });
    expect(r.json.find((a: any) => a.id === "A2").keyChanged).toBe(false);
    expect((await h.call("POST", "/enebular/agents/..%2Fx/forget-key", {})).status).toBe(400);
    const f = await h.call("POST", "/enebular/agents/A1/forget-key", {});
    expect(f.status).toBe(200);
    expect(f.json).toEqual({ ok: true, removed: true });
    const again = (await h.call("GET", "/enebular/agents")).json.find((a: any) => a.id === "A1");
    expect(again).toMatchObject({ hasPlugin: true, keyChanged: false, fingerprint: fingerprint(AGENT_KEY) });
    expect(again.newFingerprint).toBeUndefined();
  }, 90_000);

  it("sweeps leftovers recorded in pending-cleanup.json on the first enebular request, through the queue, and logs it", async () => {
    const h = await boot();
    mkdirSync(join(h.userDir, ".enebular"), { recursive: true, mode: 0o700 });
    const file = join(h.userDir, ".enebular", "pending-cleanup.json");
    writeFileSync(file, JSON.stringify({ items: [
      { id: "r1", kind: "asset", projectId: "P1", name: "enebular-plugin-installer.sh", assetId: "AS1", at: "2026-01-01T00:00:00Z" },
      { id: "r2", kind: "env", projectId: "P1", agentId: "A1", vars: ["NRPE_PLUGIN_CRED"], at: "2026-01-01T00:00:00Z" },
    ] }));
    await h.call("GET", "/enebular/status"); // not an enebular request: no sweep (and not logged in yet)
    expect(h.fake.reqs.some((r) => r.startsWith("DELETE"))).toBe(false);
    expect((await h.call("POST", "/enebular/login", { email: "a@b.c", password: "hunter2" })).status).toBe(200);
    for (let i = 0; i < 100 && JSON.parse(readFileSync(file, "utf8")).items.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(readFileSync(file, "utf8")).items).toEqual([]);
    expect(h.fake.reqs).toContain("DELETE /projects/P1/assets/AS1");
    expect(h.fake.agentEnv).toEqual({ FOO: "bar", NRPE_PLUGIN: "1" });
    for (let i = 0; i < 40 && !h.log().includes("cleanup: removed"); i++) await new Promise((r) => setTimeout(r, 50));
    expect(h.log()).toContain("[enebular] cleanup: deleted installer asset AS1 in project P1");
    expect(h.log()).toContain("[enebular] cleanup: removed NRPE_PLUGIN_CRED from agent A1");
  }, 90_000);

  it("open works with adminAuth", async () => {
    const h = await boot({ adminAuth: true });
    const o = await loggedInAndOpened(h);
    expect(o.status).toBe(200);
    expect(((await h.call("GET", "/flows")).json as any[]).length).toBe(3);
    expect((await h.call("GET", "/credentials/mqtt-broker/b1")).json.has_password).toBe(true);
  }, 90_000);

  it("deploy-current reads the deployed flows through the admin API, makes a version of them and deploys it", async () => {
    const h = await boot();
    await loggedInAndOpened(h); // the runtime now holds the enebular flow, so the source is already up to date
    expect((await h.call("POST", "/enebular/deploy-current", { agentIds: [] })).status).toBe(400);
    expect(await h.rawPost("/enebular/deploy-current")).toBe(415);
    const r = await h.call("POST", "/enebular/deploy-current", { agentIds: ["A1"] });
    expect(r.status).toBe(200);
    let job: any;
    for (let i = 0; i < 80; i++) {
      job = (await h.call("GET", `/enebular/jobs/${r.json.jobId}`)).json;
      if (job.perAgent?.A1?.deploy === "done" || job.state === "failed") break;
      await new Promise((x) => setTimeout(x, 250));
    }
    expect(job).toMatchObject({ versionId: "VN", versionCreated: true });
    expect(job.perAgent.A1.deploy).toBe("done");
    expect(h.fake.puts.some((p) => p.version && /^Node-RED \d{4}-\d\d-\d\d \d\d:\d\d$/.test(p.version.title) && p.version.description === "deployed from Node-RED (@eucassoc/node-red-plugin-enebular)")).toBe(true);
    expect(h.fake.puts.find((p) => p.deploy).deploy).toEqual({ assetId: "F1", assetVersionId: "VN", targetIds: ["A1"] });
    expect(h.fake.puts.some((p) => p.flow)).toBe(false); // no re-save: enebular already equals the deployed flows
  }, 90_000);

  it("save returns 409 {error:'conflict'} without a PUT when enebular changed since open; force:true overwrites", async () => {
    const h = await boot();
    await loggedInAndOpened(h); // baseline = the flow as opened
    h.fake.setRemote([...FLOW, { id: "other", type: "tab", label: "someone else" }]);
    const r = await h.call("POST", "/enebular/save", { flows: FLOW, packages: {} });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: "conflict" });
    expect(h.fake.puts.filter((p) => p.flow)).toEqual([]);
    const f = await h.call("POST", "/enebular/save", { flows: FLOW, packages: {}, force: true });
    expect(f.status).toBe(200);
    expect(h.fake.puts.filter((p) => p.flow)).toHaveLength(1);
    expect(existsSync(join(h.userDir, ".enebular", "baselines.json"))).toBe(true);
  }, 90_000);

  it("save with a flowId that is not the open flow is refused with 409 'flow changed' and writes nothing", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const r = await h.call("POST", "/enebular/save", { flowId: "OTHER", flows: FLOW, packages: {} });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ error: "flow changed" });
    expect(h.fake.puts.filter((p) => p.flow)).toEqual([]);
    expect((await h.call("POST", "/enebular/save", { flowId: "F1", flows: FLOW, packages: {} })).status).toBe(200);
  }, 90_000);

  it("save strips credentials", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const flows = ((await h.call("GET", "/flows")).json as any[]).map((n) => (n.id === "b1" ? { ...n, credentials: { user: "u", password: "s3cret-pw" } } : n));
    expect(JSON.stringify(flows)).toContain("s3cret-pw");
    const r = await h.call("POST", "/enebular/save", { flows, packages: { "node-red-x": "1.0.0" } });
    expect(r.status).toBe(200);
    expect(h.fake.puts).toHaveLength(1);
    expect(JSON.stringify(h.fake.puts[0])).not.toContain("s3cret-pw");
    expect(h.fake.puts[0].flow.every((n: any) => !("credentials" in n))).toBe(true);
    expect(h.fake.puts[0].packages).toEqual({ "node-red-x": "1.0.0" });
    const vault = new Vault(new LocalStore(h.userDir, SECRET));
    expect(vault.getShared("F1").b1).toMatchObject({ password: "s3cret-pw" });
  }, 90_000);

  it("endpoints require permission", async () => {
    const h = await boot({ adminAuth: true });
    for (const [m, p] of [["GET", "/enebular/status"], ["POST", "/enebular/login"], ["POST", "/enebular/open"], ["GET", "/enebular/agents"], ["POST", "/enebular/deploy"]]) {
      expect((await h.call(m, p, m === "POST" ? {} : undefined, false)).status, `${m} ${p}`).toBe(401);
    }
    expect((await h.call("GET", "/enebular/status")).status).toBe(200);
  }, 90_000);

  it("override PUT merges per field; null/empty clears", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const vault = new Vault(new LocalStore(h.userDir, SECRET));
    vault.setOverride("F1", "A1", { b1: { user: "u0", password: "pw0" } });
    expect((await h.call("PUT", "/enebular/agents/A1/overrides", { values: { b1: { user: "x" } } })).status).toBe(200);
    expect(vault.getOverride("F1", "A1")).toEqual({ b1: { user: "x", password: "pw0" } });
    expect((await h.call("PUT", "/enebular/agents/A1/overrides", { values: { b1: { password: null } } })).status).toBe(200);
    expect(vault.getOverride("F1", "A1")).toEqual({ b1: { user: "x" } });
    await h.call("PUT", "/enebular/agents/A1/overrides", { values: { b1: { user: "" } } });
    expect(vault.getOverride("F1", "A1")).toEqual({});
    const bad = await h.call("PUT", "/enebular/agents/A1/overrides", { values: { b1: { user: 5 } } });
    expect(bad.status).toBe(400);
    const f = await h.call("POST", "/enebular/agents/A1/overrides/fields", { nodes: [{ id: "b1", type: "mqtt-broker", name: "br", defs: { user: { type: "text" }, password: { type: "password" } } }] });
    expect(f.status).toBe(200);
    expect(f.text).not.toContain("x\"");
  }, 90_000);

  it("GET /agents learns keys from logs (hasPlugin) and tolerates a failing agent", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const r = await h.call("GET", "/enebular/agents");
    expect(r.status).toBe(200);
    const a1 = r.json.find((a: any) => a.id === "A1");
    const a2 = r.json.find((a: any) => a.id === "A2");
    expect(a1.hasPlugin).toBe(true);
    expect(a1.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(a2.hasPlugin).toBe(false);
  }, 90_000);

  it("invalid ids are rejected with 400 and no enebular call", async () => {
    const h = await boot();
    await loggedInAndOpened(h);
    const n = h.fake.reqs.length;
    expect((await h.call("GET", "/enebular/versions/..%2Fx")).status).toBe(400);
    expect((await h.call("POST", "/enebular/open", { flowId: "../x" })).status).toBe(400);
    expect((await h.call("POST", "/enebular/project", { projectId: "a/b" })).status).toBe(400);
    expect((await h.call("POST", "/enebular/deploy", { versionId: "v1", agentIds: ["ok", "../x"] })).status).toBe(400);
    expect((await h.call("POST", "/enebular/deploy", { versionId: "v1", agentIds: [1] })).status).toBe(400);
    expect((await h.call("POST", "/enebular/agents/..%2Fx/install")).status).toBe(400);
    expect((await h.call("PUT", "/enebular/agents/..%2Fx/overrides", { values: {} })).status).toBe(400);
    expect(h.fake.reqs.length).toBe(n);
  }, 90_000);

  it("open writes no backup when the enebular fetch fails", async () => {
    const h = await boot();
    await h.call("POST", "/enebular/login", { email: "a@b.c", password: "hunter2" });
    await h.call("POST", "/enebular/project", { projectId: "P1" });
    const r = await h.call("POST", "/enebular/open", { flowId: "NOPE" });
    expect(r.status).toBe(502);
    expect(r.json.error).toBe("enebular GET /projects/P1/flows/NOPE failed with 404");
    expect(existsSync(join(h.userDir, ".enebular", "backups"))).toBe(false);
  }, 90_000);

  it("bad input returns 400 with {error}", async () => {
    const h = await boot();
    const r = await h.call("POST", "/enebular/open", {});
    expect(r.status).toBe(400);
    expect(typeof r.json.error).toBe("string");
  }, 90_000);
});

describe("agent role", () => {
  it("agent role registers no endpoints", async () => {
    const h = await boot({ role: "agent" });
    for (const p of ["/enebular/status", "/enebular/agents"]) expect((await h.call("GET", p)).status, p).toBe(404);
    expect((await h.call("POST", "/enebular/login", {})).status).toBe(404);
    // the agent boot ran: it generated its key pair
    expect(existsSync(join(h.userDir, ".enebular", "agent-key.json"))).toBe(true);
  }, 90_000);
});
