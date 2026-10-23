import * as api from "../enebular/api";
import type { Node } from "../enebular/api";
import { describeError } from "../enebular/client";
import { sameFlow } from "../flow/sanitize";
import type { SerialQueue } from "../ops/queue";
import type { Vault, Creds } from "../store/vault";
import type { Session } from "./session";

export const VERSION_DESCRIPTION = "deployed from Node-RED (node-red-plugin-enebular)";
const p2 = (n: number) => String(n).padStart(2, "0");
/** "Node-RED YYYY-MM-DD HH:mm" in local time (25 characters, within enebular's 30). */
export function versionTitle(d: Date): string {
  return `Node-RED ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export class FlowService {
  constructor(
    private readonly s: Session,
    private readonly v: Vault,
    private readonly q: SerialQueue,
  ) {}

  private pid(): string {
    const p = this.s.config().projectId;
    if (!p) throw new Error("no enebular project selected");
    return p;
  }

  async openPayload(fid: string): Promise<{ flows: Node[]; warnings: string[] }> {
    const r = await api.getFlow(this.s.client(), this.pid(), fid);
    const shared = this.v.getShared(fid);
    const flows = r.flow.map((n) => (Object.prototype.hasOwnProperty.call(shared, n.id) ? { ...n, credentials: shared[n.id] } : n));
    const warnings = r.credentialIds.length > 0 ? ["enebular-side credentials are not carried over"] : [];
    return { flows, warnings };
  }

  save(
    fid: string,
    flows: Node[],
    packages: Record<string, string>,
    credsOf: (id: string) => Record<string, unknown> | undefined,
  ): Promise<void> {
    return this.q.run(() => this.saveNow(fid, flows, packages, credsOf));
  }

  /** The save itself, for callers already running inside the queue. */
  private async saveNow(
    fid: string,
    flows: Node[],
    packages: Record<string, string>,
    credsOf: (id: string) => Record<string, unknown> | undefined,
  ): Promise<void> {
    // Ordering: remote PUT first, then local creds, so a failed PUT leaves the vault untouched.
    await api.putFlowSource(this.s.client(), this.pid(), fid, { flow: flows, packages });
    this.syncCreds(fid, flows, credsOf);
  }
  private syncCreds(fid: string, flows: Node[], credsOf: (id: string) => Record<string, unknown> | undefined): void {
    const creds: Creds = {};
    for (const n of flows) {
      const c = credsOf(n.id);
      if (c && Object.keys(c).length > 0) creds[n.id] = c;
    }
    this.v.setShared(fid, creds);
  }

  /**
   * deploy-current, step 1+2. Runs inside the queue (do not call from outside it).
   * (1) enebular's source must equal the flows last deployed in Node-RED: if the last save failed or never happened, save again.
   * (2) reuse the newest version if its flow is the same, otherwise create "Node-RED YYYY-MM-DD HH:mm" (local time).
   * Local credentials are always refreshed from the runtime, since a credential-only change does not alter the flow.
   */
  async ensureCurrentVersion(
    fid: string,
    local: Node[],
    packages: Record<string, string>,
    credsOf: (id: string) => Record<string, unknown> | undefined,
    now: Date = new Date(),
  ): Promise<{ versionId: string; created: boolean }> {
    const c = this.s.client();
    const pid = this.pid();
    const remote = await api.getFlow(c, pid, fid);
    if (!sameFlow(remote.flow, local)) {
      try {
        await this.saveNow(fid, local, packages, credsOf);
      } catch (e) {
        throw new Error(`could not save the flow to enebular: ${describeError(e)}`);
      }
    } else {
      this.syncCreds(fid, local, credsOf);
    }
    const versions = await api.listAllVersions(c, pid, fid);
    const rank = (v: api.VersionItem) => [Date.parse(String(v.createdAt ?? "")) || 0, Number(v.version) || 0];
    const newest = [...versions].sort((a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1])[0];
    if (newest && Array.isArray(newest.sourceCode?.flow) && sameFlow(newest.sourceCode!.flow as Node[], local)) {
      return { versionId: newest.id, created: false };
    }
    const r = await api.createVersion(c, pid, fid, versionTitle(now), VERSION_DESCRIPTION);
    return { versionId: r.id, created: true };
  }

  listVersions(fid: string) {
    return api.listVersions(this.s.client(), this.pid(), fid);
  }
  getVersion(fid: string, vid: string) {
    return api.getVersion(this.s.client(), this.pid(), fid, vid);
  }

  createVersion(fid: string, title: string, description: string, localFlows: Node[]): Promise<{ id: string }> {
    return this.q.run(async () => {
      const c = this.s.client();
      const pid = this.pid();
      const remote = await api.getFlow(c, pid, fid);
      if (!sameFlow(remote.flow, localFlows)) throw new Error("enebular flow differs from local; save first");
      return api.createVersion(c, pid, fid, title, description);
    });
  }
}
