import { LocalStore } from "./files";

export type Creds = Record<string /* nodeId */, Record<string, unknown>>;
export type AppConfig = {
  email?: string;
  password?: string;
  projectId?: string;
  openFlowId?: string;
  openFlowTitle?: string;
};

const ID = /^[A-Za-z0-9_-]+$/;
function id(kind: string, v: string): string {
  if (typeof v !== "string" || !ID.test(v)) throw new Error(`invalid ${kind}: ${JSON.stringify(v)}`);
  return v;
}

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
  /** Shared creds with per-field overrides; an empty-string override means "no override". */
  resolveFor(flowId: string, agentId: string): Creds {
    const out: Creds = {};
    const shared = this.getShared(flowId);
    for (const [n, f] of Object.entries(shared)) out[n] = { ...f };
    for (const [n, f] of Object.entries(this.getOverride(flowId, agentId))) {
      for (const [k, v] of Object.entries(f)) {
        if (v === "" || v === undefined || v === null) continue;
        (out[n] ??= {})[k] = v;
      }
    }
    return out;
  }
}
