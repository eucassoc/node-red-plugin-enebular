import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createFileVersion, deleteAsset, deployFile, getAgent, getAgentDeploys, getAgentLogs, LOG_MAX_PAGES, putAgentEnv, uploadFileAsset } from "../enebular/api";
import { describeError } from "../enebular/client";
import { isDeployDone, isDeployFailed } from "./deploy";
import type { SerialQueue } from "../ops/queue";
import type { PendingCleanup } from "./cleanup";
import { LOG_SKEW_MS, logsSince, parsePluginLines, type Warn } from "./handoff";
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

export type NpmCommand = { file: string; args: string[]; shell: boolean };
export type NpmLookup = { execPath?: string; platform?: NodeJS.Platform; pathEnv?: string; exists?: (p: string) => boolean };

/**
 * Finds npm for `npm pack`: next to the running node first (Node-RED may run under a service manager whose PATH has
 * no npm), then on PATH. On Windows, npm-cli.js next to node is run with node itself (spawning npm.cmd needs a shell).
 */
export function resolveNpm(o: NpmLookup = {}): NpmCommand {
  const execPath = o.execPath ?? process.execPath;
  const win = (o.platform ?? process.platform) === "win32";
  const exists = o.exists ?? existsSync;
  const dir = dirname(execPath);
  if (win) {
    const cli = join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (exists(cli)) return { file: execPath, args: [cli], shell: false };
    if (exists(join(dir, "npm.cmd"))) return { file: join(dir, "npm.cmd"), args: [], shell: true };
  } else if (exists(join(dir, "npm"))) return { file: join(dir, "npm"), args: [], shell: false };
  const name = win ? "npm.cmd" : "npm";
  for (const p of (o.pathEnv ?? process.env.PATH ?? "").split(win ? ";" : delimiter)) {
    if (p && exists(join(p, name))) return { file: join(p, name), args: [], shell: win };
  }
  throw new Error(`npm not found (looked next to ${execPath} and on PATH); npm is needed to build the installer`);
}

/** Packs this package with `npm pack` and appends the base64 tarball after the `__PAYLOAD__` line of installer/install.sh. */
export async function buildInstaller(pkgDir: string): Promise<Buffer> {
  const script = await readFile(join(pkgDir, "installer", "install.sh"));
  const tmp = await mkdtemp(join(tmpdir(), "enebular-pack-"));
  try {
    // --ignore-scripts: prepack (tsc) cannot run in an npm-installed copy (no typescript, no src/); dist/ is already built.
    const npm = resolveNpm();
    // With a shell (npm.cmd on Windows) each argument is quoted; tmp may contain spaces.
    const args = [...npm.args, "pack", "--ignore-scripts", "--json", "--pack-destination", tmp].map((a) => (npm.shell ? `"${a}"` : a));
    const { stdout } = await run(npm.shell ? `"${npm.file}"` : npm.file, args, { cwd: pkgDir, maxBuffer: 16 * 1024 * 1024, shell: npm.shell });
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
  /** Records the installer asset and NRPE_PLUGIN_RESTART before they are created, for the sweep. */
  pending?: PendingCleanup;
  warn?: Warn;
  /** After an install-fail line, how long to wait for this job's deploy record before failing (default 5 min). */
  failConfirmMs?: number;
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
  private readonly warn: Warn;
  private readonly failConfirmMs: number;
  private readonly installTimeoutMs: number;
  private readonly pubkeyTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly pending: PendingCleanup | undefined;

  constructor(
    private readonly s: Session,
    private readonly q: SerialQueue,
    opts: InstallOpts = {},
  ) {
    this.build = opts.build ?? (() => buildInstaller(resolve(__dirname, "..", "..")));
    this.pending = opts.pending;
    this.pollMs = opts.pollMs ?? 15_000;
    this.warn = opts.warn ?? (() => {});
    this.failConfirmMs = opts.failConfirmMs ?? 5 * 60_000;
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
      job.detail = describeError(e);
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
    // Recorded before the upload; the asset id is added as soon as enebular returns it.
    const rec = this.pending?.add({ kind: "asset", projectId: pid, name: ASSET_NAME });
    let creating = false;
    let assetId: string;
    try {
      ({ assetId } = await uploadFileAsset(c(), pid, {
        name: ASSET_NAME,
        data,
        destPath: DEST_PATH,
        exec: { args: "", maxTime: MAX_TIME_S },
      }, () => { creating = true; }));
    } catch (e) {
      // Before the create call no asset exists; after it (e.g. a timeout) one may exist without a known id: keep the record.
      if (!creating) this.pending?.remove(rec);
      throw e;
    }
    if (rec) this.pending!.setAssetId(rec, assetId);
    try {
      outcome = await this.install(job, pid, agentId, assetId, startedAt);
    } catch (e) {
      outcome = { ok: false, detail: describeError(e) };
    } finally {
      const deleted = await this.deleteWithRetry(pid, assetId);
      if (deleted) this.pending?.remove(rec);
      else outcome = { ok: false, detail: "installer asset could not be deleted" };
    }
    job.detail = outcome.detail;
    job.state = outcome.ok ? "done" : "failed";
  }

  private async install(job: InstallJob, pid: string, agentId: string, assetId: string, startedAt: number): Promise<{ ok: boolean; detail?: string }> {
    job.state = "deploying";
    const version = await createFileVersion(this.s.client(), pid, assetId, `installer ${new Date(startedAt).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`, "@eucassoc/node-red-plugin-enebular installer");
    await deployFile(this.s.client(), pid, { assetId, assetVersionId: version.id, targetIds: [agentId] });

    job.state = "waiting";
    const result = await this.waitForInstall(pid, agentId, version.id, startedAt);
    if (!result.ok) return { ok: false, detail: result.detail };

    job.state = "restarting";
    const restartedAt = this.now();
    const { marker, rec } = await this.triggerRestart(pid, agentId, restartedAt);
    let seen = false;
    let failure: unknown;
    try {
      const pkDeadline = restartedAt + this.pubkeyTimeoutMs;
      for (;;) {
        await this.sleep(this.pollMs);
        const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: restartedAt - LOG_SKEW_MS, endTime: this.now() });
        if (logs.truncated) this.warn(`agent ${agentId}: log window truncated at ${LOG_MAX_PAGES} pages while waiting for the pubkey`);
        if (parsePluginLines(logsSince(logs.events, restartedAt - LOG_SKEW_MS)).pubkey) { seen = true; break; }
        if (this.now() >= pkDeadline) break;
      }
    } catch (e) {
      failure = e;
    }
    if (marker) {
      try {
        await this.clearRestartMarker(pid, agentId);
        this.pending?.remove(rec);
      } catch (e) {
        return { ok: false, detail: `could not remove ${ENV_RESTART}: ${describeError(e)}` };
      }
    }
    if (failure) throw failure;
    return seen ? { ok: true, detail: result.detail } : { ok: false, detail: "agent did not report its public key after restart" };
  }

  /**
   * Decides the outcome of this job's installer run. The file deploy record for THIS job's version decides when it
   * is final ("deployed": the installer exited 0, only after install-ok; "deployFail": every automatic retry failed).
   * Log lines are only a hint: enebular can drop them (verified), and an install-fail may come from an earlier
   * automatic retry that a later retry fixed. An install-fail line therefore waits (bounded by failConfirmMs) for the
   * deploy record before the job fails; an install-ok line is accepted at once (the installer exits 0 right after it).
   */
  private async waitForInstall(pid: string, agentId: string, versionId: string, startedAt: number): Promise<{ ok: boolean; detail: string }> {
    const deadline = startedAt + this.installTimeoutMs;
    const since = startedAt - LOG_SKEW_MS;
    let failSeenAt: number | undefined;
    let failDetail = "";
    for (;;) {
      await this.sleep(this.pollMs);
      const dep = await getAgentDeploys(this.s.client(), pid, agentId);
      const logs = await getAgentLogs(this.s.client(), pid, agentId, { startTime: since, endTime: this.now() });
      if (logs.truncated) this.warn(`agent ${agentId}: log window truncated at ${LOG_MAX_PAGES} pages while waiting for the installer`);
      const line = parsePluginLines(logsSince(logs.events, since)).install;
      if (isDeployDone(dep, versionId, since)) return { ok: true, detail: line?.ok ? line.detail : "installed (deploy status; log line not received)" };
      if (isDeployFailed(dep, versionId, since)) return { ok: false, detail: line && !line.ok ? line.detail : "installer failed (deploy status; log line not received)" };
      if (line?.ok) return { ok: true, detail: line.detail };
      if (line && !line.ok) {
        failSeenAt ??= this.now();
        failDetail = line.detail;
        if (this.now() - failSeenAt >= this.failConfirmMs) return { ok: false, detail: `${failDetail} (deploy record not final)` };
      }
      if (this.now() >= deadline) return failSeenAt !== undefined ? { ok: false, detail: failDetail } : { ok: false, detail: "install timed out waiting for the agent" };
    }
  }

  /** Makes the agent restart Node-RED by changing its env set. marker: NRPE_PLUGIN_RESTART was added (rec: its cleanup record). */
  private async triggerRestart(pid: string, agentId: string, at: number): Promise<{ marker: boolean; rec?: string }> {
    const c = this.s.client();
    const env = (await getAgent(c, pid, agentId)).envVariables;
    if (env[ENV_MARK] === undefined) {
      await putAgentEnv(c, pid, agentId, { ...env, [ENV_MARK]: "1" });
      return { marker: false };
    }
    const rec = this.pending?.add({ kind: "env", projectId: pid, agentId, vars: [ENV_RESTART] });
    await putAgentEnv(c, pid, agentId, { ...env, [ENV_MARK]: "1", [ENV_RESTART]: String(at) });
    return { marker: true, rec };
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
