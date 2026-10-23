import { randomBytes } from "node:crypto";
import { deployFlow, getAgentDeploys } from "../enebular/api";
import { describeError } from "../enebular/client";
import type { SerialQueue } from "../ops/queue";
import type { Handoff } from "./handoff";
import type { Session } from "./session";

export type AgentJobState = { deploy: string; cred: string };
export type Job = {
  state: "deploying" | "handoff" | "done" | "incomplete" | "failed";
  perAgent: Record<string, AgentJobState>;
};

// GET .../agent/:aid/deploys returns { deploys: [{ id, assetVersionId, status, actionType, createdAt, updateTs, ... }] }
// (verified). A finished deploy has status "deployed"; a failed one "deployFail" (verified on a file deploy whose exec
// exited non-zero, after the agent's own 3 attempts); enebular's API sheet also shows "fail".
// The same version can be deployed more than once, so only entries created at or after `sinceMs` count,
// and the newest of them decides.
const DONE = new Set(["deployed"]);
const FAILED = new Set(["fail", "failed", "deployfail"]);

function entryFor(res: unknown, versionId: string, sinceMs: number): { status: string } | undefined {
  const r = res as { deploys?: unknown } | null;
  const list = Array.isArray(r?.deploys) ? r.deploys : [];
  let best: { status: string; at: number } | undefined;
  for (const e of list as Record<string, any>[]) {
    if (e?.assetVersionId !== versionId) continue;
    const at = Date.parse(String(e.createdAt ?? ""));
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (!best || at > best.at) best = { status: String(e.status ?? "").toLowerCase(), at };
  }
  return best;
}
export function isDeployDone(res: unknown, versionId: string, sinceMs = 0): boolean {
  const e = entryFor(res, versionId, sinceMs);
  return !!e && DONE.has(e.status);
}
export function isDeployFailed(res: unknown, versionId: string, sinceMs = 0): boolean {
  const e = entryFor(res, versionId, sinceMs);
  return !!e && FAILED.has(e.status);
}

// enebular's clock and ours differ a little; accept deploy records slightly older than our request.
const CLOCK_SLACK_MS = 60_000;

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
      const since = this.now() - CLOCK_SLACK_MS;
      await deployFlow(this.s.client(), pid, { assetId: fid, assetVersionId: versionId, targetIds: agentIds });
      const deadline = this.now() + this.timeoutMs;
      const waiting = new Set(agentIds);
      while (waiting.size) {
        for (const a of [...waiting]) {
          const res = await getAgentDeploys(this.s.client(), pid, a);
          if (isDeployDone(res, versionId, since)) { job.perAgent[a].deploy = "done"; waiting.delete(a); }
          else if (isDeployFailed(res, versionId, since)) { job.perAgent[a].deploy = "failed"; waiting.delete(a); }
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
          // Nothing to hand over: no env change, no restart, no wait.
          if (!this.handoff.hasCreds(fid, a)) { st.cred = "none"; continue; }
          st.cred = "sending";
          st.cred = await this.handoff.send(fid, a);
          if (st.cred !== "acked") incomplete = true;
        } catch (e) {
          st.cred = `error: ${describeError(e)}`;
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
