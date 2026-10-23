// Fake enebular server for manual testing of the editor sidebar. In-memory, no dependencies.
// Usage: node scripts/fake-enebular.mjs   (FAKE_PORT, default 8099; FAKE_DELAY_MS delays every response so loading states are visible)
import http from "node:http";
import {
  createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes,
} from "node:crypto";

const PORT = Number(process.env.FAKE_PORT || 8099);
const DELAY_MS = Number(process.env.FAKE_DELAY_MS || 0);
const PID = "p1";
const log = (...a) => console.log("[fake-enebular]", ...a);

// ---- keys in the real sealed.ts format (x25519 SPKI DER base64, fingerprint = sha256(DER)[0..16] hex) ----
function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pub = publicKey.export({ type: "spki", format: "der" });
  return { pub: pub.toString("base64"), priv: privateKey, fp: createHash("sha256").update(pub).digest("hex").slice(0, 16) };
}
function openSealed(privKey, sealed, aad) {
  const o = JSON.parse(Buffer.from(sealed, "base64").toString("utf8"));
  const epk = Buffer.from(o.epk, "base64");
  const shared = diffieHellman({ privateKey: privKey, publicKey: createPublicKey({ key: epk, format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, epk, "enebular-plugin/v1", 32));
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(o.iv, "base64"));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(o.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(o.ct, "base64")), d.final()]);
}

// ---- data ----
const tab = (id, label) => ({ id, type: "tab", label, disabled: false, info: "" });
const flows = {
  f1: {
    title: "Sensor flow",
    flow: [
      tab("t1", "Sensor"),
      { id: "b1", type: "mqtt-broker", name: "Demo broker", broker: "localhost", port: "1883", clientid: "", autoConnect: true, usetls: false, protocolVersion: "4", keepalive: "60", cleansession: true },
      { id: "n1", type: "mqtt in", z: "t1", name: "sensor", topic: "sensors/#", qos: "1", datatype: "auto-detect", broker: "b1", nl: false, rap: true, rh: 0, inputs: 0, x: 140, y: 80, wires: [["n2"]] },
      { id: "n2", type: "debug", z: "t1", name: "out", active: true, tosidebar: true, complete: "payload", x: 340, y: 80, wires: [] },
    ],
    packages: {},
  },
  f2: {
    title: "Hello flow",
    flow: [
      tab("t2", "Hello"),
      { id: "h1", type: "inject", z: "t2", name: "tick", props: [{ p: "payload" }], repeat: "", once: false, topic: "", payload: "hello", payloadType: "str", x: 120, y: 80, wires: [["h2"]] },
      { id: "h2", type: "debug", z: "t2", name: "", active: true, tosidebar: true, complete: "payload", x: 300, y: 80, wires: [] },
    ],
    packages: {},
  },
};
const versions = { f1: [], f2: [] }; // [{id,title,description,createdAt,flow,packages}]
const agents = {
  a1: { id: "a1", deviceId: "d1", identifier: "demo-agent-with-plugin", connectionId: "c1", title: "Demo agent (plugin installed)", envVariables: { NRPE_PLUGIN: "1" }, logs: [], deploys: [], key: null },
  a2: { id: "a2", deviceId: "d2", identifier: "demo-agent-no-plugin", connectionId: "c2", title: "Demo agent (no plugin)", envVariables: {}, logs: [], deploys: [], key: null },
};
const assets = new Map();
const emit = (a, message) => a.logs.push({ message: `[enebular-plugin] ${message}`, timestamp: Date.now() });
agents.a1.key = newKey();
emit(agents.a1, `pubkey ${agents.a1.key.pub}`);

const publicAgent = (a) => ({ id: a.id, deviceId: a.deviceId, identifier: a.identifier, connectionId: a.connectionId, title: a.title });

function onEnvChanged(a, prev, next) {
  // Restart simulation: marker added the first time, or NRPE_PLUGIN_RESTART changed -> agent boots and logs its key.
  if ((prev.NRPE_PLUGIN === undefined && next.NRPE_PLUGIN !== undefined) || prev.NRPE_PLUGIN_RESTART !== next.NRPE_PLUGIN_RESTART) {
    if (a.installed && !a.key) a.key = newKey();
    if (a.key) setTimeout(() => emit(a, `pubkey ${a.key.pub}`), 1500);
  }
  const cred = next.NRPE_PLUGIN_CRED;
  if (cred && cred !== prev.NRPE_PLUGIN_CRED && a.key) {
    try {
      const { flowId, sentAt } = JSON.parse(openSealed(a.key.priv, cred, a.key.fp).toString("utf8"));
      log(`agent ${a.id}: credentials received for flow ${flowId}`);
      setTimeout(() => emit(a, `cred-ack ${flowId} ${sentAt}`), 1000);
    } catch (e) { log(`agent ${a.id}: could not open credentials: ${e.message}`); }
  }
}

// ---- http ----
const json = (res, code, body) => {
  const s = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(s);
};
const readBody = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (DELAY_MS > 0) await new Promise((r) => setTimeout(r, DELAY_MS));
  const raw = await readBody(req);
  let body;
  try { body = raw.length && /json/.test(req.headers["content-type"] || "") ? JSON.parse(raw.toString("utf8")) : undefined; } catch { return json(res, 400, { message: "bad json" }); }
  const m = req.method;
  let p = u.pathname;
  log(m, p);
  let x;

  if (m === "PUT" && p.startsWith("/upload/")) { assets.set(p.slice(8), raw); res.writeHead(200); return res.end(); }
  if (!p.startsWith("/api/v1")) return json(res, 404, { message: "not found" });
  p = p.slice("/api/v1".length);

  if (m === "POST" && p === "/auth/login") {
    if (!body?.email || !body?.password) return json(res, 400, { message: "email and password required" });
    return json(res, 200, { token: "fake-token" });
  }
  if (req.headers.authorization !== "Bearer fake-token") return json(res, 401, { message: "unauthorized" });

  if (m === "GET" && p === "/projects") return json(res, 200, [{ id: PID, title: "Demo project" }]);
  if (m === "GET" && p === `/projects/${PID}/flows`) return json(res, 200, Object.entries(flows).map(([id, f]) => ({ id, title: f.title })));
  if ((x = p.match(new RegExp(`^/projects/${PID}/flows/(\\w+)$`))) && m === "GET") {
    const f = flows[x[1]];
    if (!f) return json(res, 404, { message: "no such flow" });
    return json(res, 200, { assetItem: { id: x[1], title: f.title, sourceCode: { flow: f.flow, packages: f.packages, credentialIds: [] }, updatedAt: new Date().toISOString() } });
  }
  if ((x = p.match(new RegExp(`^/projects/${PID}/flows/(\\w+)/source$`))) && m === "PUT") {
    const f = flows[x[1]];
    if (!f) return json(res, 404, { message: "no such flow" });
    f.flow = body.flow; f.packages = body.packages ?? {};
    return json(res, 200, { ok: true });
  }
  if ((x = p.match(new RegExp(`^/projects/${PID}/flows/(\\w+)/versions$`)))) {
    const f = flows[x[1]];
    if (!f) return json(res, 404, { message: "no such flow" });
    // Real shape: paged list whose items carry the sourceCode (there is no GET versions/:vid).
    if (m === "GET") {
      const items = versions[x[1]].map(({ id, title, description, createdAt, flow, packages }, i) => ({ id, title, comment: description, version: i + 1, createdAt, sourceCode: { flow, packages, credentialIds: [] } })).reverse();
      return json(res, 200, { items, size: items.length, pageCount: 1, pageLen: 10 });
    }
    if (m === "POST") {
      const v = { id: `v${versions[x[1]].length + 1}`, title: body.title, description: body.description ?? "", createdAt: new Date().toISOString(), flow: structuredClone(f.flow), packages: f.packages };
      versions[x[1]].push(v);
      return json(res, 200, { id: v.id });
    }
  }

  const ag = `/projects/${PID}/execution-environment/agent`;
  if (m === "GET" && p === ag) return json(res, 200, Object.values(agents).map(publicAgent));
  if (m === "POST" && p === `${ag}/deploys/flow`) {
    for (const id of body.targetIds || []) {
      const a = agents[id];
      if (!a) continue;
      const d = { id: randomBytes(6).toString("hex"), assetId: body.assetId, assetVersionId: body.assetVersionId, status: "progress", actionType: "deviceStateFlow", createdAt: new Date().toISOString() };
      a.deploys.unshift(d);
      setTimeout(() => { d.status = "deployed"; }, 3000);
    }
    return json(res, 200, { ok: true });
  }
  if (m === "POST" && p === `${ag}/deploys/file`) {
    for (const id of body.targetIds || []) {
      const a = agents[id];
      if (!a) continue;
      setTimeout(() => { a.installed = true; emit(a, "install-ok 0.1.0"); }, 3000);
    }
    return json(res, 200, { ok: true });
  }
  if (m === "GET" && (x = p.match(new RegExp(`^${ag}/(\\w+)/logs/filter$`)))) {
    // real API (verified): {events, nextToken} within [startTime, endTime] across streams
    const a = agents[x[1]];
    if (!a) return json(res, 404, { message: "no such agent" });
    const st = Number(u.searchParams.get("startTime")), et = Number(u.searchParams.get("endTime"));
    if (!Number.isFinite(st) || !Number.isFinite(et)) return json(res, 400, { message: "Given parameter startTime is invalid." });
    return json(res, 200, { events: a.logs.filter((l) => l.timestamp >= st && l.timestamp <= et) });
  }
  if ((x = p.match(new RegExp(`^${ag}/(\\w+)(/\\w[\\w-]*)?$`)))) {
    const a = agents[x[1]];
    if (!a) return json(res, 404, { message: "no such agent" });
    if (m === "GET" && !x[2]) {
      const deviceInfo = Object.keys(a.envVariables).length ? { envVariables: a.envVariables } : {};
      return json(res, 200, { device: { ...publicAgent(a), deviceInfo }, userAcl: {} });
    }
    if (m === "GET" && x[2] === "/logs") return json(res, 200, { logEventsInfo: { events: a.logs.slice(-20) } }); // real API: newest stream only
    if (m === "GET" && x[2] === "/deploys") return json(res, 200, { deploys: a.deploys });
    if (m === "PUT" && x[2] === "/env-variables") {
      const prev = a.envVariables;
      a.envVariables = body.envVariables ?? {};
      onEnvChanged(a, prev, a.envVariables);
      return json(res, 200, { ok: true });
    }
  }

  if (m === "POST" && p === `/projects/${PID}/assets/upload-info`) {
    const key = randomBytes(6).toString("hex");
    return json(res, 200, { url: `http://127.0.0.1:${PORT}/upload/${key}`, key });
  }
  if (m === "POST" && p === `/projects/${PID}/assets`) {
    const id = `as${randomBytes(3).toString("hex")}`;
    assets.set(id, body);
    return json(res, 200, { id });
  }
  if ((x = p.match(new RegExp(`^/projects/${PID}/assets/(\\w+)/versions$`))) && m === "POST") return json(res, 200, { id: `av-${x[1]}` });
  if ((x = p.match(new RegExp(`^/projects/${PID}/assets/(\\w+)$`))) && m === "DELETE") { assets.delete(x[1]); return json(res, 200, { ok: true }); }

  json(res, 404, { message: `no route ${m} ${p}` });
});
server.listen(PORT, "127.0.0.1", () => log(`listening on http://127.0.0.1:${PORT}/api/v1  (login: any email/password)`));
