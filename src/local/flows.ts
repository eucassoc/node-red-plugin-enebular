import * as api from "../enebular/api";
import type { Node } from "../enebular/api";
import { describeError } from "../enebular/client";
import { isDeepStrictEqual } from "node:util";
import { flowHash, sameFlow } from "../flow/sanitize";
import { extractFlow, membershipOf, tabsGone, type Membership } from "../flow/extract";
import type { LocalStore } from "../store/files";
import type { SerialQueue } from "../ops/queue";
import type { Vault, Creds } from "../store/vault";
import type { Session } from "./session";

export const VERSION_DESCRIPTION = "deployed from Node-RED (@eucassoc/node-red-plugin-enebular)";
const p2 = (n: number) => String(n).padStart(2, "0");
/** "Node-RED YYYY-MM-DD HH:mm" in local time (25 characters, within enebular's 30). */
export function versionTitle(d: Date): string {
  return `Node-RED ${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** The enebular flow was changed by someone else since this editor last opened or saved it. */
export class ConflictError extends Error {
  constructor() {
    super("conflict");
    this.name = "ConflictError";
  }
}
const BASELINES = "baselines.json";
/** flowId -> the flow's tabs and tab-less nodes in this editor (see Membership; ids only, no secrets). */
const MEMBERS = "flow-tabs.json";

/** The open enebular flow's tabs were all deleted from the editor: there is nothing of it left to save. */
export class TabsGoneError extends Error {
  constructor() {
    super("the enebular flow's tabs are not in this editor");
    this.name = "TabsGoneError";
  }
}

export class FlowService {
  constructor(
    private readonly s: Session,
    private readonly v: Vault,
    private readonly q: SerialQueue,
    /** Plain store for baselines.json (flowId -> hash of the remote flow as last opened/saved here; no secrets). */
    private readonly plain?: LocalStore,
    private readonly warn: (msg: string) => void = () => {},
  ) {}

  private memo: Record<string, string> = {};
  private baselines(): Record<string, string> {
    return this.plain ? (this.plain.readJson<Record<string, string>>(BASELINES) ?? {}) : this.memo;
  }
  baseline(fid: string): string | undefined {
    const b = this.baselines();
    return Object.prototype.hasOwnProperty.call(b, fid) ? b[fid] : undefined;
  }
  /** Remembers `flow` (as it is on enebular now) as what this editor is based on. */
  setBaseline(fid: string, flow: Node[]): void {
    const b = { ...this.baselines(), [fid]: flowHash(flow) };
    if (this.plain) this.plain.writeJson(BASELINES, b); else this.memo = b;
  }

  private memberMemo: Record<string, Membership> = {};
  private members(): Record<string, Membership> {
    return this.plain ? (this.plain.readJson<Record<string, Membership>>(MEMBERS) ?? {}) : this.memberMemo;
  }
  /** Which tabs of the editor are this enebular flow, as recorded when it was opened or last saved here. */
  membership(fid: string): Membership | undefined {
    const m = this.members();
    return Object.prototype.hasOwnProperty.call(m, fid) ? m[fid] : undefined;
  }
  setMembership(fid: string, m: Membership): void {
    const all = { ...this.members(), [fid]: { tabs: [...m.tabs], extras: [...m.extras] } };
    if (this.plain) this.plain.writeJson(MEMBERS, all); else this.memberMemo = all;
  }
  /**
   * The part of the editor's flows (`all`) that is the enebular flow `fid`. Without a record (an editor opened by 0.1.1,
   * where the whole editor was the flow) the tabs enebular has for it are used, or, if it has none, the whole editor.
   */
  pick(fid: string, all: Node[], remote: Node[]): Node[] {
    const rec = this.membership(fid);
    const m = rec ?? (remote.some((n) => n.type === "tab") ? membershipOf(remote) : undefined);
    if (!m) return all;
    if (tabsGone(all, m)) throw new TabsGoneError();
    return extractFlow(all, m);
  }

  /** Forgets the flow's baseline and tabs (the flow was deleted on enebular). */
  forgetFlow(fid: string): void {
    const { [fid]: _m, ...members } = this.members();
    const { [fid]: _b, ...bases } = this.baselines();
    if (this.plain) { this.plain.writeJson(MEMBERS, members); this.plain.writeJson(BASELINES, bases); }
    else { this.memberMemo = members; this.memo = bases; }
  }

  /** The project of flow `fid` (the open flow keeps its own project when another one is selected). */
  private pid(fid: string): string {
    const p = this.s.projectOf(fid);
    if (!p) throw new Error("no enebular project selected");
    return p;
  }

  async openPayload(fid: string): Promise<{ flows: Node[]; warnings: string[] }> {
    const r = await api.getFlow(this.s.client(), this.pid(fid), fid);
    const shared = this.v.getShared(fid);
    const flows = r.flow.map((n) => (Object.prototype.hasOwnProperty.call(shared, n.id) ? { ...n, credentials: shared[n.id] } : n));
    const warnings = r.credentialIds.length > 0 ? ["enebular-side credentials are not carried over"] : [];
    return { flows, warnings };
  }

  /** Saves the enebular flow's part of the editor's flows (`all`); the user's other flows are never sent. */
  save(
    fid: string,
    all: Node[],
    packages: Record<string, string>,
    credsOf: (id: string) => Record<string, unknown> | undefined,
    force = false,
  ): Promise<void> {
    return this.q.run(async () => {
      const remote = await api.getFlow(this.s.client(), this.pid(fid), fid);
      const flows = this.pick(fid, all, remote.flow);
      await this.saveNow(fid, flows, packages, credsOf, force, remote);
    });
  }

  /** The save itself, for callers already running inside the queue. */
  private async saveNow(
    fid: string,
    flows: Node[],
    packages: Record<string, string>,
    credsOf: (id: string) => Record<string, unknown> | undefined,
    force = false,
    known?: { flow: Node[] },
  ): Promise<void> {
    // Conflict check before every PUT: someone else changed the enebular flow since our baseline, and it is not what we save anyway.
    const remote = known ?? (await api.getFlow(this.s.client(), this.pid(fid), fid));
    const base = this.baseline(fid);
    if (!force) {
      if (base === undefined) {
        this.warn(`no baseline for flow ${fid}: the current enebular flow was taken as the baseline without a conflict check`);
        this.notices.push("baseline-adopted");
        this.setBaseline(fid, remote.flow);
      } else if (flowHash(remote.flow) !== base) {
        if (!sameFlow(remote.flow, flows)) throw new ConflictError();
        this.setBaseline(fid, remote.flow); // someone made the identical change: nothing to lose
      }
    }
    // Ordering: remote PUT first, then local creds, so a failed PUT leaves the vault untouched.
    await api.putFlowSource(this.s.client(), this.pid(fid), fid, { flow: flows, packages });
    this.setBaseline(fid, flows);
    this.setMembership(fid, membershipOf(flows));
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
    /** The flows deployed in this Node-RED (the whole editor: the enebular flow's part is picked out here). */
    all: Node[],
    /** The editor's packages; undefined = not provided (a packages difference then never triggers a re-save). */
    packages: Record<string, string> | undefined,
    credsOf: (id: string) => Record<string, unknown> | undefined,
    now: Date = new Date(),
    force = false,
  ): Promise<{ versionId: string; created: boolean }> {
    const c = this.s.client();
    const pid = this.pid(fid);
    // The version list is read first (all pages), so the window between the remote check and the decision is short.
    const versions = await api.listAllVersions(c, pid, fid);
    const remote = await api.getFlow(c, pid, fid);
    const local = this.pick(fid, all, remote.flow);
    const pkgSame = (other: unknown) => packages === undefined || isDeepStrictEqual(other ?? {}, packages);
    if (!sameFlow(remote.flow, local) || !pkgSame(remote.packages)) {
      try {
        await this.saveNow(fid, local, packages ?? remote.packages ?? {}, credsOf, force, remote);
      } catch (e) {
        if (e instanceof ConflictError) throw e;
        throw new Error(`could not save the flow to enebular: ${describeError(e)}`);
      }
    } else {
      this.setBaseline(fid, remote.flow);
      this.syncCreds(fid, local, credsOf);
    }
    const rank = (v: api.VersionItem) => [Date.parse(String(v.createdAt ?? "")) || 0, Number(v.version) || 0];
    const newest = [...versions].sort((a, b) => rank(b)[0] - rank(a)[0] || rank(b)[1] - rank(a)[1])[0];
    if (newest && Array.isArray(newest.sourceCode?.flow) && sameFlow(newest.sourceCode!.flow as Node[], local) && pkgSame(newest.sourceCode?.packages)) {
      return { versionId: newest.id, created: false };
    }
    const r = await api.createVersion(c, pid, fid, versionTitle(now), VERSION_DESCRIPTION);
    // Someone may have saved between our check and the version snapshot: the new version must be what we meant to deploy.
    // (the response's own sourceCode when it has one, else the version looked up in the list; there is no verified call
    // to update a version's description, so a mismatching version is simply left unused)
    const madeFlow = Array.isArray(r.sourceCode?.flow) ? (r.sourceCode!.flow as Node[]) : (await api.getVersion(c, pid, fid, r.id)).flow;
    if (!sameFlow(madeFlow, local)) throw new ConflictError();
    return { versionId: r.id, created: true };
  }

  /** One-time notices for the sidebar (e.g. a baseline was adopted without a check). */
  takeNotices(): string[] {
    const n = this.notices;
    this.notices = [];
    return n;
  }
  private notices: string[] = [];

  listVersions(fid: string) {
    return api.listVersions(this.s.client(), this.pid(fid), fid);
  }
  getVersion(fid: string, vid: string) {
    return api.getVersion(this.s.client(), this.pid(fid), fid, vid);
  }

  createVersion(fid: string, title: string, description: string, all: Node[]): Promise<{ id: string }> {
    return this.q.run(async () => {
      const c = this.s.client();
      const pid = this.pid(fid);
      const remote = await api.getFlow(c, pid, fid);
      if (!sameFlow(remote.flow, this.pick(fid, all, remote.flow))) throw new Error("enebular flow differs from local; save first");
      return api.createVersion(c, pid, fid, title, description);
    });
  }
}
