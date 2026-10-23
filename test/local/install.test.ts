import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fakeFetch, Call } from "../helpers/fakeFetch";
import { LocalStore } from "../../src/store/files";
import { Session } from "../../src/local/session";
import { SerialQueue } from "../../src/ops/queue";
import { logsSince } from "../../src/local/handoff";
import { InstallService, buildInstaller, resolveNpm } from "../../src/local/install";
import { PendingCleanup } from "../../src/local/cleanup";

const P = "[enebular-plugin] ";
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-")); });

type Opts = {
  installLine?: string; // log line appended after deploy
  pubkey?: boolean;
  env?: Record<string, string>;
  failDelete?: boolean;
  deployStatus?: string; // status of the file deploy record (log line may be missing: enebular drops lines)
  deploySeq?: (string | undefined)[]; // status per deploys poll (last one repeats); overrides deployStatus
  failFileDeploy?: boolean;
};

function setup(o: Opts) {
  const clock = { t: 1_000_000 };
  let env: Record<string, string> = { ...(o.env ?? { FOO: "bar" }) };
  const envPuts: Record<string, string>[] = [];
  let deployed = false;
  let deployPolls = 0;
  let restarted = false;
  const pending = new PendingCleanup(new LocalStore(dir, false));
  const seen: Record<string, unknown[]> = {}; // pending records at the moment of each side effect
  const snap = (k: string) => { (seen[k] ??= []).push(JSON.parse(JSON.stringify(pending.list()))); };
  const f = fakeFetch((c: Call) => {
    const u = c.url;
    if (u.endsWith("/auth/login")) return { status: 200, body: { token: "T" } };
    if (u.endsWith("/assets/upload-info")) snap("upload-info");
    if (c.method === "POST" && u.endsWith("/deploys/file")) snap("deploy");
    if (c.method === "PUT" && u.endsWith("/agent/A/env-variables")) snap("env-put");
    if (u === "https://storage.test/u") return { status: 200, body: {} };
    if (u.endsWith("/assets/upload-info")) return { status: 200, body: { url: "https://storage.test/u", key: "K" } };
    if (c.method === "POST" && new URL(u).pathname.endsWith("/projects/P1/assets")) return { status: 200, body: { id: "AS1" } };
    if (c.method === "POST" && u.endsWith("/assets/AS1/versions")) return { status: 200, body: { id: "V1" } };
    if (c.method === "POST" && u.endsWith("/deploys/file")) { if (o.failFileDeploy) return { status: 500, body: { message: "server echo SECRET" } }; deployed = true; return { status: 200, body: {} }; }
    if (c.method === "DELETE" && u.endsWith("/assets/AS1")) return o.failDelete ? { status: 500, body: {} } : { status: 200, body: {} };
    if (c.method === "GET" && u.endsWith("/agent/A/deploys")) {
      const st = o.deploySeq ? o.deploySeq[Math.min(deployPolls++, o.deploySeq.length - 1)] : o.deployStatus;
      const deploys = deployed && st ? [{ assetVersionId: "V1", status: st, createdAt: new Date(clock.t).toISOString(), actionType: "deviceStateFile" }] : [];
      return { status: 200, body: { deploys } };
    }
    if (u.endsWith("/agent/A")) return { status: 200, body: { device: { id: "A", deviceInfo: { envVariables: { ...env } } } } };
    if (c.method === "PUT" && u.endsWith("/agent/A/env-variables")) {
      env = { ...(c.body as any).envVariables };
      envPuts.push(env);
      if ("NRPE_PLUGIN_RESTART" in env || (env.NRPE_PLUGIN && !o.env?.NRPE_PLUGIN)) restarted = true;
      return { status: 200, body: {} };
    }
    if (u.includes("/agent/A/logs/filter?")) {
      const events: any[] = [{ message: `${P}install-ok OLD-STALE`, timestamp: 1 }];
      if (deployed && o.installLine) events.push({ message: `${P}${o.installLine}`, timestamp: clock.t });
      if (restarted && o.pubkey) events.push({ message: `${P}pubkey AAAA`, timestamp: clock.t });
      return { status: 200, body: { events } };
    }
    return { status: 404, body: {} };
  });
  const store = new LocalStore(dir, "sec");
  const session = new Session(store, f.fetchImpl);
  const svc = new InstallService(session, new SerialQueue(), {
    build: async () => Buffer.from("SCRIPT"),
    pollMs: 15_000,
    installTimeoutMs: 35 * 60_000,
    pubkeyTimeoutMs: 10 * 60_000,
    pending,
    now: () => clock.t,
    sleep: async (ms) => { clock.t += ms; },
  });
  return { f, session, svc, envPuts, getEnv: () => env, clock, pending, seen };
}
const settle = async (svc: InstallService, id: string) => {
  for (let i = 0; i < 400 && !["done", "failed"].includes(svc.job(id)!.state); i++) await new Promise((r) => setTimeout(r, 5));
  return svc.job(id)!;
};
const deletes = (f: { calls: Call[] }) => f.calls.filter((c) => c.method === "DELETE");

describe("InstallService log timestamps", () => {
  it("accepts seconds, numeric strings and ISO strings; keeps unparsable", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true });
    // an install-ok in seconds-format 5 min before start must be treated as stale; same line with unparsable time is fresh
    expect(logsSince([{ timestamp: 1000 }, { timestamp: "2001-01-01T00:00:00Z" }, { timestamp: "oops" }, { timestamp: String(1_700_000_000_000) }], 1_600_000_000_000)).toEqual([
      { timestamp: "oops" },
      { timestamp: String(1_700_000_000_000) },
    ]);
    expect(t).toBeDefined();
  });
});

describe("InstallService", () => {
  it("deletes asset on success", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const id = t.svc.start("A");
    expect(id).toMatch(/^[0-9a-f]{16,}$/);
    const job = await settle(t.svc, id);
    expect(job.state).toBe("done");
    expect(deletes(t.f)).toHaveLength(1);
    const up = t.f.calls.find((c) => c.method === "POST" && new URL(c.url).pathname.endsWith("/projects/P1/assets"))!.body as any;
    expect(up.sourceCode.fileTypeConfig).toMatchObject({ filename: "enebular-plugin-installer.sh", execConfig: { args: "", maxTime: 1800 } });
    expect(up.sourceCode.destPath).toBe("enebular-plugin");
    const dc = t.f.calls.find((c) => c.url.endsWith("/deploys/file"))!;
    expect(dc.body).toEqual({ assetId: "AS1", assetVersionId: "V1", targetIds: ["A"] });
    expect(t.getEnv()).toEqual({ FOO: "bar", NRPE_PLUGIN: "1" });
    // R11: log polls ask logs/filter from the start (and restart) time minus 60 s, up to now
    const starts = t.f.calls.filter((c) => c.url.includes("/logs/filter?")).map((c) => Number(new URL(c.url).searchParams.get("startTime")));
    expect(starts[0]).toBe(1_000_000 - 60_000);
    expect(Math.max(...starts)).toBeGreaterThan(1_000_000 - 60_000); // the pubkey wait starts at the restart time
    const vt = (t.f.calls.find((c) => c.url.endsWith("/assets/AS1/versions"))!.body as any).title as string;
    expect(vt.length).toBeLessThanOrEqual(30); // enebular rejects longer titles (verified)
  });

  it("adds then removes NRPE_PLUGIN_RESTART when the marker already exists", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true, env: { FOO: "bar", NRPE_PLUGIN: "1" } });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("done");
    expect(t.envPuts).toHaveLength(2);
    expect(t.envPuts[0]).toMatchObject({ FOO: "bar", NRPE_PLUGIN: "1" });
    expect(Number(t.envPuts[0].NRPE_PLUGIN_RESTART)).toBeGreaterThan(0);
    expect(t.getEnv()).toEqual({ FOO: "bar", NRPE_PLUGIN: "1" });
    expect(t.envPuts.every((e) => Object.keys(e).length > 0)).toBe(true);
  });

  it("deletes asset on failure and timeout", async () => {
    const t = setup({ installLine: "install-fail npm install" });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(job.detail).toContain("npm install");
    expect(deletes(t.f)).toHaveLength(1);
    expect(t.envPuts).toHaveLength(0);

    const t2 = setup({});
    await t2.session.login("a@b.c", "pw");
    t2.session.setProject("P1");
    const job2 = await settle(t2.svc, t2.svc.start("A"));
    expect(job2.state).toBe("failed");
    expect(job2.detail).toMatch(/timed out/);
    expect(deletes(t2.f)).toHaveLength(1);
    expect(t2.clock.t - 1_000_000).toBeGreaterThanOrEqual(35 * 60_000);
  });

  it("removes the restart marker and fails when the pubkey never appears", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", env: { NRPE_PLUGIN: "1" } });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(t.getEnv()).toEqual({ NRPE_PLUGIN: "1" });
    expect(deletes(t.f)).toHaveLength(1);
  });

  it("fails the job when the asset cannot be deleted", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true, failDelete: true });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(job.detail).toBe("installer asset could not be deleted");
    expect(deletes(t.f)).toHaveLength(3);
  });

  it("uses the file deploy status when the install log line never arrives", async () => {
    const ok = setup({ deployStatus: "deployed", pubkey: true });
    await ok.session.login("a@b.c", "pw");
    ok.session.setProject("P1");
    const j1 = await settle(ok.svc, ok.svc.start("A"));
    expect(j1.state).toBe("done");
    expect(deletes(ok.f)).toHaveLength(1);
    const bad = setup({ deployStatus: "deployFail" });
    await bad.session.login("a@b.c", "pw");
    bad.session.setProject("P1");
    const j2 = await settle(bad.svc, bad.svc.start("A"));
    expect(j2.state).toBe("failed");
    expect(j2.detail).toMatch(/installer failed/);
    expect(deletes(bad.f)).toHaveLength(1);
    expect(bad.envPuts).toHaveLength(0); // no restart after a failed install
  });

  it("an install-fail line does not decide when this job's deploy record later reaches deployed (retry fixed it)", async () => {
    const t = setup({ installLine: "install-fail backup", deploySeq: [undefined, undefined, "deployed"], pubkey: true });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("done");
    expect(deletes(t.f)).toHaveLength(1);
  });

  it("an install-fail line confirmed by deployFail fails with the log's reason", async () => {
    const t = setup({ installLine: "install-fail npm install", deploySeq: [undefined, "deployFail"] });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(job.detail).toBe("npm install");
    expect(t.envPuts).toHaveLength(0);
  });

  it("an install-fail line without a final deploy record fails only after the bounded wait", async () => {
    const t = setup({ installLine: "install-fail npm install" });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(job.detail).toBe("npm install (deploy record not final)");
    const waited = t.clock.t - 1_000_000;
    expect(waited).toBeGreaterThanOrEqual(5 * 60_000);
    expect(waited).toBeLessThan(35 * 60_000);
  });

  it("job detail for an enebular HTTP error is sanitized (method, path, status only)", async () => {
    const t = setup({ failFileDeploy: true });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(job.detail).toBe("enebular POST /projects/P1/execution-environment/agent/deploys/file failed with 500");
    expect(deletes(t.f)).toHaveLength(1);
  });

  it("records the installer asset before the upload and the restart marker before its PUT; clears both after cleanup", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true, env: { FOO: "bar", NRPE_PLUGIN: "1" } });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("done");
    expect(t.seen["upload-info"]).toEqual([[expect.objectContaining({ kind: "asset", projectId: "P1", name: "enebular-plugin-installer.sh" })]]);
    expect((t.seen["upload-info"][0] as any[])[0].assetId).toBeUndefined();
    expect(t.seen["deploy"]).toEqual([[expect.objectContaining({ kind: "asset", assetId: "AS1" })]]);
    // first env PUT adds NRPE_PLUGIN_RESTART: its record already exists
    expect(t.seen["env-put"][0]).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "env", agentId: "A", vars: ["NRPE_PLUGIN_RESTART"] })]));
    expect(t.pending.list()).toEqual([]);
    expect(readFileSync(join(dir, ".enebular", "pending-cleanup.json"), "utf8")).not.toContain('"$"'); // plain JSON
  });

  it("keeps the asset record (with its id) when the asset cannot be deleted", async () => {
    const t = setup({ installLine: "install-ok 0.1.0", pubkey: true, failDelete: true });
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    await settle(t.svc, t.svc.start("A"));
    expect(t.pending.list()).toEqual([expect.objectContaining({ kind: "asset", assetId: "AS1", projectId: "P1" })]);
  });

  it("drops the asset record when the upload fails before the asset is created", async () => {
    const t = setup({});
    await t.session.login("a@b.c", "pw");
    t.session.setProject("P1");
    (t.svc as any).build = async () => Buffer.from("x");
    const orig = t.f.fetchImpl;
    (t.session as any).fetchImpl = (async (u: string, i: RequestInit) => (String(u).endsWith("/upload-info") ? new Response("{}", { status: 500 }) : orig(u, i))) as typeof fetch;
    (t.session as any).cached = undefined;
    const job = await settle(t.svc, t.svc.start("A"));
    expect(job.state).toBe("failed");
    expect(t.pending.list()).toEqual([]);
  });

  it("rejects an invalid agentId", () => {
    const t = setup({});
    expect(() => t.svc.start("../x")).toThrow(/invalid agentId/);
  });
});

describe("buildInstaller", () => {
  it("still packs when prepack fails and ships dist/ and plugin/ (npm-installed layout)", async () => {
    const pkg = mkdtempSync(join(tmpdir(), "enb-real-"));
    const real = JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf8"));
    expect(real.scripts.prepack).toBeTruthy();
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ ...real, scripts: { prepack: "exit 1" }, devDependencies: {} }));
    for (const f of ["dist/index.js", "plugin/enebular.js", "plugin/enebular.html", "installer/install.sh"]) {
      mkdirSync(join(pkg, f, ".."), { recursive: true });
      writeFileSync(join(pkg, f), "x");
    }
    const buf = await buildInstaller(pkg);
    const file = join(dir, "real.sh");
    writeFileSync(file, buf);
    const r = spawnSync("bash", ["-c", `sed -n '/^__PAYLOAD__$/,$p' "$0" | tail -n +2 | (base64 -d 2>/dev/null || base64 -D) > out.tgz && tar -tzf out.tgz`, file], { cwd: dir, encoding: "utf8" });
    expect(r.stdout).toContain("package/dist/index.js");
    expect(r.stdout).toContain("package/plugin/enebular.js");
    expect(r.stdout).toContain("package/installer/install.sh");
  });

  it("payload extracts to a valid tarball", async () => {
    const pkg = mkdtempSync(join(tmpdir(), "enb-pkg-"));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "tiny-plugin", version: "9.9.9", files: ["installer"] }));
    mkdirSync(join(pkg, "installer"));
    cpSync(resolve(__dirname, "../../installer/install.sh"), join(pkg, "installer/install.sh"));
    const buf = await buildInstaller(pkg);
    const file = join(dir, "inst.sh");
    writeFileSync(file, buf);
    const head = readFileSync(resolve(__dirname, "../../installer/install.sh"), "utf8");
    expect(buf.toString("utf8").startsWith(head)).toBe(true);
    expect(buf.toString("utf8").split("\n").filter((l) => l === "__PAYLOAD__")).toHaveLength(1);
    // $0 is the script path when passed after -c's command string
    const r = spawnSync("bash", ["-c", `sed -n '/^__PAYLOAD__$/,$p' "$0" | tail -n +2 | (base64 -d 2>/dev/null || base64 -D) > out.tgz && tar -xzOf out.tgz package/package.json`, file], { cwd: dir, encoding: "utf8" });
    expect(JSON.parse(r.stdout).version).toBe("9.9.9");
  });
});

describe("resolveNpm", () => {
  const has = (...paths: string[]) => (p: string) => paths.includes(p);
  it("prefers npm next to the running node, then PATH", () => {
    expect(resolveNpm({ execPath: "/opt/node/bin/node", platform: "linux", pathEnv: "/usr/bin", exists: has("/opt/node/bin/npm", "/usr/bin/npm") }))
      .toEqual({ file: "/opt/node/bin/npm", args: [], shell: false });
    expect(resolveNpm({ execPath: "/opt/node/bin/node", platform: "linux", pathEnv: "/nope:/usr/bin", exists: has("/usr/bin/npm") }))
      .toEqual({ file: "/usr/bin/npm", args: [], shell: false });
  });
  it("on Windows runs npm-cli.js with node, else npm.cmd through a shell", () => {
    const node = join("C:\\node", "node.exe");
    const cli = join("C:\\node", "node_modules", "npm", "bin", "npm-cli.js");
    expect(resolveNpm({ execPath: node, platform: "win32", pathEnv: "", exists: has(cli) })).toEqual({ file: node, args: [cli], shell: false });
    const cmd = join("C:\\node", "npm.cmd");
    expect(resolveNpm({ execPath: node, platform: "win32", pathEnv: "", exists: has(cmd) })).toEqual({ file: cmd, args: [], shell: true });
  });
  it("throws a clear error when npm is nowhere", () => {
    expect(() => resolveNpm({ execPath: "/x/node", platform: "linux", pathEnv: "/a:/b", exists: () => false })).toThrow(/npm not found \(looked next to \/x\/node and on PATH\)/);
  });
  it("finds a real npm for this test run", () => {
    expect(existsSync(resolveNpm().file)).toBe(true);
  });
});
