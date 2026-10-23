import { randomBytes } from "node:crypto";
import { deployFlow, getAgentDeploys } from "../enebular/api";
import type { SerialQueue } from "../ops/queue";
import type { Handoff } from "./handoff";
import type { Session } from "./session";

export type AgentJobState = { deploy: string; cred: string };
export type Job = {
  state: "deploying" | "handoff" | "done" | "incomplete" | "failed";
  perAgent: Record<string, AgentJobState>;
};

// UNVERIFIED: confirm in Task 10. Assumed shape of GET .../:aid/deploys: an array (or { items: [...] })
// of entries { assetVersionId: string, status: string }. The entry for our version decides.
const DONE = new Set(["succeeded", "success", "completed", "done", "deployed"]);
const FAILED = new Set(["failed", "failure", "error", "errored"]);

function entryFor(res: unknown, versionId: string): { status: string } | undefined {
  const list = Array.isArray(res) ? res : ((res as { items?: unknown[] } | null)?.items ?? []);
  if (!Array.isArray(list)) return undefined;
  for (const e of list as Record<string, any>[]) {
    const v = e?.assetVersionId ?? e?.assetVersion?.id;
    if (v === versionId) return { status: String(e.status ?? "").toLowerCase() };
  }
  return undefined;
}
// UNVERIFIED: confirm in Task 10
export function isDeployDone(res: unknown, versionId: string): boolean {
  const e = entryFor(res, versionId);
  return !!e && DONE.has(e.status);
}
// UNVERIFIED: confirm in Task 10
export function isDeployFailed(res: unknown, versionId: string): boolean {
  const e = entryFor(res, versionId);
  return !!e && FAILED.has(e.status);
}

export type DeployOpts = {
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class DeployService {
  private readonly jobs = new Map<string, Job>();
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly s: Session,
    private readonly q: SerialQueue,
    private readonly handoff: Handoff,
    opts: DeployOpts = {},
  ) {
    this.pollMs = opts.pollMs ?? 5_000;
    this.timeoutMs = opts.timeoutMs ?? 600_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  job(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  start(fid: string, versionId: string, agentIds: string[]): string {
    for (const a of agentIds) if (typeof a !== "string" || !/^[A-Za-z0-9_-]+$/.test(a)) throw new Error(`invalid agentId: ${JSON.stringify(a)}`);
    const jobId = randomBytes(8).toString("hex");
    const job: Job = {
      state: "deploying",
      perAgent: Object.fromEntries(agentIds.map((a) => [a, { deploy: "pending", cred: "pending" }])),
    };
    this.jobs.set(jobId, job);
    this.q.run(() => this.run(job, fid, versionId, agentIds)).catch(() => { job.state = "failed"; });
    return jobId;
  }

  private async run(job: Job, fid: string, versionId: string, agentIds: string[]): Promise<void> {
    try {
      const pid = this.s.config().projectId;
      if (!pid) throw new Error("no project selected");
      await deployFlow(this.s.client(), pid, { assetId: fid, assetVersionId: versionId, targetIds: agentIds });
      const deadline = this.now() + this.timeoutMs;
      const waiting = new Set(agentIds);
      while (waiting.size) {
        for (const a of [...waiting]) {
          const res = await getAgentDeploys(this.s.client(), pid, a);
          if (isDeployDone(res, versionId)) { job.perAgent[a].deploy = "done"; waiting.delete(a); }
          else if (isDeployFailed(res, versionId)) { job.perAgent[a].deploy = "failed"; waiting.delete(a); }
        }
        if (!waiting.size) break;
        if (this.now() >= deadline) {
          for (const a of waiting) job.perAgent[a].deploy = "timeout";
          break;
        }
        await this.sleep(this.pollMs);
      }
      job.state = "handoff";
      let bad = false;
      let incomplete = false;
      for (const a of agentIds) {
        const st = job.perAgent[a];
        if (st.deploy !== "done") { st.cred = "skipped"; bad = true; continue; }
        try {
          st.cred = await this.handoff.send(fid, a);
          if (st.cred !== "acked") incomplete = true;
        } catch (e) {
          st.cred = `error: ${e instanceof Error ? e.message : String(e)}`;
          bad = true;
        }
      }
      job.state = bad ? "failed" : incomplete ? "incomplete" : "done";
    } catch (e) {
      for (const st of Object.values(job.perAgent)) {
        if (st.deploy === "pending") st.deploy = "failed";
        if (st.cred === "pending") st.cred = "skipped";
      }
      job.state = "failed";
    }
  }
}
