import { randomBytes } from "node:crypto";
import { deleteAsset, getAgent, putAgentEnv } from "../enebular/api";
import { describeError, EnebularHttpError } from "../enebular/client";
import type { LocalStore } from "../store/files";
import type { Session } from "./session";

const FILE = "pending-cleanup.json";
// NRPE_PLUGIN=1 always stays, so the env set sent to enebular is never empty.
const ENV_MARK = "NRPE_PLUGIN";
const ID = /^[A-Za-z0-9_-]+$/;
const VAR = /^NRPE_PLUGIN_[A-Z]+$/;

/** An installer asset: assetId is unknown until the create call answered. */
export type AssetItem = { id: string; kind: "asset"; projectId: string; name: string; assetId?: string; at: string };
/** Env variables this plugin added to an agent (never NRPE_PLUGIN itself). */
export type EnvItem = { id: string; kind: "env"; projectId: string; agentId: string; vars: string[]; at: string };
export type PendingItem = AssetItem | EnvItem;
export type NewItem = Omit<AssetItem, "id" | "at"> | Omit<EnvItem, "id" | "at">;
export type SweepResult = { done: string[]; failed: string[] };

const gone = (e: unknown) => e instanceof EnebularHttpError && e.status === 404;

/**
 * Records enebular side effects that must be undone (installer asset, NRPE_PLUGIN_CRED, NRPE_PLUGIN_RESTART) in
 * .enebular/pending-cleanup.json BEFORE they happen, and clears each record after its cleanup succeeded. If the local
 * Node-RED stops mid-job, the next sweep finishes the cleanup. The file holds ids and variable names only (plain JSON).
 */
export class PendingCleanup {
  constructor(private readonly store: LocalStore) {}

  list(): PendingItem[] {
    const v = this.store.readJson<{ items?: PendingItem[] }>(FILE);
    return Array.isArray(v?.items) ? v.items : [];
  }
  private write(items: PendingItem[]): void {
    this.store.writeJson(FILE, { items });
  }

  add(item: NewItem): string {
    const id = randomBytes(6).toString("hex");
    this.write([...this.list(), { ...item, id, at: new Date().toISOString() } as PendingItem]);
    return id;
  }
  setAssetId(id: string, assetId: string): void {
    this.write(this.list().map((i) => (i.id === id && i.kind === "asset" ? { ...i, assetId } : i)));
  }
  remove(id: string | undefined): void {
    if (!id) return;
    const items = this.list();
    if (items.some((i) => i.id === id)) this.write(items.filter((i) => i.id !== id));
  }

  /** Undoes every recorded side effect. Must run through the shared queue (no job may be in flight). Failed items stay. */
  async sweep(s: Session): Promise<SweepResult> {
    const out: SweepResult = { done: [], failed: [] };
    for (const item of this.list()) {
      try {
        out.done.push(await this.undo(s, item));
        this.remove(item.id);
      } catch (e) {
        out.failed.push(`${describe(item)}: ${describeError(e)}`);
      }
    }
    return out;
  }

  private async undo(s: Session, item: PendingItem): Promise<string> {
    if (!ID.test(item.projectId)) return `dropped an invalid record (${item.kind})`;
    const c = s.client();
    if (item.kind === "asset") {
      if (!item.assetId || !ID.test(item.assetId)) {
        return `an installer upload was interrupted before enebular returned its asset id; check project ${item.projectId} for a file asset named ${item.name}`;
      }
      try {
        await deleteAsset(c, item.projectId, item.assetId);
      } catch (e) {
        if (!gone(e)) throw e;
        return `installer asset ${item.assetId} in project ${item.projectId} was already gone`;
      }
      return `deleted installer asset ${item.assetId} in project ${item.projectId}`;
    }
    if (!ID.test(item.agentId)) return "dropped an invalid record (env)";
    const vars = (item.vars ?? []).filter((v) => VAR.test(v));
    let env: Record<string, string>;
    try {
      env = (await getAgent(c, item.projectId, item.agentId)).envVariables;
    } catch (e) {
      if (!gone(e)) throw e;
      return `agent ${item.agentId} no longer exists`;
    }
    const present = vars.filter((v) => Object.prototype.hasOwnProperty.call(env, v));
    if (!present.length) return `agent ${item.agentId} had no ${vars.join(", ")} left`;
    const rest = Object.fromEntries(Object.entries(env).filter(([k]) => !present.includes(k)));
    await putAgentEnv(c, item.projectId, item.agentId, { ...rest, [ENV_MARK]: "1" });
    return `removed ${present.join(", ")} from agent ${item.agentId}`;
  }
}

function describe(i: PendingItem): string {
  return i.kind === "asset" ? `installer asset ${i.assetId ?? "(id unknown)"} in project ${i.projectId}` : `${i.vars.join(", ")} on agent ${i.agentId}`;
}
