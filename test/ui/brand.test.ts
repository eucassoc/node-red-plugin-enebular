import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");

/** "enebular" is always lower case in user-visible text. Identifiers (EnebularClient) and env names (ENEBULAR_*) are fine:
 *  the match must not touch a letter or underscore on either side. */
const BAD = /(?<![A-Za-z0-9_])(Enebular|ENEBULAR|eNebular|enebulaR)(?![A-Za-z0-9_])/;

function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (ext.test(n)) out.push(p);
  }
  return out;
}

/** All '...', "..." and `...` literals (and the text in them) of a JS/TS source, skipping comments. */
export function stringLiterals(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1, buf = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") { buf += src[j + 1] ?? ""; j += 2; continue; }
        if (c !== "`" && src[j] === "\n") break; // not a literal (e.g. a regex quote); resync
        buf += src[j++];
      }
      out.push(buf);
      i = j + 1;
      continue;
    }
    i++;
  }
  return out;
}

/** Markdown prose: drop fenced code blocks and inline code spans (they hold identifiers, env names, commands). */
export function markdownProse(md: string): string {
  return md.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
}

function offenders(texts: string[]): string[] {
  return texts.filter((t) => BAD.test(t));
}

describe("brand rule: enebular is always lower case", () => {
  it("the checker itself recognises the bad spellings and skips identifiers", () => {
    expect(BAD.test("Open Enebular")).toBe(true);
    expect(BAD.test("ENEBULAR tab")).toBe(true);
    expect(BAD.test("(Enebular)")).toBe(true);
    expect(BAD.test("EnebularClient")).toBe(false);
    expect(BAD.test("ENEBULAR_ASSETS_DATA_PATH")).toBe(false);
    expect(BAD.test("enebular")).toBe(false);
    expect(offenders(stringLiterals(`const a = "Hi Enebular"; // Enebular in a comment\nconst b = 'ok';`))).toEqual(["Hi Enebular"]);
    expect(markdownProse("Use `ENEBULAR_X`.\n```\nEnebular code\n```\nEnebular prose")).toContain("Enebular prose");
    expect(BAD.test(markdownProse("Use `Enebular` here.\n```\nEnebular code\n```\n"))).toBe(false);
  });

  it("plugin/enebular.html: no user-visible capitalised brand (script string literals, markup text, style)", () => {
    const html = readFileSync(join(ROOT, "plugin/enebular.html"), "utf8");
    const script = html.split('<script type="text/javascript">')[1].split("</script>")[0];
    const markup = html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "");
    expect(offenders(stringLiterals(script))).toEqual([]);
    expect(BAD.test(markup)).toBe(false);
  });

  it("the lower-case tab header override is present and scoped to this tab", () => {
    const html = readFileSync(join(ROOT, "plugin/enebular.html"), "utf8");
    const style = html.match(/<style>([\s\S]*?)<\/style>/)![1];
    const rule = style.match(/\.red-ui-sidebar-banner:has\(\.enb-tab-icon\)\s+\.red-ui-sidebar-banner-label\s*\{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/text-transform:\s*none/);
    expect(html).toMatch(/iconClass:\s*"[^"]*\benb-tab-icon\b[^"]*"/);
  });

  it("plugin/locales: no capitalised brand in any catalog value", () => {
    for (const lang of readdirSync(join(ROOT, "plugin/locales"))) {
      const raw = readFileSync(join(ROOT, "plugin/locales", lang, "enebular.json"), "utf8");
      const values: string[] = [];
      JSON.parse(raw, (_k, v) => { if (typeof v === "string") values.push(v); return v; });
      expect(offenders(values), lang).toEqual([]);
    }
  });

  it("src/**: no capitalised brand in string literals (messages and logs)", () => {
    const bad: string[] = [];
    for (const f of walk(join(ROOT, "src"), /\.ts$/)) {
      for (const lit of offenders(stringLiterals(readFileSync(f, "utf8")))) bad.push(`${f}: ${lit}`);
    }
    expect(bad).toEqual([]);
  });

  it("README.md and docs/**/*.md: no capitalised brand in prose", () => {
    const bad: string[] = [];
    for (const f of [join(ROOT, "README.md"), ...walk(join(ROOT, "docs"), /\.md$/)]) {
      markdownProse(readFileSync(f, "utf8")).split("\n").forEach((l, n) => { if (BAD.test(l)) bad.push(`${f}:${n + 1}: ${l.trim().slice(0, 80)}`); });
    }
    expect(bad).toEqual([]);
  });
});
