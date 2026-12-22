import { describe, it, expect, beforeEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROLLBACK = resolve(__dirname, "../../installer/rollback.sh");

let root: string;
// What install.sh writes as node-red/package.json.
const LIVE_PKG = '{"dependencies":{"node-red":"5.0.9","@eucassoc/node-red-plugin-enebular":"file:./plugin.tgz"}}';
// What install.sh wrote before the package was renamed to @eucassoc/node-red-plugin-enebular.
const LIVE_PKG_UNSCOPED = '{"dependencies":{"node-red":"5.0.9","node-red-plugin-enebular":"file:./plugin.tgz"}}';
const nr = () => join(root, "node-red");
const cfg = () => join(nr(), ".node-red-config");

function backup(name: string, o: { nm?: string; pkg?: string; lock?: string; settings?: string }) {
  const b = join(nr(), name);
  mkdirSync(b, { recursive: true });
  if (o.nm !== undefined) {
    mkdirSync(join(b, "node_modules/.bin"), { recursive: true });
    writeFileSync(join(b, "node_modules/.bin/node-red"), o.nm);
  }
  if (o.pkg !== undefined) writeFileSync(join(b, "package.json"), o.pkg);
  if (o.lock !== undefined) writeFileSync(join(b, "package-lock.json"), o.lock);
  if (o.settings !== undefined) writeFileSync(join(b, "settings.js"), o.settings);
  return b;
}

beforeEach(() => {
  // Layout after installs: the live runtime is the swapped one (NEW).
  root = mkdtempSync(join(tmpdir(), "enb-rb-"));
  mkdirSync(join(nr(), "node_modules/.bin"), { recursive: true });
  mkdirSync(cfg(), { recursive: true });
  writeFileSync(join(nr(), "node_modules/.bin/node-red"), "NEW");
  writeFileSync(join(nr(), "package.json"), LIVE_PKG);
  writeFileSync(join(nr(), "package-lock.json"), '{"lock":"new"}');
  writeFileSync(join(cfg(), "settings.js"), "// agent settings");
  writeFileSync(join(cfg(), "flows.json"), "[]");
});

function run(env: Record<string, string> = {}) {
  const r = spawnSync("bash", [ROLLBACK], { env: { PATH: process.env.PATH!, AGENT_ROOT: root, ...env }, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const live = () => readFileSync(join(nr(), "node_modules/.bin/node-red"), "utf8");
const asideDirs = () => readdirSync(nr()).filter((n) => n.startsWith(".enebular-rolledback-"));
const restoredDirs = () => readdirSync(nr()).filter((n) => n.startsWith(".enebular-restored-"));
const backupDirs = () => readdirSync(nr()).filter((n) => n.startsWith(".enebular-backup-")).sort();

describe("rollback.sh", () => {
  it("restores the oldest backup that contains node_modules, skipping failed-run backups without it", () => {
    // a failed run made the oldest backup (no node_modules: it stopped before the swap)
    backup(".enebular-backup-20260101-000000-1", { pkg: '{"name":"failed-run"}', settings: "// failed-run copy" });
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}', lock: '{"lock":"orig"}', settings: "// original settings" });
    backup(".enebular-backup-20260101-000200-3", { nm: "NEW-1", pkg: '{"name":"later"}', settings: "// agent settings" });
    const r = run();
    expect(r.code).toBe(0);
    expect(r.out).toContain("[enebular-plugin] rollback-ok .enebular-backup-20260101-000100-2");
    expect(live()).toBe("ORIGINAL");
    expect(readFileSync(join(nr(), "package.json"), "utf8")).toBe('{"name":"orig"}');
    expect(readFileSync(join(nr(), "package-lock.json"), "utf8")).toBe('{"lock":"orig"}');
    expect(readFileSync(join(cfg(), "settings.js"), "utf8")).toBe("// original settings");
    expect(readFileSync(join(cfg(), "flows.json"), "utf8")).toBe("[]"); // deployed flows untouched
    // nothing deleted: the swapped runtime is kept aside
    const [aside] = asideDirs();
    expect(readFileSync(join(nr(), aside, "node_modules/.bin/node-red"), "utf8")).toBe("NEW");
    expect(readFileSync(join(nr(), aside, "package.json"), "utf8")).toContain("5.0.9");
    // the used backup is renamed; the failed-run and later backups stay
    expect(backupDirs()).toEqual([".enebular-backup-20260101-000000-1", ".enebular-backup-20260101-000200-3"]);
    expect(restoredDirs()).toHaveLength(1);
    expect(readFileSync(join(nr(), aside, "settings.js"), "utf8")).toBe("// agent settings");
  });

  it("handles a backup without package-lock.json or settings.js (they did not exist originally)", () => {
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    const r = run();
    expect(r.code).toBe(0);
    expect(live()).toBe("ORIGINAL");
    expect(existsSync(join(nr(), "package-lock.json"))).toBe(false);
    expect(existsSync(join(cfg(), "settings.js"))).toBe(false);
    expect(readFileSync(join(nr(), asideDirs()[0], "package-lock.json"), "utf8")).toBe('{"lock":"new"}');
  });

  it("refuses and changes nothing when no backup contains node_modules", () => {
    backup(".enebular-backup-20260101-000000-1", { pkg: '{"name":"failed-run"}' });
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("rollback-fail no backup with node_modules");
    expect(live()).toBe("NEW");
    expect(readFileSync(join(cfg(), "settings.js"), "utf8")).toBe("// agent settings");
    expect(asideDirs()).toEqual([]);
  });

  it("refuses when node-red/ is not writable, before touching anything", () => {
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    chmodSync(join(nr(), "package.json"), 0o444);
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("rollback-fail node-red not writable by");
    expect(live()).toBe("NEW");
    expect(asideDirs()).toEqual([]);
  });

  it("puts the live node_modules back when the restore step fails", () => {
    const b = backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    chmodSync(b, 0o555); // mv out of the backup fails
    try {
      const r = run();
      expect(r.code).toBe(1);
      expect(r.out).toContain("rollback-fail restore");
      expect(live()).toBe("NEW");
    } finally {
      chmodSync(b, 0o755);
    }
  });

  it("renames the used backup and refuses a second run (idempotent)", () => {
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    backup(".enebular-backup-20260101-000200-3", { nm: "NEW-1", pkg: LIVE_PKG });
    const r1 = run();
    expect(r1.code).toBe(0);
    expect(live()).toBe("ORIGINAL");
    expect(backupDirs()).toEqual([".enebular-backup-20260101-000200-3"]); // the used one is gone from the candidates
    expect(restoredDirs()).toHaveLength(1);
    expect(readFileSync(join(nr(), restoredDirs()[0], "package.json"), "utf8")).toBe('{"name":"orig"}');
    expect(r1.out).toContain(`used backup renamed to ${restoredDirs()[0]}`);
    const r2 = run();
    expect(r2.code).toBe(1);
    expect(r2.out).toContain("rollback-fail not a plugin runtime");
    expect(live()).toBe("ORIGINAL"); // the second run did not pick the next backup
    expect(readFileSync(join(nr(), "package.json"), "utf8")).toBe('{"name":"orig"}');
    expect(asideDirs()).toHaveLength(1);
    expect(backupDirs()).toEqual([".enebular-backup-20260101-000200-3"]);
  });

  it("also rolls back a runtime installed under the old unscoped package name", () => {
    writeFileSync(join(nr(), "package.json"), LIVE_PKG_UNSCOPED);
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    const r = run();
    expect(r.code).toBe(0);
    expect(live()).toBe("ORIGINAL");
  });

  it("refuses when the live runtime does not depend on node-red-plugin-enebular, before touching anything", () => {
    backup(".enebular-backup-20260101-000100-2", { nm: "ORIGINAL", pkg: '{"name":"orig"}' });
    writeFileSync(join(nr(), "package.json"), '{"dependencies":{"node-red":"3.1.0"}}');
    const r = run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("rollback-fail not a plugin runtime");
    expect(live()).toBe("NEW");
    expect(asideDirs()).toEqual([]);
    expect(backupDirs()).toEqual([".enebular-backup-20260101-000100-2"]);
  });

  it("fails when the agent root has no node-red/package.json", () => {
    const r = run({ AGENT_ROOT: join(root, "nowhere") });
    expect(r.code).toBe(1);
    expect(r.out).toContain("rollback-fail agent root not found");
  });
});
