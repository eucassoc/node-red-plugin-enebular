import { randomBytes } from "node:crypto";
import { deployFlow, getAgentDeploys } from "../enebular/api";
import { describeError } from "../enebular/client";
import type { SerialQueue } from "../ops/queue";
import type { Handoff } from "./handoff";
import type { Session } from "./session";

export type AgentJobState = { deploy: string; cred: string };
export type Job = {
  state: "preparing" | "deploying" | "handoff" | "done" | "incomplete" | "failed";
  perAgent: Record<string, AgentJobState>;
  /** Version that is being deployed (set once known). */
  versionId?: string;
  /** deploy-current: a new version was created for this job (false: the newest one was reused). */
  versionCreated?: boolean;
  /** Some environments timed out and their ack is still being looked for in later log reads. */
  recheckPending?: boolean;
  /** Why the job failed before or during the deploy (method, path and status only for enebular HTTP errors). */
  error?: string;
};
/** What deploy-current needs before the deploy: bring enebular up to date and name the version to deploy. */
export type PrepareResult = { versionId: string; created: boolean };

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

/** How long a finished job (without pending rechecks) stays available for the UI. */
export const JOB_RETENTION_MS = 30 * 60_000;

export type DeployOpts = {
  /** Period of the background sweep that evicts old jobs (default 5 min; the timer is unref'd). */
  sweepMs?: number;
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
    const sweep = setInterval(() => this.evict(), opts.sweepMs ?? 5 * 60_000) as unknown as { unref?: () => void };
    sweep.unref?.();
  }

  private readonly pendingRechecks = new WeakMap<Job, number>();
  private readonly endedAt = new WeakMap<Job, number>();
  /** The state implied by the per-environment states. "superseded" and "timeout" both mean not confirmed. */
  private computeState(job: Job): Job["state"] {
    const ok = (c: string) => c === "acked" || c === "acked-late" || c === "none";
    const per = Object.values(job.perAgent);
    const bad = per.some((p) => p.deploy !== "done" || p.cred === "skipped" || p.cred.startsWith("error"));
    return bad ? "failed" : per.every((p) => ok(p.cred)) ? "done" : "incomplete";
  }
  private finished(job: Job): boolean {
    return job.state === "done" || job.state === "incomplete" || job.state === "failed";
  }
  /** Once a job is over and nothing is being rechecked, it starts its retention period. */
  private markEnded(job: Job): void {
    if (this.finished(job) && !job.recheckPending && !this.endedAt.has(job)) this.endedAt.set(job, this.now());
  }
  private recheckEnded(job: Job): void {
    const n = Math.max(0, (this.pendingRechecks.get(job) ?? 1) - 1);
    this.pendingRechecks.set(job, n);
    if (n === 0) job.recheckPending = false;
    this.markEnded(job);
    if (job.error || !this.finished(job)) { return; } // not past the first pass yet: the loop's end derives the state
    job.state = this.computeState(job);
    this.markEnded(job);
  }
  /** Drops finished jobs without pending rechecks that ended more than JOB_RETENTION_MS ago. */
  private evict(): void {
    const t = this.now();
    for (const [id, job] of this.jobs) {
      const at = this.endedAt.get(job);
      if (at !== undefined && !job.recheckPending && t - at > JOB_RETENTION_MS) this.jobs.delete(id);
    }
  }

  job(jobId: string): Job | undefined {
    this.evict();
    return this.jobs.get(jobId);
  }

  start(fid: string, versionId: string, agentIds: string[]): string {
    return this.begin(fid, agentIds, "deploying", async () => ({ versionId, created: false }));
  }

  /** Deploys the current state: `prepare` runs first inside the queue (it must not use the queue itself). */
  startCurrent(fid: string, agentIds: string[], prepare: () => Promise<PrepareResult>): string {
    return this.begin(fid, agentIds, "preparing", prepare);
  }

  private begin(fid: string, agentIds: string[], state: Job["state"], prepare: () => Promise<PrepareResult>): string {
    for (const a of agentIds) if (typeof a !== "string" || !/^[A-Za-z0-9_-]+$/.test(a)) throw new Error(`invalid agentId: ${JSON.stringify(a)}`);
    const jobId = randomBytes(8).toString("hex");
    const job: Job = {
      state,
      perAgent: Object.fromEntries(agentIds.map((a) => [a, { deploy: "pending", cred: "pending" }])),
    };
    this.evict();
    this.jobs.set(jobId, job);
    this.q.run(() => this.run(job, fid, prepare, agentIds)).catch(() => { job.state = "failed"; this.markEnded(job); });
    return jobId;
  }

  private async run(job: Job, fid: string, prepare: () => Promise<PrepareResult>, agentIds: string[]): Promise<void> {
    try {
      const prepared = await prepare();
      const versionId = prepared.versionId;
      job.versionId = versionId;
      job.versionCreated = prepared.created;
      job.state = "deploying";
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
      for (const a of agentIds) {
        const st = job.perAgent[a];
        if (st.deploy !== "done") { st.cred = "skipped"; continue; }
        try {
          // Nothing to hand over (and nothing handed over before that must be cleared): no env change, no restart, no wait.
          // After a non-empty handoff, an empty bundle is sent once to clear the device.
          if (!this.handoff.hasCreds(fid, a) && !this.handoff.wasHandedOff(fid, a)) { st.cred = "none"; continue; }
          st.cred = "sending";
          // A late outcome can arrive before send() has returned (instant sleeps in tests): keep it and apply it afterwards.
          let late: "acked-late" | "superseded" | undefined;
          let applied = false;
          const outcome = (v: "acked-late" | "superseded" | undefined) => { late = v; if (applied && v) st.cred = v; this.recheckEnded(job); };
          const res = await this.handoff.send(fid, a, {
            onScheduled: () => { this.pendingRechecks.set(job, (this.pendingRechecks.get(job) ?? 0) + 1); job.recheckPending = true; },
            onLate: () => outcome("acked-late"),
            onGiveUp: () => outcome(undefined),
            onSuperseded: () => outcome("superseded"),
          });
          st.cred = late && res === "timeout" ? late : res;
          applied = true;
        } catch (e) {
          st.cred = `error: ${describeError(e)}`;
        }
      }
      // Always derived from the per-environment states (a late ack may already have landed while the loop was still running).
      job.state = this.computeState(job);
      job.recheckPending = (this.pendingRechecks.get(job) ?? 0) > 0;
      this.markEnded(job);
    } catch (e) {
      job.error = describeError(e);
      for (const st of Object.values(job.perAgent)) {
        if (st.deploy === "pending") st.deploy = "failed";
        if (st.cred === "pending") st.cred = "skipped";
      }
      job.state = "failed";
      this.markEnded(job);
    }
  }
}
