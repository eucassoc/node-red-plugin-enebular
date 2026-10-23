import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startNodeRed } from "../helpers/nodered";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";
import { generateKeyPair } from "../../src/crypto/sealed";

const AGENT_KEY = generateKeyPair().publicKey;

const ROOT = resolve(__dirname, "../..");
const SECRET = "int-secret";
const FLOW = [
  { id: "t1", type: "tab", label: "T" },
  { id: "b1", type: "mqtt-broker", name: "br", broker: "localhost", port: "1883" },
  { id: "m1", type: "mqtt in", z: "t1", topic: "x", broker: "b1", x: 1, y: 1, wires: [[]] },
];

type Fake = { url: string; puts: any[]; reqs: string[]; close: () => Promise<void> };
async function fakeEnebular(): Promise<Fake> {
  const puts: any[] = [];
  const reqs: string[] = [];
  const srv: Server = createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      const send = (s: number, o: unknown) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      const u = req.url ?? "";
      reqs.push(`${req.method} ${u}`);
      if (u.endsWith("/auth/login")) return send(200, { token: "TOK" });
      if (req.method === "GET" && u === "/projects/P1/flows/F1") {
        return send(200, { assetItem: { sourceCode: { flow: FLOW, packages: {}, credentialIds: [] } } });
      }
      if (req.method === "GET" && u === "/projects/P1/flows") return send(200, [{ id: "F1", title: "Demo" }]);
      if (req.method === "GET" && u === "/projects/P1/execution-environment/agent") return send(200, [{ id: "A1", title: "one" }, { id: "A2", title: "two" }]);
      if (req.method === "GET" && u.startsWith("/projects/P1/execution-environment/agent/A1/logs/filter?startTime=")) return send(200, { events: [{ message: `[enebular-plugin] pubkey ${AGENT_KEY}`, timestamp: Date.now() }] });
      if (req.method === "GET" && u.startsWith("/projects/P1/execution-environment/agent/A2/logs/filter?")) return send(500, {});
      if (req.method === "PUT" && u === "/projects/P1/flows/F1/source") { puts.push(JSON.parse(b)); return send(200, {}); }
      send(404, {});
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, puts, reqs, close: () => new Promise((r) => { srv.close(() => r()); srv.closeAllConnections?.(); }) };
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
beforeAll(() => { execSync("npm run build", { cwd: ROOT, stdio: "pipe" }); }, 120_000);

async function boot(o: { adminAuth?: boolean; role?: string; settings?: Record<string, unknown> } = {}) {
  const fake = await fakeEnebular();
  cleanups.push(() => fake.close());
  const userDir = mkdtempSync(join(tmpdir(), "enb-int-"));
  cleanups.push(() => rmSync(userDir, { recursive: true, force: true }));
  mkdirSync(join(userDir, "node_modules"));
  symlinkSync(ROOT, join(userDir, "node_modules", "node-red-plugin-enebular"), "dir");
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
  return { fake, userDir, call, base };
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

  it("open replaces flows and sets credentials", async () => {
    const h = await boot();
    const o = await loggedInAndOpened(h);
    expect(o.status).toBe(200);
    expect(o.json).toEqual({ warnings: [] });
    const flows = (await h.call("GET", "/flows")).json as any[];
    expect(flows.map((n) => n.id).sort()).toEqual(["b1", "m1", "t1"]);
    const c = await h.call("GET", "/credentials/mqtt-broker/b1");
    expect(c.json).toMatchObject({ user: "u", has_password: true });
    expect(c.text).not.toContain("s3cret-pw");
    const st = (await h.call("GET", "/enebular/status")).json;
    expect(st.openFlow).toEqual({ id: "F1", title: "Demo" });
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

  it("open works with adminAuth", async () => {
    const h = await boot({ adminAuth: true });
    const o = await loggedInAndOpened(h);
    expect(o.status).toBe(200);
    expect(((await h.call("GET", "/flows")).json as any[]).length).toBe(3);
    expect((await h.call("GET", "/credentials/mqtt-broker/b1")).json.has_password).toBe(true);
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
