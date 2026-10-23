import * as api from "../enebular/api";
import type { Node } from "../enebular/api";
import { sameFlow } from "../flow/sanitize";
import type { SerialQueue } from "../ops/queue";
import type { Vault, Creds } from "../store/vault";
import type { Session } from "./session";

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
    return this.q.run(async () => {
      // Ordering: remote PUT first, then local creds, so a failed PUT leaves the vault untouched.
      await api.putFlowSource(this.s.client(), this.pid(), fid, { flow: flows, packages });
      const creds: Creds = {};
      for (const n of flows) {
        const c = credsOf(n.id);
        if (c && Object.keys(c).length > 0) creds[n.id] = c;
      }
      this.v.setShared(fid, creds);
    });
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
