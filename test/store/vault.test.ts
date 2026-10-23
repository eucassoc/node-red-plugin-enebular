import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../../src/store/files";
import { Vault } from "../../src/store/vault";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "enb-")); });
const mode = (p: string) => statSync(p).mode & 0o777;

describe("LocalStore", () => {
  it("writes 0600 files under 0700 dir", () => {
    const s = new LocalStore(dir, "sec");
    s.writeJson("credentials/f1/agents/a1.json", { a: 1 });
    s.writeJson("credentials/f1/agents/a1.json", { a: 2 });
    const base = join(dir, ".enebular");
    expect(mode(base)).toBe(0o700);
    expect(mode(join(base, "credentials"))).toBe(0o700);
    expect(mode(join(base, "credentials/f1/agents"))).toBe(0o700);
    expect(mode(join(base, "credentials/f1/agents/a1.json"))).toBe(0o600);
  });
  it("encrypted at rest", () => {
    const s = new LocalStore(dir, "sec");
    s.writeJson("config.json", { password: "hunter2-secret" });
    const raw = readFileSync(join(dir, ".enebular/config.json"), "utf8");
    expect(raw).not.toContain("hunter2-secret");
    expect(Object.keys(JSON.parse(raw))).toEqual(["$"]);
    expect(s.readJson<any>("config.json")).toEqual({ password: "hunter2-secret" });
    expect(s.plaintext).toBe(false);
  });
  it("plaintext when secret is false", () => {
    const s = new LocalStore(dir, false);
    s.writeJson("config.json", { password: "pw" });
    expect(JSON.parse(readFileSync(join(dir, ".enebular/config.json"), "utf8"))).toEqual({ password: "pw" });
    expect(s.plaintext).toBe(true);
    expect(s.readJson("config.json")).toEqual({ password: "pw" });
  });
  it("returns undefined when missing; throws naming file when undecryptable", () => {
    const s = new LocalStore(dir, "sec");
    expect(s.readJson("nope.json")).toBeUndefined();
    new LocalStore(dir, "other").writeJson("config.json", { a: 1 });
    expect(() => s.readJson("config.json")).toThrow(/config\.json/);
    mkdirSync(join(dir, ".enebular"), { recursive: true });
    writeFileSync(join(dir, ".enebular/bad.json"), "{not json");
    expect(() => s.readJson("bad.json")).toThrow(/bad\.json/);
  });
});

describe("Vault", () => {
  it("shared/override roundtrip and listOverrides", () => {
    const v = new Vault(new LocalStore(dir, "sec"));
    expect(v.getShared("f1")).toEqual({});
    expect(v.listOverrides("f1")).toEqual([]);
    v.setShared("f1", { n1: { user: "a" } });
    v.setOverride("f1", "ag-1", { n1: { password: "q" } });
    v.setOverride("f1", "ag_2", { n1: { password: "r" } });
    expect(v.getShared("f1")).toEqual({ n1: { user: "a" } });
    expect(v.getOverride("f1", "ag-1")).toEqual({ n1: { password: "q" } });
    expect(v.getOverride("f1", "zzz")).toEqual({});
    expect(v.listOverrides("f1").sort()).toEqual(["ag-1", "ag_2"]);
  });
  it("resolveFor merges per field", () => {
    const v = new Vault(new LocalStore(dir, "sec"));
    v.setShared("f1", { n1: { user: "a", password: "p" } });
    v.setOverride("f1", "a1", { n1: { password: "q" }, n2: { k: "v" } });
    expect(v.resolveFor("f1", "a1")).toEqual({ n1: { user: "a", password: "q" }, n2: { k: "v" } });
  });
  it("empty override value falls back", () => {
    const v = new Vault(new LocalStore(dir, "sec"));
    v.setShared("f1", { n1: { user: "a", password: "p" } });
    v.setOverride("f1", "a1", { n1: { password: "" } });
    expect(v.resolveFor("f1", "a1")).toEqual({ n1: { user: "a", password: "p" } });
  });
  it("rejects unsafe ids", () => {
    const v = new Vault(new LocalStore(dir, "sec"));
    expect(() => v.getShared("../x")).toThrow();
    expect(() => v.setOverride("f1", "a/b", {})).toThrow();
    expect(() => v.listOverrides("f.1")).toThrow();
    expect(() => v.getShared("")).toThrow();
  });
  it("encrypted file opened with secret=false throws naming the file", () => {
    new Vault(new LocalStore(dir, "sec")).setShared("f1", { n1: { user: "a" } });
    const plain = new LocalStore(dir, false);
    expect(() => plain.readJson("credentials/f1.json")).toThrow(/credentials\/f1\.json/);
    expect(() => new Vault(plain).getShared("f1")).toThrow(/f1\.json/);
  });
  it("ignores prototype-polluting keys", () => {
    const store = new LocalStore(dir, false);
    mkdirSync(join(dir, ".enebular/credentials/f1/agents"), { recursive: true });
    writeFileSync(join(dir, ".enebular/credentials/f1.json"), '{"__proto__":{"x":1},"n1":{"__proto__":{"y":2},"constructor":"c","u":"a"}}');
    writeFileSync(join(dir, ".enebular/credentials/f1/agents/a1.json"), '{"__proto__":{"z":3},"n1":{"__proto__":{"w":4}}}');
    const r = new Vault(store).resolveFor("f1", "a1");
    expect(r).toEqual({ n1: { u: "a" } });
    expect(Object.getPrototypeOf(r)).toBe(Object.prototype);
    expect(({} as any).x).toBeUndefined();
    expect((r.n1 as any).y).toBeUndefined();
  });
  it("read errors do not leak file content", () => {
    mkdirSync(join(dir, ".enebular"), { recursive: true });
    writeFileSync(join(dir, ".enebular/leak.json"), '{"password": "SUPERSECRET" oops');
    let msg = "";
    try { new LocalStore(dir, false).readJson("leak.json"); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/leak\.json/);
    expect(msg).not.toContain("SUPERSECRET");
  });
});
