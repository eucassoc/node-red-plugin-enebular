import http from "node:http";
import https from "node:https";
import * as api from "../enebular/api";
import { describeError, EnebularAuthError, EnebularHttpError, EnebularTimeoutError } from "../enebular/client";
import { SerialQueue } from "../ops/queue";
import { LocalStore } from "../store/files";
import { Vault, type Creds } from "../store/vault";
import { PendingCleanup } from "./cleanup";
import { DeployService } from "./deploy";
import { randomBytes } from "node:crypto";
import { changeTab, extractFlow, IdCollisionError, mergeForOpen, type Membership } from "../flow/extract";
import { ConflictError, FlowService, TabsGoneError } from "./flows";
import { AgentKeys, Handoff } from "./handoff";
import { InstallService } from "./install";
import { Session } from "./session";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RED = any;

type Request = { method: string; path: string; body?: unknown; headers: http.IncomingHttpHeaders; params: Record<string, string> };
type Response = { headersSent: boolean; status(n: number): Response; json(v: unknown): void };

class BadRequest extends Error {}
class UnsupportedMediaType extends Error {}
/** The flow the client meant is not the open one any more. */
class FlowChanged extends Error {}
class AdminTimeout extends Error {
  constructor() {
    super("local admin API timeout");
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, what: string): string => {
  if (typeof v !== "string" || v === "") throw new BadRequest(`${what} is required`);
  return v;
};

const ID = /^[A-Za-z0-9_-]+$/;
const id = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !ID.test(v)) throw new BadRequest(`invalid ${what}`);
  return v;
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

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
  const h = typeof s.uiHost === "string" ? s.uiHost : "";
  const host = ["", "0.0.0.0", "::"].includes(h) ? "127.0.0.1" : h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
  return new URL(`${s.https ? "https" : "http"}://${host}:${s.uiPort}${root}`);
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
      { method, headers: h, signal: AbortSignal.timeout(30_000), ...(url.protocol === "https:" && LOOPBACK.has(url.hostname.replace(/^\[|\]$/g, "")) ? { agent: new https.Agent({ rejectUnauthorized: false }) } : {}) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", (e) => reject(e.name === "AbortError" || (e as NodeJS.ErrnoException).code === "ABORT_ERR" ? new AdminTimeout() : e));
    req.end(body);
  });
}

type Ctx = {
  store: LocalStore;
  /** Plain (unencrypted) store under the same .enebular/: flow backups and pending-cleanup.json (no secrets). */
  plain: LocalStore;
  pending: PendingCleanup;
  session: Session;
  vault: Vault;
  flows: FlowService;
  keys: AgentKeys;
  deploy: DeployService;
  handoff: Handoff;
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
    const plain = new LocalStore(RED.settings.userDir, false);
    const pending = new PendingCleanup(plain);
    const session = new Session(store, fetchImpl);
    const vault = new Vault(store);
    const queue = new SerialQueue();
    const warn = (m: string) => RED.log.warn(`[enebular] ${m}`);
    const keys = new AgentKeys(store, warn);
    const handoff = new Handoff(session, vault, keys, { warn, pending, plain });
    ctx = {
      store, plain, pending, session, vault, queue, keys,
      flows: new FlowService(session, vault, queue, plain, (m) => RED.log.warn(`[enebular] ${m}`)),
      handoff,
      deploy: new DeployService(session, queue, handoff),
      install: new InstallService(session, queue, { warn, pending }),
    };
    return ctx;
  }

  // Lazy sweep of enebular leftovers from jobs this Node-RED did not finish (it stopped mid-job). Runs through the
  // shared queue, so it never overlaps a deploy/install; failed items stay recorded and are retried a minute later.
  const SWEEP_RETRY_MS = 60_000;
  let sweepQueued = false;
  let sweepRetryAt = 0;
  function sweep(x: Ctx): void {
    if (sweepQueued || Date.now() < sweepRetryAt) return;
    const cfg = x.session.config();
    if (!cfg.email || !cfg.password) return;
    let n: number;
    try {
      n = x.pending.list().length;
    } catch (e) {
      RED.log.warn(`[enebular] cannot read pending-cleanup.json: ${describeError(e)}`);
      sweepRetryAt = Date.now() + SWEEP_RETRY_MS;
      return;
    }
    if (!n) return;
    sweepQueued = true;
    x.queue
      .run(() => x.pending.sweep(x.session))
      .then(
        (r) => {
          for (const m of r.done) RED.log.info(`[enebular] cleanup: ${m}`);
          for (const m of r.failed) RED.log.warn(`[enebular] cleanup failed, will retry: ${m}`);
          sweepRetryAt = r.failed.length ? Date.now() + SWEEP_RETRY_MS : 0;
        },
        (e) => {
          RED.log.warn(`[enebular] cleanup failed, will retry: ${describeError(e)}`);
          sweepRetryAt = Date.now() + SWEEP_RETRY_MS;
        },
      )
      .finally(() => { sweepQueued = false; });
  }
  /** The context for a request that talks to enebular: starts a pending sweep first (queued ahead of the request's own job). */
  function en(): Ctx {
    const x = c();
    sweep(x);
    return x;
  }

  const BACKUPS = "backups";
  const newestBackup = (x: Ctx): string | undefined =>
    x.plain.list(BACKUPS).filter((f) => /^[0-9TZ.-]+\.json$/.test(f)).sort().at(-1);
  /** Backups are plain JSON (they come from GET /flows: no credentials); older ones may still be encrypted. */
  function readBackup(x: Ctx, name: string): unknown {
    try {
      return x.plain.readJson(`${BACKUPS}/${name}`);
    } catch (e) {
      if (/encrypted/.test((e as Error).message)) return x.store.readJson(`${BACKUPS}/${name}`);
      throw e;
    }
  }

  const openFlowId = (x: Ctx): string => {
    const f = x.session.config().openFlowId;
    if (!f) throw new BadRequest("no flow is open");
    return f;
  };
  /** Whether the open flow belongs to the selected project (another project may be selected while it stays open). */
  const openHere = (x: Ctx): boolean => {
    const c = x.session.config();
    return !!c.openFlowId && (c.openFlowProjectId ?? c.projectId) === c.projectId;
  };
  /** The open flow, for work with the selected project's execution environments: refused when it is another project's. */
  const openFlowHere = (x: Ctx): string => {
    const f = openFlowId(x);
    if (!openHere(x)) throw new BadRequest("the open flow is in another project");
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
        else if (e instanceof UnsupportedMediaType) res.status(415).json({ error: msg });
        else if (e instanceof FlowChanged) res.status(409).json({ error: "flow changed" });
        else if (e instanceof ConflictError) res.status(409).json({ error: "conflict" });
        else if (e instanceof IdCollisionError) res.status(409).json({ error: "ids in use", count: e.count });
        else if (e instanceof TabsGoneError) res.status(400).json({ error: msg });
        else if (e instanceof EnebularHttpError) {
          const m = `enebular ${e.method} ${e.path} failed with ${e.status}`;
          RED.log.warn(`[enebular] ${m}`);
          res.status(502).json({ error: m, status: e.status });
        } else if (e instanceof AdminTimeout) res.status(502).json({ error: msg });
        else if (e instanceof EnebularAuthError || e instanceof EnebularTimeoutError) res.status(502).json({ error: msg });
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
  /**
   * For mutating POSTs that carry no data: still require Content-Type application/json and a JSON object (send {}).
   * A cross-site form or simple request cannot send that type without a CORS preflight.
   */
  const jsonOnly = (req: Request): void => {
    const ct = String(req.headers["content-type"] ?? "");
    if (!/^application\/json\s*(;|$)/i.test(ct)) throw new UnsupportedMediaType("Content-Type must be application/json");
    body(req);
  };

  get("/status", () => {
    const x = c();
    const cfg = x.session.config();
    return {
      loggedIn: !!(cfg.email && cfg.password),
      email: cfg.email ?? null,
      projectId: cfg.projectId ?? null,
      // tabs: the open flow's tabs in this editor, for the sidebar to mark them (empty until opened or saved by 0.1.2+)
      openFlow: cfg.openFlowId
        ? {
            id: cfg.openFlowId,
            title: cfg.openFlowTitle ?? cfg.openFlowId,
            tabs: x.flows.membership(cfg.openFlowId)?.tabs ?? [],
            projectId: cfg.openFlowProjectId ?? cfg.projectId ?? null,
            projectTitle: cfg.openFlowProjectTitle ?? null,
            here: openHere(x),
          }
        : null,
      plaintext: x.store.plaintext,
      hasBackup: !!newestBackup(x),
      notices: x.flows.takeNotices(),
    };
  });

  post("/login", async (req) => {
    const b = body(req);
    await c().session.login(str(b.email, "email"), str(b.password, "password"));
    sweepRetryAt = 0;
    sweep(c());
    return { ok: true };
  });
  post("/logout", (req) => {
    jsonOnly(req);
    c().session.logout();
    return { ok: true };
  });
  get("/projects", () => api.listProjects(en().session.client()));
  post("/project", (req) => {
    c().session.setProject(id(body(req).projectId, "projectId"));
    return { ok: true };
  });
  get("/flows", () => {
    const x = en();
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    return api.listFlows(x.session.client(), pid);
  });

  /** The project's title for display (cosmetic: undefined when it cannot be read). */
  async function projectTitle(x: Ctx, pid: string | undefined): Promise<string | undefined> {
    if (!pid) return undefined;
    try {
      const list = await api.listProjects(x.session.client());
      const items = (Array.isArray(list) ? list : (list as { items?: unknown[] })?.items ?? []) as Record<string, unknown>[];
      const hit = items.find((i) => i?.id === pid);
      const t = hit?.title ?? hit?.name;
      return typeof t === "string" && t ? t : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Puts an enebular flow into the editor as tab(s) of its own, next to the user's flows. Only one enebular flow is open
   * at a time: the tabs of the open one (another flow) are taken out, and so are this flow's own tabs when it is opened
   * again (they are refreshed from enebular). The user's own flows stay. The editor's flows are backed up first all the
   * same. `create` makes the enebular flow (empty) once the editor's flows have been read and checked; it returns its id.
   */
  async function putIntoEditor(
    x: Ctx,
    authz: string | undefined,
    t: { flowId?: string; title: string; projectTitle?: string; flows: api.Node[]; create?: () => Promise<string> },
  ): Promise<{ flowId: string; tab: string | null }> {
    const base = adminBase(RED);
    const cur = await adminCall(base, "flows", "GET", authz, { "Node-RED-API-Version": "v1" });
    if (cur.status !== 200) throw new Error(`could not read current flows (HTTP ${cur.status})`);
    const local = JSON.parse(cur.text) as api.Node[];
    if (!Array.isArray(local)) throw new Error("could not read current flows");
    const openId = x.session.config().openFlowId;
    const remove: Membership[] = [];
    const own = t.flowId ? x.flows.membership(t.flowId) : undefined;
    if (own) remove.push(own);
    const other = openId && openId !== t.flowId ? x.flows.membership(openId) : undefined;
    if (other) remove.push(other);
    // refused (nothing written) when the flow's node ids are taken by other nodes
    const merged = mergeForOpen(local, t.flows, {
      remove,
      legacy: !own && !!t.flowId && openId === t.flowId,
      label: t.title,
      newId: () => randomBytes(8).toString("hex"),
    });
    // a reopened flow keeps its own project; any other flow is in the selected project
    const pid = t.flowId ? x.session.projectOf(t.flowId) : x.session.config().projectId;
    const reopened = !!t.flowId && openId === t.flowId;
    const flowId = t.flowId ?? (await t.create!());
    x.plain.writeJson(`${BACKUPS}/${new Date().toISOString().replace(/:/g, "-")}.json`, local);
    // only the flows that changed are restarted
    const r = await adminCall(base, "flows", "POST", authz, { "Node-RED-Deployment-Type": "flows", "Node-RED-API-Version": "v1" }, JSON.stringify(merged.flows));
    if (r.status < 200 || r.status >= 300) throw new Error(`could not apply flows (HTTP ${r.status})`);
    const ptitle = t.projectTitle || (reopened ? x.session.config().openFlowProjectTitle : undefined) || (await projectTitle(x, pid));
    x.session.setOpenFlow(flowId, t.title, pid, ptitle);
    x.flows.setMembership(flowId, merged.membership);
    x.flows.setBaseline(flowId, t.flows);
    return { flowId, tab: merged.membership.tabs[0] ?? null };
  }

  post("/open", (req) => {
    const x = en();
    const b = body(req);
    const flowId = id(b.flowId, "flowId");
    const authz = req.headers.authorization;
    return x.queue.run(async () => {
      // fetch the enebular flow first, so a failure leaves no backup behind
      const { flows, warnings } = await x.flows.openPayload(flowId);
      let title = typeof b.title === "string" && b.title ? b.title : "";
      if (!title) {
        try {
          const pid = x.session.projectOf(flowId)!;
          const list = await api.listFlows(x.session.client(), pid);
          const items = (Array.isArray(list) ? list : (list as { items?: unknown[] })?.items ?? []) as Record<string, unknown>[];
          const hit = items.find((i) => i?.id === flowId);
          title = String(hit?.title ?? hit?.name ?? "");
        } catch { /* title is cosmetic */ }
      }
      const pt = typeof b.projectTitle === "string" && b.projectTitle ? b.projectTitle : undefined;
      const r = await putIntoEditor(x, authz, { flowId, title: title || flowId, projectTitle: pt, flows });
      return { warnings, tab: r.tab };
    });
  });

  // Creates an empty flow on enebular and opens it as a new, empty tab (closing the open enebular flow's tabs).
  post("/flows", (req) => {
    const x = en();
    const b = body(req);
    const title = str(typeof b.title === "string" ? b.title.trim() : b.title, "title");
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    const authz = req.headers.authorization;
    return x.queue.run(async () => {
      const pt = typeof b.projectTitle === "string" && b.projectTitle ? b.projectTitle : undefined;
      const r = await putIntoEditor(x, authz, { title, projectTitle: pt, flows: [], create: async () => (await api.createFlow(x.session.client(), pid, title)).id });
      return { flowId: r.flowId, tab: r.tab };
    });
  });

  // Deletes a flow on enebular (cannot be undone there). If it is the open flow, its tabs stay in the editor as ordinary
  // tabs (the user's work is not removed) and the editor is unbound from it. What this plugin kept for the flow (its
  // tabs record, baseline, shared credentials and device values) is dropped.
  post("/flows/:fid/delete", (req) => {
    jsonOnly(req);
    const x = en();
    const fid = id(req.params.fid, "flowId");
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    return x.queue.run(async () => {
      await api.deleteFlow(x.session.client(), pid, fid);
      const wasOpen = x.session.config().openFlowId === fid;
      if (wasOpen) x.session.clearOpenFlow();
      x.flows.forgetFlow(fid);
      x.vault.forgetFlow(fid);
      return { ok: true, wasOpen };
    });
  });

  // Adds an editor tab to the open enebular flow, or takes one out (the tab stays in the editor). Only the record of
  // which tabs are the flow changes here; the sidebar saves to enebular right after (the editor must be deployed).
  post("/tabs", (req) => {
    const x = c();
    const b = body(req);
    const fid = openFlowId(x);
    if (b.flowId !== fid) throw new FlowChanged("flow changed");
    if (typeof b.tabId !== "string" || !/^[A-Za-z0-9_.-]+$/.test(b.tabId)) throw new BadRequest("invalid tabId");
    if (typeof b.add !== "boolean") throw new BadRequest("add must be true or false");
    if (!Array.isArray(b.flows)) throw new BadRequest("flows must be an array");
    const all = (b.flows as unknown[]).filter((n): n is api.Node => isObj(n) && typeof n.id === "string" && typeof n.type === "string");
    const m = x.flows.membership(fid);
    if (!m) throw new BadRequest("deploy once before changing tabs");
    let next: Membership;
    try {
      next = changeTab(all, m, b.tabId, b.add);
    } catch (e) {
      throw new BadRequest((e as Error).message);
    }
    x.flows.setMembership(fid, next);
    return { ok: true, tabs: next.tabs };
  });

  post("/restore-backup", (req) => {
    jsonOnly(req);
    const x = c();
    const authz = req.headers.authorization;
    const base = adminBase(RED);
    return x.queue.run(async () => {
      const name = newestBackup(x);
      if (!name) throw new BadRequest("no backup to restore");
      const flows = readBackup(x, name);
      if (!Array.isArray(flows)) throw new Error(`backup ${name} is not a flow array`);
      const r = await adminCall(base, "flows", "POST", authz, { "Node-RED-Deployment-Type": "full", "Node-RED-API-Version": "v1" }, JSON.stringify(flows));
      if (r.status < 200 || r.status >= 300) throw new Error(`could not apply flows (HTTP ${r.status})`);
      x.session.clearOpenFlow();
      return { ok: true, backup: name };
    });
  });

  post("/save", (req) => {
    const x = en();
    const b = body(req);
    if (!Array.isArray(b.flows) || !b.flows.every((n) => isObj(n) && typeof n.id === "string" && typeof n.type === "string")) throw new BadRequest("flows must be an array of nodes");
    const pk = b.packages ?? {};
    if (!isObj(pk)) throw new BadRequest("packages must be an object");
    // The sidebar names the flow it means; a retry for a flow that is no longer the open one must not write into the open one.
    if (b.flowId !== undefined && (typeof b.flowId !== "string" || b.flowId !== openFlowId(x))) throw new FlowChanged("flow changed");
    return x.flows
      .save(openFlowId(x), b.flows as api.Node[], pk as Record<string, string>, (id) => RED.nodes.getCredentials(id), b.force === true)
      .then(
        () => ({ ok: true }),
        (e) => {
          // The user deleted every tab of the open flow: it is no longer in this editor, so it is no longer open here.
          // Nothing was sent to enebular.
          if (!(e instanceof TabsGoneError)) throw e;
          x.session.clearOpenFlow();
          return { ok: true, unlinked: true };
        },
      );
  });

  get("/versions", () => {
    const x = en();
    return x.flows.listVersions(openFlowId(x));
  });
  get("/versions/:vid", (req) => {
    const x = en();
    return x.flows.getVersion(openFlowId(x), id(req.params.vid, "versionId"));
  });
  post("/versions", (req) => {
    const x = en();
    const b = body(req);
    if (!Array.isArray(b.flows)) throw new BadRequest("flows must be an array");
    return x.flows.createVersion(openFlowId(x), str(b.title, "title"), typeof b.description === "string" ? b.description : "", b.flows as api.Node[]);
  });

  get("/agents", async () => {
    const x = en();
    const pid = x.session.config().projectId;
    if (!pid) throw new BadRequest("no enebular project selected");
    const list = await api.listAgents(x.session.client(), pid);
    // Learn keys from agent logs first (TOFU), so an installed agent shows as "plugin" before any deploy.
    const seen = await Promise.all(
      list.map((a) =>
        x.keys.refresh(x.session, a.id).catch(() => {
          RED.log.warn(`[enebular] could not read the plugin key of agent ${a.id}`);
          return undefined;
        }),
      ),
    );
    const fid = openHere(x) ? x.session.config().openFlowId : undefined;
    // Forget handed-off records of agents that are gone. Only for the open flow: records are keyed by ids alone, so another
    // project's agents must not be mistaken for deleted ones.
    if (fid) x.handoff.pruneAgents(fid, new Set(list.map((a) => a.id)));
    const ov = fid ? x.vault.listOverrides(fid) : [];
    return list.map((a, i) => {
      const k = x.keys.get(a.id);
      const r = seen[i];
      const changed = !!(k && r?.keyChanged && r.publicKey === k.publicKey);
      return {
        ...a,
        hasPlugin: !!k,
        ...(k?.version ? { pluginVersion: k.version } : {}),
        overrides: ov.includes(a.id),
        ...(k ? { fingerprint: k.fingerprint } : {}),
        keyChanged: changed,
        ...(changed ? { newFingerprint: r!.newFingerprint } : {}),
      };
    });
  });

  // The agent reports another key than the pinned one (reinstalled, or its key file was replaced): after the user
  // compared both fingerprints, drop the pinned key so the next refresh pins the current one (TOFU again).
  post("/agents/:aid/forget-key", (req) => {
    jsonOnly(req);
    const aid = id(req.params.aid, "agentId");
    return { ok: true, removed: c().keys.forget(aid) };
  });

  post("/agents/:aid/overrides/fields", (req) => {
    const x = c();
    const aid = id(req.params.aid, "agentId");
    const b = body(req);
    if (!Array.isArray(b.nodes)) throw new BadRequest("nodes must be an array");
    const fid = openFlowHere(x);
    const cur = x.vault.getOverride(fid, aid);
    // Only the open enebular flow's nodes: the sidebar sends the editor's credential nodes, and the editor's whole flow set.
    const m = x.flows.membership(fid);
    const ofFlow = m && Array.isArray(b.flows) ? new Set(extractFlow((b.flows as unknown[]).filter((n): n is api.Node => isObj(n) && typeof n.id === "string" && typeof n.type === "string"), m).map((n) => n.id)) : undefined;
    const fields: { nodeId: string; nodeName: string; type: string; field: string; isPassword: boolean; set: boolean }[] = [];
    for (const n of b.nodes as unknown[]) {
      if (!isObj(n) || typeof n.id !== "string" || typeof n.type !== "string" || !isObj(n.defs)) throw new BadRequest("invalid node entry");
      if (ofFlow && !ofFlow.has(n.id)) continue;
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
    const fid = openFlowHere(x);
    const aid = id(req.params.aid, "agentId");
    if (!isObj(b.values)) throw new BadRequest("values must be {nodeId: {field: string|null}}");
    const merged: Creds = {};
    const cur = x.vault.getOverride(fid, aid);
    for (const [n, f] of Object.entries(cur)) merged[n] = { ...f };
    for (const [n, f] of Object.entries(b.values)) {
      if (!isObj(f) || !Object.values(f).every((v) => v === null || typeof v === "string")) throw new BadRequest("values must be {nodeId: {field: string|null}}");
      if (n === "__proto__" || n === "constructor" || n === "prototype") throw new BadRequest("invalid node id");
      const node = (merged[n] ??= {});
      for (const [k, v] of Object.entries(f)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") throw new BadRequest("invalid field name");
        if (v === null || v === "") delete node[k];
        else node[k] = v;
      }
      if (Object.keys(node).length === 0) delete merged[n];
    }
    x.vault.setOverride(fid, aid, merged);
    return { ok: true };
  });

  post("/deploy", (req) => {
    const x = en();
    const b = body(req);
    if (!Array.isArray(b.agentIds) || b.agentIds.length === 0) throw new BadRequest("agentIds must be a non-empty array");
    for (const a of b.agentIds) id(a, "agentId");
    return { jobId: x.deploy.start(openFlowHere(x), id(b.versionId, "versionId"), b.agentIds as string[]) };
  });
  // Deploys the current state: the flows last deployed in this Node-RED (read through the admin API with the caller's
  // Authorization, like /open), saved to enebular if needed, as the newest or a new version.
  post("/deploy-current", (req) => {
    jsonOnly(req);
    const x = en();
    const b = body(req);
    if (!Array.isArray(b.agentIds) || b.agentIds.length === 0) throw new BadRequest("agentIds must be a non-empty array");
    for (const a of b.agentIds) id(a, "agentId");
    if (b.packages !== undefined && !isObj(b.packages)) throw new BadRequest("packages must be an object");
    const pk = b.packages as Record<string, string> | undefined;
    const fid = openFlowHere(x);
    const authz = req.headers.authorization;
    const base = adminBase(RED);
    const prepare = async () => {
      const cur = await adminCall(base, "flows", "GET", authz, { "Node-RED-API-Version": "v1" });
      if (cur.status !== 200) throw new Error(`could not read the deployed flows (HTTP ${cur.status})`);
      let local: api.Node[];
      try { local = JSON.parse(cur.text) as api.Node[]; } catch { throw new Error("could not read the deployed flows"); }
      if (!Array.isArray(local)) throw new Error("could not read the deployed flows");
      return x.flows.ensureCurrentVersion(fid, local, pk, (nid) => RED.nodes.getCredentials(nid), undefined, b.force === true);
    };
    return { jobId: x.deploy.startCurrent(fid, b.agentIds as string[], prepare) };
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
  post("/agents/:aid/install", (req) => {
    const aid = id(req.params.aid, "agentId");
    jsonOnly(req);
    return { jobId: en().install.start(aid) };
  });
}
