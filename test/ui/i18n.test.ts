import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");
const load = (lang: string) => JSON.parse(readFileSync(join(ROOT, "plugin/locales", lang, "enebular.json"), "utf8")) as Record<string, unknown>;

function flatten(o: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") Object.assign(out, flatten(v as Record<string, unknown>, key));
    else out[key] = String(v);
  }
  return out;
}
const vars = (s: string) => [...s.matchAll(/__(\w+)__/g)].map((m) => m[1]).sort();

const html = readFileSync(join(ROOT, "plugin/enebular.html"), "utf8");
/** Keys used by the sidebar: t("...") calls and tk("...") markers (keys translated later through lookup tables). */
const used = [...new Set([...html.matchAll(/\b(?:t|tk)\(\s*"([A-Za-z][\w.]*)"/g)].map((m) => m[1]))];

describe("sidebar message catalogs", () => {
  const en = flatten(load("en-US"));
  const ja = flatten(load("ja"));

  it("ships exactly en-US and ja", () => {
    expect(readdirSync(join(ROOT, "plugin/locales")).sort()).toEqual(["en-US", "ja"]);
  });
  it("en-US and ja have identical key sets", () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });
  it("interpolation variables match between languages", () => {
    for (const k of Object.keys(en)) expect(vars(ja[k]), k).toEqual(vars(en[k]));
  });
  it("placeholders use the editor's __name__ syntax (not {{name}})", () => {
    for (const [k, v] of [...Object.entries(en), ...Object.entries(ja)]) expect(v, k).not.toMatch(/\{\{|\}\}/);
  });
  it("terminology: execution environment (ja: 実行環境), never agent / エージェント", () => {
    for (const [k, v] of Object.entries(ja)) expect(v, `ja ${k}`).not.toContain("エージェント");
    for (const [k, v] of Object.entries(en)) expect(v.replace(/enebular-agent/g, ""), `en ${k}`).not.toMatch(/\bagents?\b/i);
    expect(ja["agents.heading"]).toBe("実行環境");
    expect(en["agents.heading"]).toBe("Execution environments");
  });
  it("no empty messages", () => {
    for (const [k, v] of Object.entries({ ...en })) expect(v.trim(), `en ${k}`).not.toBe("");
    for (const [k, v] of Object.entries({ ...ja })) expect(v.trim(), `ja ${k}`).not.toBe("");
  });
  it("every key used in enebular.html exists in en-US", () => {
    expect(used.length).toBeGreaterThan(50);
    expect(used.filter((k) => !(k in en))).toEqual([]);
  });
  it("every en-US key is used by enebular.html (no dead strings)", () => {
    expect(Object.keys(en).filter((k) => !used.includes(k))).toEqual([]);
  });
  it("uses the namespace Node-RED registers for this plugin (<module>/<file>)", () => {
    expect(html).toContain('var NS = "@eucassoc/node-red-plugin-enebular/enebular:"');
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.name).toBe("@eucassoc/node-red-plugin-enebular");
    expect(pkg["node-red"].plugins.enebular).toBe("plugin/enebular.js");
    expect(pkg.files).toContain("plugin");
  });
});
