import { LocalStore } from "./files";

export type Creds = Record<string /* nodeId */, Record<string, unknown>>;
export type AppConfig = {
  email?: string;
  password?: string;
  projectId?: string;
  openFlowId?: string;
  /** The project the open flow belongs to (kept when another project is selected); missing before 0.1.2. */
  openFlowProjectId?: string;
  openFlowProjectTitle?: string;
  openFlowTitle?: string;
};

const ID = /^[A-Za-z0-9_-]+$/;
function id(kind: string, v: string): string {
  if (typeof v !== "string" || !ID.test(v)) throw new Error(`invalid ${kind}: ${JSON.stringify(v)}`);
  return v;
}

const UNSAFE = new Set(["__proto__", "constructor", "prototype"]);

export class Vault {
  constructor(private readonly store: LocalStore) {}

  getShared(flowId: string): Creds {
    return this.store.readJson<Creds>(`credentials/${id("flowId", flowId)}.json`) ?? {};
  }
  setShared(flowId: string, c: Creds): void {
    this.store.writeJson(`credentials/${id("flowId", flowId)}.json`, c);
  }
  getOverride(flowId: string, agentId: string): Creds {
    return this.store.readJson<Creds>(`credentials/${id("flowId", flowId)}/agents/${id("agentId", agentId)}.json`) ?? {};
  }
  setOverride(flowId: string, agentId: string, c: Creds): void {
    this.store.writeJson(`credentials/${id("flowId", flowId)}/agents/${id("agentId", agentId)}.json`, c);
  }
  listOverrides(flowId: string): string[] {
    return this.store
      .list(`credentials/${id("flowId", flowId)}/agents`)
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(0, -5))
      .filter((a) => ID.test(a));
  }
  /** Drops everything kept for a flow (shared creds and every device's values): used when the flow is deleted on enebular. */
  forgetFlow(flowId: string): void {
    const f = id("flowId", flowId);
    for (const a of this.listOverrides(f)) this.store.remove(`credentials/${f}/agents/${a}.json`);
    this.store.remove(`credentials/${f}.json`);
  }
  /** Shared creds with per-field overrides; an empty-string override means "no override". */
  resolveFor(flowId: string, agentId: string): Creds {
    const out: Creds = {};
    const shared = this.getShared(flowId);
    for (const [n, f] of Object.entries(shared)) {
      if (UNSAFE.has(n)) continue;
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(f ?? {})) if (!UNSAFE.has(k)) o[k] = v;
      out[n] = o;
    }
    for (const [n, f] of Object.entries(this.getOverride(flowId, agentId))) {
      if (UNSAFE.has(n)) continue;
      for (const [k, v] of Object.entries(f ?? {})) {
        if (UNSAFE.has(k)) continue;
        if (v === "" || v === undefined || v === null) continue;
        (out[n] ??= {})[k] = v;
      }
    }
    return out;
  }
}
