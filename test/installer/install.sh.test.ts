import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, renameSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = readFileSync(resolve(__dirname, "../../installer/install.sh"), "utf8");
const PAYLOAD = Buffer.from("not-really-a-tarball").toString("base64");

let root: string;
let assets: string;
let bin: string;

function exe(path: string, body: string) {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "enb-inst-"));
  const nr = join(root, "node-red");
  mkdirSync(join(nr, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(nr, ".node-red-config"), { recursive: true });
  writeFileSync(join(nr, "package.json"), '{"name":"old"}');
  writeFileSync(join(nr, "package-lock.json"), '{"lock":"old"}');
  writeFileSync(join(nr, "node_modules/.bin/node-red"), "OLD");
  writeFileSync(join(nr, ".node-red-config/settings.js"), "// old settings");
  writeFileSync(join(nr, ".node-red-config/package.json"), '{"dependencies":{"dyn":"1.0.0"}}');
  assets = join(root, "ports/awsiot/assets");
  mkdirSync(join(assets, "enebular-plugin"), { recursive: true });
  writeFileSync(join(assets, "enebular-plugin/install.sh"), `${SCRIPT}\n__PAYLOAD__\n${PAYLOAD}\n`);
  bin = join(root, "fakebin");
  mkdirSync(bin);
  exe(join(bin, "node"), 'echo "${FAKE_NODE_V:-v22.17.1}"');
  exe(
    join(bin, "npm"),
    `[ -n "$FAKE_NPM_FAIL" ] && exit 1
mkdir -p node_modules/.bin node_modules/@eucassoc/node-red-plugin-enebular
echo NEW > node_modules/.bin/node-red; chmod +x node_modules/.bin/node-red
echo '{"name":"@eucassoc/node-red-plugin-enebular","version":"0.1.0"}' > node_modules/@eucassoc/node-red-plugin-enebular/package.json
echo "$@" > npm-args.txt`,
  );
});

function run(env: Record<string, string> = {}, layout: "assets-env" | "script-dir" | "none" = "assets-env") {
  const e: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, HOME: root, ...env };
  if (layout === "assets-env") e.ENEBULAR_ASSETS_DATA_PATH = assets;
  const r = spawnSync("bash", [join(assets, "enebular-plugin/install.sh")], { env: e, cwd: join(assets, "enebular-plugin"), encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const nr = () => join(root, "node-red");

describe("install.sh", () => {
  it("swaps node_modules and writes settings", () => {
    const r = run();
    expect(r.out).toContain("[enebular-plugin] install-ok 0.1.0");
    expect(r.code).toBe(0);
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("NEW\n");
    const settings = readFileSync(join(nr(), ".node-red-config/settings.js"), "utf8");
    expect(settings).toContain("userDir: __dirname");
    // the agent deploys flows to .node-red-config/flows.json (original settings.js: flowFile: 'flows.json'); without it
    // Node-RED would use flows_<hostname>.json and run no deployed flow (found on a real agent)
    expect(settings).toContain('flowFile: "flows.json"');
    expect(settings).toContain("httpAdminRoot: false");
    expect(settings).toContain('enebular: { role: "agent" }');
    expect(JSON.parse(readFileSync(join(nr(), "package.json"), "utf8"))).toEqual({
      dependencies: { "node-red": "5.0.9", "@eucassoc/node-red-plugin-enebular": "file:./plugin.tgz" },
    });
    const backups = readdirSync(nr()).filter((n) => n.startsWith(".enebular-backup-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(nr(), backups[0], "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    expect(readFileSync(join(nr(), backups[0], "settings.js"), "utf8")).toBe("// old settings");
    expect(readFileSync(join(nr(), backups[0], "package.json"), "utf8")).toBe('{"name":"old"}');
    expect(existsSync(join(nr(), ".enebular-staging"))).toBe(false);
  });

  it("passes the documented npm flags", () => {
    exe(join(bin, "npm"), `echo "$@" > "${root}/args.txt"\nmkdir -p node_modules/.bin; : > node_modules/.bin/node-red; chmod +x node_modules/.bin/node-red`);
    run();
    expect(readFileSync(join(root, "args.txt"), "utf8").trim()).toBe("install --omit=dev --no-audit --no-fund");
  });

  it("keeps dynamic deps package.json untouched", () => {
    run();
    expect(readFileSync(join(nr(), ".node-red-config/package.json"), "utf8")).toBe('{"dependencies":{"dyn":"1.0.0"}}');
  });

  it("refuses custom NODE_RED_COMMAND", () => {
    const r = run({ NODE_RED_COMMAND: "node-red -s custom.js" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("[enebular-plugin] install-fail custom NODE_RED_COMMAND");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
  });

  it("refuses node older than 22.9", () => {
    for (const v of ["v20.0.0", "v22.8.0"]) {
      const r = run({ FAKE_NODE_V: v });
      expect(r.code).toBe(1);
      expect(r.out).toContain("[enebular-plugin] install-fail node too old");
    }
    expect(run({ FAKE_NODE_V: "v22.9.0" }).code).toBe(0);
  });

  it("rolls back when npm fails", () => {
    const r = run({ FAKE_NPM_FAIL: "1" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("[enebular-plugin] install-fail npm install");
    expect(r.out).not.toContain("install-ok");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    expect(readFileSync(join(nr(), ".node-red-config/settings.js"), "utf8")).toBe("// old settings");
    expect(readFileSync(join(nr(), "package.json"), "utf8")).toBe('{"name":"old"}');
    expect(existsSync(join(nr(), ".enebular-staging"))).toBe(false);
  });

  it("rolls back a failure after the swap", () => {
    // settings.js dir becomes unwritable-by-replacement: make settings.js a directory so the rewrite fails
    exe(join(bin, "npm"), `mkdir -p node_modules/.bin; : > node_modules/.bin/node-red; chmod +x node_modules/.bin/node-red\nmkdir -p node_modules/@eucassoc/node-red-plugin-enebular; echo '{"version":"0.1.0"}' > node_modules/@eucassoc/node-red-plugin-enebular/package.json\nrm -rf "${nr()}/.node-red-config/settings.js"; mkdir "${nr()}/.node-red-config/settings.js"`);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("install-fail settings");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    expect(readFileSync(join(nr(), ".node-red-config/settings.js"), "utf8")).toBe("// old settings");
    expect(readFileSync(join(nr(), "package.json"), "utf8")).toBe('{"name":"old"}');
    expect(readFileSync(join(nr(), "package-lock.json"), "utf8")).toBe('{"lock":"old"}');
  });

  it("rollback removes files that did not exist originally", () => {
    rmSync(join(nr(), "package-lock.json"));
    rmSync(join(nr(), ".node-red-config/settings.js"));
    exe(
      join(bin, "npm"),
      `mkdir -p node_modules/.bin; : > node_modules/.bin/node-red; chmod +x node_modules/.bin/node-red\nmkdir -p node_modules/@eucassoc/node-red-plugin-enebular; echo '{"version":"0.1.0"}' > node_modules/@eucassoc/node-red-plugin-enebular/package.json\necho NEWLOCK > package-lock.json\nmkdir "${nr()}/.node-red-config/settings.js"`,
    );
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("install-fail settings");
    expect(existsSync(join(nr(), "package-lock.json"))).toBe(false);
    expect(existsSync(join(nr(), ".node-red-config/settings.js"))).toBe(false);
    expect(readFileSync(join(nr(), "package.json"), "utf8")).toBe('{"name":"old"}');
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
  });

  it("keeps every backup across installs", () => {
    expect(run().code).toBe(0);
    expect(run().code).toBe(0);
    const backups = readdirSync(nr()).filter((n) => n.startsWith(".enebular-backup-"));
    expect(backups).toHaveLength(2);
    const olds = backups.map((b) => existsSync(join(nr(), b, "node_modules/.bin/node-red")) && readFileSync(join(nr(), b, "node_modules/.bin/node-red"), "utf8"));
    expect(olds).toContain("OLD");
  });

  it("reports node not found (not node too old)", () => {
    const only = join(root, "onlybin");
    mkdirSync(only);
    for (const t of ["sed", "tail", "base64", "date", "cp", "mv", "rm", "mkdir", "cat", "dirname", "head"]) {
      const w = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
      symlinkSync(w, join(only, t));
    }
    const r = spawnSync("/bin/bash", [join(assets, "enebular-plugin/install.sh")], {
      env: { PATH: only, ENEBULAR_ASSETS_DATA_PATH: assets },
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain("install-fail node not found");
    expect(`${r.stdout}${r.stderr}`).not.toContain("node too old");
  });

  it("fails when the new node-red binary is missing", () => {
    exe(join(bin, "npm"), "mkdir -p node_modules");
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("install-fail verify");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
  });

  it("resolves the agent root from the script directory, and from AGENT_ROOT", () => {
    expect(run({}, "script-dir").code).toBe(0);
    const other = mkdtempSync(join(tmpdir(), "enb-other-"));
    cpSync(nr(), join(other, "node-red"), { recursive: true });
    const r = run({ AGENT_ROOT: other });
    expect(r.code).toBe(0);
    expect(readFileSync(join(other, "node-red/node_modules/.bin/node-red"), "utf8")).toBe("NEW\n");
  });

  it("fails when the agent root has no node-red/package.json", () => {
    const r = run({ AGENT_ROOT: root + "/nowhere" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("install-fail agent root not found");
  });
  it("fails up front when node-red/ is not writable by the run user, touching nothing", () => {
    chmodSync(nr(), 0o555);
    try {
      const r = run();
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/\[enebular-plugin\] install-fail node-red not writable by \S+/);
      expect(readdirSync(nr()).filter((n) => n.startsWith(".enebular-"))).toEqual([]);
      expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    } finally {
      chmodSync(nr(), 0o755);
    }
    // also when only a file the swap replaces is read-only
    chmodSync(join(nr(), "package.json"), 0o444);
    const r2 = run();
    expect(r2.out).toContain("install-fail node-red not writable by");
    expect(readdirSync(nr()).filter((n) => n.startsWith(".enebular-"))).toEqual([]);
  });

  // R12: enebular re-runs a failed file deploy (up to 3 runs), and a user may install again.
  it("is idempotent: a re-run after success ends installed again with install-ok", () => {
    const a = run();
    const b = run();
    for (const r of [a, b]) {
      expect(r.code).toBe(0);
      expect(r.out).toContain("[enebular-plugin] install-ok 0.1.0");
      expect(r.out).not.toContain("install-fail");
    }
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("NEW\n");
    expect(JSON.parse(readFileSync(join(nr(), "package.json"), "utf8")).dependencies["node-red"]).toBe("5.0.9");
    expect(readFileSync(join(nr(), ".node-red-config/settings.js"), "utf8")).toContain('role: "agent"');
    expect(existsSync(join(nr(), ".enebular-staging"))).toBe(false);
    const olds = readdirSync(nr()).filter((n) => n.startsWith(".enebular-backup-")).map((b) => readFileSync(join(nr(), b, "node_modules/.bin/node-red"), "utf8"));
    expect(olds.sort()).toEqual(["NEW\n", "OLD"]); // the original runtime is still kept
  });

  it("is idempotent: re-runs after a failed run and after a killed run end consistent", () => {
    // failed run (rolled back) -> re-run succeeds
    const f = run({ FAKE_NPM_FAIL: "1" });
    expect(f.out).toContain("install-fail npm install");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    // a run killed mid-swap (no trap): staging left behind, node_modules already moved into a backup
    mkdirSync(join(nr(), ".enebular-staging/node_modules"), { recursive: true });
    writeFileSync(join(nr(), ".enebular-staging/junk"), "x");
    mkdirSync(join(nr(), ".enebular-backup-killed"));
    renameSync(join(nr(), "node_modules"), join(nr(), ".enebular-backup-killed/node_modules"));
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("[enebular-plugin] install-ok 0.1.0");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("NEW\n");
    expect(existsSync(join(nr(), ".enebular-staging"))).toBe(false);
    expect(readFileSync(join(nr(), ".enebular-backup-killed/node_modules/.bin/node-red"), "utf8")).toBe("OLD");
    // and a failing re-run on top of that still rolls back to the installed state with install-fail
    const g = run({ FAKE_NPM_FAIL: "1" });
    expect(g.code).toBe(1);
    expect(g.out).toContain("install-fail npm install");
    expect(readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8")).toBe("NEW\n");
    expect(readFileSync(join(nr(), ".node-red-config/settings.js"), "utf8")).toContain('role: "agent"');
  });
});
