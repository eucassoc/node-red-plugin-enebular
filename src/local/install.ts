import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createFileVersion, deleteAsset, deployFile, getAgent, getAgentDeploys, getAgentLogs, putAgentEnv, uploadFileAsset } from "../enebular/api";
import { isDeployDone, isDeployFailed } from "./deploy";
import type { SerialQueue } from "../ops/queue";
import { LOG_SKEW_MS, logsSince, parsePluginLines } from "./handoff";
import type { Session } from "./session";

const run = promisify(execFile);
const ID = /^[A-Za-z0-9_-]+$/;
// enebular rejects agent env names starting with "ENEBULAR_" (PUT env-variables answers HTTP 400, verified), hence NRPE_.
// NRPE_PLUGIN=1 always stays, so the env set sent to enebular is never empty.
const ENV_MARK = "NRPE_PLUGIN";
const ENV_RESTART = "NRPE_PLUGIN_RESTART";
const ASSET_NAME = "enebular-plugin-installer.sh";
const DEST_PATH = "enebular-plugin";
const MAX_TIME_S = 1800;
// 3 attempts in total (not 3 retries after the first try).
const DELETE_ATTEMPTS = 3;
const DELETE_RETRY_MS = 1000;
const MARKER = "__PAYLOAD__";

/** Packs this package with `npm pack` and appends the base64 tarball after the `__PAYLOAD__` line of installer/install.sh. */
export async function buildInstaller(pkgDir: string): Promise<Buffer> {
  const script = await readFile(join(pkgDir, "installer", "install.sh"));
  const tmp = await mkdtemp(join(tmpdir(), "enebular-pack-"));
  try {
    // --ignore-scripts: prepack (tsc) cannot run in an npm-installed copy (no typescript, no src/); dist/ is already built.
    const { stdout } = await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp], { cwd: pkgDir, maxBuffer: 16 * 1024 * 1024 });
    const filename = (JSON.parse(stdout) as { filename: string }[])[0]?.filename;
    if (!filename) throw new Error("npm pack produced no file");
    const tgz = await readFile(join(tmp, filename));
    const b64 = tgz.toString("base64").replace(/(.{76})/g, "$1\n");
    const sep = script.length && script[script.length - 1] === 0x0a ? "" : "\n";
    return Buffer.concat([script, Buffer.from(`${sep}${MARKER}\n${b64}\n`)]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export type InstallState = "uploading" | "deploying" | "waiting" | "restarting" | "done" | "failed";
export type InstallJob = { state: InstallState; detail?: string };
export type InstallOpts = {
  build?: () => Promise<Buffer>;
  pollMs?: number;
  installTimeoutMs?: number;
  pubkeyTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export class InstallService {
  private readonly jobs = new Map<string, InstallJob>();
  private readonly build: () => Promise<Buffer>;
  private readonly pollMs: number;
  private readonly installTimeoutMs: number;
  private readonly pubkeyTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly s: Session,
    private readonly q: SerialQueue,
    opts: InstallOpts = {},
  ) {
    this.build = opts.build ?? (() => buildInstaller(resolve(__dirname, "..", "..")));
    this.pollMs = opts.pollMs ?? 15_000;
    this.installTimeoutMs = opts.installTimeoutMs ?? 35 * 60_000;
    this.pubkeyTimeoutMs = opts.pubkeyTimeoutMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  job(id: string): InstallJob | undefined {
    return this.jobs.get(id);
  }

  start(agentId: string): string {
    if (typeof agentId !== "string" || !ID.test(agentId)) throw new Error(`invalid agentId: ${JSON.stringify(agentId)}`);
    const id = randomBytes(8).toString("hex");
    const job: InstallJob = { state: "uploading" };
    this.jobs.set(id, job);
    this.q.run(() => this.run(job, agentId)).catch((e) => {
      job.state = "failed";
      job.detail = e instanceof Error ? e.message : String(e);
    });
    return id;
  }

  private async run(job: InstallJob, agentId: string): Promise<void> {
    const pid = this.s.config().projectId;
    if (!pid) throw new Error("no project selected");
    const c = () => this.s.client();
    const startedAt = this.now();
    let outcome: { ok: boolean; detail?: string } = { ok: false, detail: "unknown" };

    const data = await this.build();
    job.state = "uploading";
    const { assetId } = await uploadFileAsset(c(), pid, {
      name: ASSET_NAME,
      data,
      destPath: DEST_PATH,
      exec: { args: "", maxTime: MAX_TIME_S },
    });
    try {
      outcome = await this.install(job, pid, agentId, assetId, startedAt);
    } catch (e) {
      outcome = { ok: false, detail: e instanceof Error ? e.message : String(e) };
    } finally {
      const deleted = await this.deleteWithRetry(pid, assetId);
      if (!deleted) outcome = { ok: false, detail: "installer asset could not be deleted" };
    }
    job.detail = outcome.detail;
    job.state = outcome.ok ? "done" : "failed";
  }

  private async install(job: InstallJob, pid: string, agentId: string, assetId: string, startedAt: number): Promise<{ ok: boolean; detail?: string }> {
    job.state = "deploying";
    const version = await createFileVersion(this.s.client(), pid, assetId, `installer ${new Date(startedAt).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`, "node-red-plugin-enebular installer");
    await deployFile(this.s.client(), pid, { assetId, assetVersionId: version.id, targetIds: [agentId] });

    job.state = "waiting";
    const deadline = startedAt + this.installTimeoutMs;
    let result: { ok: boolean; detail: string } | undefined;
    for (;;) {
      await this.sleep(this.pollMs);
      const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: startedAt - LOG_SKEW_MS, endTime: this.now() });
      result = parsePluginLines(logsSince(logs, startedAt - LOG_SKEW_MS)).install;
      if (!result) {
        // enebular's log pipeline can drop lines (verified: ~30 s lost during an install), so the file deploy's own
        // status is a second signal: the installer exits 0 only after install-ok, non-zero after install-fail.
        const dep = await getAgentDeploys(this.s.client(), pid, agentId);
        if (isDeployDone(dep, version.id, startedAt - LOG_SKEW_MS)) result = { ok: true, detail: "installed (deploy status; log line not received)" };
        else if (isDeployFailed(dep, version.id, startedAt - LOG_SKEW_MS)) result = { ok: false, detail: "installer failed (deploy status; log line not received)" };
      }
      if (result || this.now() >= deadline) break;
    }
    if (!result) return { ok: false, detail: "install timed out waiting for the agent" };
    if (!result.ok) return { ok: false, detail: result.detail };

    job.state = "restarting";
    const restartedAt = this.now();
    const marker = await this.triggerRestart(pid, agentId, restartedAt);
    let seen = false;
    let failure: unknown;
    try {
      const pkDeadline = restartedAt + this.pubkeyTimeoutMs;
      for (;;) {
        await this.sleep(this.pollMs);
        const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: restartedAt - LOG_SKEW_MS, endTime: this.now() });
        if (parsePluginLines(logsSince(logs, restartedAt - LOG_SKEW_MS)).pubkey) { seen = true; break; }
        if (this.now() >= pkDeadline) break;
      }
    } catch (e) {
      failure = e;
    }
    if (marker) {
      try {
        await this.clearRestartMarker(pid, agentId);
      } catch (e) {
        return { ok: false, detail: `could not remove ${ENV_RESTART}: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    if (failure) throw failure;
    return seen ? { ok: true, detail: result.detail } : { ok: false, detail: "agent did not report its public key after restart" };
  }

  /** Makes the agent restart Node-RED by changing its env set. Returns true if NRPE_PLUGIN_RESTART was added. */
  private async triggerRestart(pid: string, agentId: string, at: number): Promise<boolean> {
    const c = this.s.client();
    const env = (await getAgent(c, pid, agentId)).envVariables;
    if (env[ENV_MARK] === undefined) {
      await putAgentEnv(c, pid, agentId, { ...env, [ENV_MARK]: "1" });
      return false;
    }
    await putAgentEnv(c, pid, agentId, { ...env, [ENV_MARK]: "1", [ENV_RESTART]: String(at) });
    return true;
  }

  private async clearRestartMarker(pid: string, agentId: string): Promise<void> {
    let last: unknown;
    for (let i = 0; i < DELETE_ATTEMPTS; i++) {
      try {
        const c = this.s.client();
        const cur = (await getAgent(c, pid, agentId)).envVariables;
        const { [ENV_RESTART]: _drop, ...rest } = cur;
        await putAgentEnv(c, pid, agentId, { ...rest, [ENV_MARK]: "1" }); // never empty: the marker always stays
        return;
      } catch (e) {
        last = e;
        if (i < DELETE_ATTEMPTS - 1) await this.sleep(DELETE_RETRY_MS);
      }
    }
    throw last;
  }

  private async deleteWithRetry(pid: string, assetId: string): Promise<boolean> {
    for (let i = 0; i < DELETE_ATTEMPTS; i++) {
      try {
        await deleteAsset(this.s.client(), pid, assetId);
        return true;
      } catch {
        if (i < DELETE_ATTEMPTS - 1) await this.sleep(DELETE_RETRY_MS);
      }
    }
    return false;
  }
}
