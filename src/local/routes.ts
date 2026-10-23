import http from "node:http";
import https from "node:https";
import * as api from "../enebular/api";
import { EnebularAuthError, EnebularHttpError } from "../enebular/client";
import { SerialQueue } from "../ops/queue";
import { LocalStore } from "../store/files";
import { Vault, type Creds } from "../store/vault";
import { DeployService } from "./deploy";
import { FlowService } from "./flows";
import { AgentKeys, Handoff } from "./handoff";
import { InstallService } from "./install";
import { Session } from "./session";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RED = any;

type Request = { method: string; path: string; body?: unknown; headers: http.IncomingHttpHeaders; params: Record<string, string> };
type Response = { headersSent: boolean; status(n: number): Response; json(v: unknown): void };

class BadRequest extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || v === "") throw new BadRequest(`${what} is required`);
  return v;
};

function tryGet(RED: RED, key: string): unknown {
  try {
    return RED.settings.get(key);
  } catch {
    return undefined;
  }
}

/** credentialSecret if defined (may be false), else _credentialSecret, else undefined. */
export function resolveSecret(RED: RED): string | false | undefined {
  const a = tryGet(RED, "credentialSecret");
  if (a === false || (typeof a === "string" && a !== "")) return a;
  const b = tryGet(RED, "_credentialSecret");
  if (b === false || (typeof b === "string" && b !== "")) return b;
  return undefined;
}

function adminBase(RED: RED): URL {
  const s = RED.settings;
  let root = String(s.httpAdminRoot ?? "/");
  root = "/" + root.replace(/^\/+|\/+$/g, "");
  if (root !== "/") root += "/";
  return new URL(`${s.https ? "https" : "http"}://127.0.0.1:${s.uiPort}${root}`);
}

/** Calls the local Node-RED admin API (127.0.0.1 only), forwarding the caller's Authorization. */
function adminCall(base: URL, path: string, method: string, authz: string | undefined, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  const url = new URL(path.replace(/^\//, ""), base);
  const mod = url.protocol === "https:" ? https : http;
  const h: Record<string, string> = { ...headers };
  if (authz) h.authorization = authz;
  if (body !== undefined) {
    h["content-type"] = "application/json";
    h["content-length"] = String(Buffer.byteLength(body));
  }
  return new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      { method, headers: h, ...(url.protocol === "https:" ? { agent: new https.Agent({ rejectUnauthorized: false }) } : {}) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

type Ctx = {
  store: LocalStore;
  session: Session;
  vault: Vault;
  flows: FlowService;
  keys: AgentKeys;
  deploy: DeployService;
  install: InstallService;
  queue: SerialQueue;
};

export function registerRoutes(RED: RED): void {
  const app = RED.httpAdmin;
  const fetchImpl: typeof fetch | undefined = typeof RED.settings.enebular?.fetch === "function" ? RED.settings.enebular.fetch : undefined;
  let ctx: Ctx | undefined;

  // Built lazily: Node-RED creates _credentialSecret only after plugins load.
  function c(): Ctx {
    if (ctx) return ctx;
    const store = new LocalStore(RED.settings.userDir, resolveSecret(RED) ?? false);
    const session = new Session(store, fetchImpl);
    const vault = new Vault(store);
    const queue = new SerialQueue();
    const keys = new AgentKeys(store);
    const handoff = new Handoff(session, vault, keys);
    ctx = {
      store, session, vault, queue, keys,
      flows: new FlowService(session, vault, queue),
      deploy: new DeployService(session, queue, handoff),
      install: new InstallService(session, queue),
    };
    return ctx;
  }

  const openFlowId = (x: Ctx): string => {
    const f = x.session.config().openFlowId;
    if (!f) throw new BadRequest("no flow is open");
    return f;
  };

  function wrap(fn: (req: Request, res: Response) => Promise<unknown> | unknown) {
    return async (req: Request, res: Response, _next: unknown) => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent) res.json(out ?? {});
      } catch (e) {
        if (res.headersSent) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof BadRequest) res.status(400).json({ error: msg });
        else if (e instanceof EnebularHttpError) res.status(502).json({ error: msg, status: e.status });
        else if (e instanceof EnebularAuthError) res.status(502).json({ error: msg });
        else if (/^(invalid |not logged in|no enebular project|enebular flow differs)/.test(msg)) res.status(400).json({ error: msg });
        else {
          RED.log.warn(`[enebular] ${req.method} ${req.path} failed: ${msg}`);
          res.status(500).json({ error: msg });
        }
      }
    };
  }

  const W = RED.auth.needsPermission("flows.write");
  const R = RED.auth.needsPermission("flows.read");
  const get = (p: string, fn: Parameters<typeof wrap>[0]) => app.get(`/enebular${p}`, R, wrap(fn));
  const post = (p: string, fn: Parameters<typeof wrap>[0]) => app.post(`/enebular${p}`, W, wrap(fn));
  const put = (p: string, fn: Parameters<typeof wrap>[0]) => app.put(`/enebular${p}`, W, wrap(fn));
  const body = (req: Request): Record<string, unknown> => {
    if (!isObj(req.body)) throw new BadRequest("JSON object body required");
    return req.body;
  };

  get("/status", () => {
    const x = c();
    const cfg = x.session.config();
    return {
      loggedIn: !!(cfg.email && cfg.password),
      email: cfg.email ?? null,
      projectId: cfg.projectId ?? null,
      openFlow: cfg.openFlowId ? { id: cfg.openFlowId, title: cfg.openFlowTitle ?? cfg.openFlowId } : null,
      plaintext: x.store.plaintext,
    };
  });

  post("/login", async (req) => {
    const b = body(req);
    await c().session.login(str(b.email, "email"), str(b.password, "password"));
    return { ok: true };
  });
  post("/logout", () => {
    c().session.logout();
    return { ok: true };
  });
  get("/projects", () => api.listProjects(c().session.client()));
  post("/project", (req) => {
    c().session.setProject(str(body(req).projectId, "projectId"));
    return { ok: true };
  });
  get("/flows", () => {
    const x = c();
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    return api.listFlows(x.session.client(), pid);
  });

  post("/open", (req) => {
    const x = c();
    const b = body(req);
    const flowId = str(b.flowId, "flowId");
    const authz = req.headers.authorization;
    const base = adminBase(RED);
    return x.queue.run(async () => {
      // (1) back up the current flows
      const cur = await adminCall(base, "flows", "GET", authz, { "Node-RED-API-Version": "v1" });
      if (cur.status !== 200) throw new Error(`could not read current flows (HTTP ${cur.status})`);
      x.store.writeJson(`backups/${new Date().toISOString().replace(/:/g, "-")}.json`, JSON.parse(cur.text));
      // (2) fetch the enebular flow with local credentials merged in
      const { flows, warnings } = await x.flows.openPayload(flowId);
      let title = typeof b.title === "string" && b.title ? b.title : "";
      if (!title) {
        try {
          const pid = x.session.config().projectId!;
          const list = await api.listFlows(x.session.client(), pid);
          const items = (Array.isArray(list) ? list : (list as { items?: unknown[] })?.items ?? []) as Record<string, unknown>[];
          const hit = items.find((i) => i?.id === flowId);
          title = String(hit?.title ?? hit?.name ?? "");
        } catch { /* title is cosmetic */ }
      }
      // (3) replace the running flows
      const r = await adminCall(base, "flows", "POST", authz, { "Node-RED-Deployment-Type": "full", "Node-RED-API-Version": "v1" }, JSON.stringify(flows));
      if (r.status < 200 || r.status >= 300) throw new Error(`could not apply flows (HTTP ${r.status})`);
      // (4)
      x.session.setOpenFlow(flowId, title || flowId);
      return { warnings };
    });
  });

  post("/save", (req) => {
    const x = c();
    const b = body(req);
    if (!Array.isArray(b.flows) || !b.flows.every((n) => isObj(n) && typeof n.id === "string" && typeof n.type === "string")) throw new BadRequest("flows must be an array of nodes");
    const pk = b.packages ?? {};
    if (!isObj(pk)) throw new BadRequest("packages must be an object");
    return x.flows
      .save(openFlowId(x), b.flows as api.Node[], pk as Record<string, string>, (id) => RED.nodes.getCredentials(id))
      .then(() => ({ ok: true }));
  });

  get("/versions", () => {
    const x = c();
    return x.flows.listVersions(openFlowId(x));
  });
  get("/versions/:vid", (req) => {
    const x = c();
    return x.flows.getVersion(openFlowId(x), String(req.params.vid));
  });
  post("/versions", (req) => {
    const x = c();
    const b = body(req);
    if (!Array.isArray(b.flows)) throw new BadRequest("flows must be an array");
    return x.flows.createVersion(openFlowId(x), str(b.title, "title"), typeof b.description === "string" ? b.description : "", b.flows as api.Node[]);
  });

  get("/agents", async () => {
    const x = c();
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    const list = await api.listAgents(x.session.client(), pid);
    const fid = x.session.config().openFlowId;
    const ov = fid ? x.vault.listOverrides(fid) : [];
    return list.map((a) => {
      const k = x.keys.get(a.id);
      return { ...a, hasPlugin: !!k, overrides: ov.includes(a.id), ...(k ? { fingerprint: k.fingerprint } : {}) };
    });
  });

  post("/agents/:aid/overrides/fields", (req) => {
    const x = c();
    const aid = String(req.params.aid);
    const b = body(req);
    if (!Array.isArray(b.nodes)) throw new BadRequest("nodes must be an array");
    const cur = x.vault.getOverride(openFlowId(x), aid);
    const fields: { nodeId: string; nodeName: string; type: string; field: string; isPassword: boolean; set: boolean }[] = [];
    for (const n of b.nodes as unknown[]) {
      if (!isObj(n) || typeof n.id !== "string" || typeof n.type !== "string" || !isObj(n.defs)) throw new BadRequest("invalid node entry");
      const mine = Object.prototype.hasOwnProperty.call(cur, n.id) && isObj(cur[n.id]) ? cur[n.id] : {};
      for (const [field, def] of Object.entries(n.defs)) {
        const v = Object.prototype.hasOwnProperty.call(mine, field) ? mine[field] : undefined;
        fields.push({
          nodeId: n.id,
          nodeName: typeof n.name === "string" ? n.name : "",
          type: n.type,
          field,
          isPassword: isObj(def) && def.type === "password",
          set: v !== undefined && v !== null && v !== "",
        });
      }
    }
    return { fields };
  });

  put("/agents/:aid/overrides", (req) => {
    const x = c();
    const b = body(req);
    if (!isObj(b.values) || !Object.values(b.values).every(isObj)) throw new BadRequest("values must be {nodeId: {field: value}}");
    x.vault.setOverride(openFlowId(x), String(req.params.aid), b.values as Creds);
    return { ok: true };
  });

  post("/deploy", (req) => {
    const x = c();
    const b = body(req);
    if (!Array.isArray(b.agentIds) || b.agentIds.length === 0) throw new BadRequest("agentIds must be a non-empty array");
    return { jobId: x.deploy.start(openFlowId(x), str(b.versionId, "versionId"), b.agentIds as string[]) };
  });
  get("/jobs/:id", (req, res) => {
    const x = c();
    const id = String(req.params.id);
    const j = x.deploy.job(id) ?? x.install.job(id);
    if (!j) {
      res.status(404).json({ error: "job not found" });
      return;
    }
    return j;
  });
  post("/agents/:aid/install", (req) => ({ jobId: c().install.start(String(req.params.aid)) }));
}
