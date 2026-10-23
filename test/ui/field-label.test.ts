import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");
const html = readFileSync(join(ROOT, "plugin/enebular.html"), "utf8");
const NODES = join(ROOT, "node_modules/@node-red/nodes");

const m = html.match(/\/\/ <label>([\s\S]*?)\/\/ <\/label>/);
const fieldLabel: (html: string, key: string, tr: (k: string) => string, ns: string) => string =
  new Function(`${m![1]}; return fieldLabelFromTemplate;`)();

/** A translate function over Node-RED's real node catalog (namespace node-red:), as i18next answers: the key itself when missing. */
function translator(lang: string) {
  const cat = JSON.parse(readFileSync(join(NODES, "locales", lang, "messages.json"), "utf8"));
  return (full: string) => {
    const k = full.replace(/^node-red:/, "");
    let cur: any = cat;
    for (const part of k.split(".")) cur = cur?.[part];
    return typeof cur === "string" ? cur : k; // i18next returns the key without the namespace on a miss
  };
}
const template = (file: string, name: string) => {
  const src = readFileSync(join(NODES, "core", "network", file), "utf8");
  const start = src.indexOf(`data-template-name="${name}"`);
  expect(start).toBeGreaterThan(0);
  return src.slice(start, src.indexOf("</script>", start));
};
const en = translator("en-US");
const ja = translator("ja");

describe("fieldLabelFromTemplate (the label the node's own edit dialog shows)", () => {
  it("mqtt-broker: data-i18n labels with icons, config-input ids, both languages", () => {
    const tpl = template("10-mqtt.html", "mqtt-broker");
    expect(fieldLabel(tpl, "user", en, "node-red")).toBe(en("common.label.username"));
    expect(fieldLabel(tpl, "password", en, "node-red")).toBe(en("common.label.password"));
    expect(fieldLabel(tpl, "user", en, "node-red")).toMatch(/^[A-Za-z ]+$/);
    expect(fieldLabel(tpl, "user", ja, "node-red")).toBe(ja("common.label.username"));
    expect(fieldLabel(tpl, "user", ja, "node-red")).not.toBe(fieldLabel(tpl, "user", en, "node-red"));
  });
  it("http request: user / password (node-input ids, icon before the span)", () => {
    const tpl = template("21-httprequest.html", "http request");
    expect(fieldLabel(tpl, "user", en, "node-red")).toBe(en("common.label.username"));
    // the password label holds two spans (password and bearer token); the one with display:none is not part of the label
    expect(fieldLabel(tpl, "password", en, "node-red")).toBe(en("common.label.password"));
    expect(fieldLabel(tpl, "password", ja, "node-red")).toBe(ja("common.label.password"));
  });
  it("strips <i> icons, resolves [html] / namespace prefixes and drops a trailing colon", () => {
    const tpl = `
      <div class="form-row"><label for="node-input-token"><i class="fa fa-key"></i> <span data-i18n="[html]my/mod:label.token"></span>:</label><input id="node-input-token"></div>
      <div class="form-row"><label for="node-config-input-api" data-i18n="other:label.api"></label><input id="node-config-input-api"></div>
      <div class="form-row"><label for="node-input-plain"><i class="fa fa-lock"></i> Plain text label:</label></div>`;
    const tr = (k: string) => ({ "my/mod:label.token": "API token", "other:label.api": "API key：" } as Record<string, string>)[k] ?? k;
    expect(fieldLabel(tpl, "token", tr, "my/mod")).toBe("API token");
    expect(fieldLabel(tpl, "api", tr, "my/mod")).toBe("API key");
    expect(fieldLabel(tpl, "plain", tr, "my/mod")).toBe("Plain text label");
  });
  it("uses the node's namespace for unprefixed keys", () => {
    const seen: string[] = [];
    fieldLabel(`<label for="node-input-a"><span data-i18n="label.a"></span></label>`, "a", (k) => { seen.push(k); return "A"; }, "node-red-contrib-x/thing");
    expect(seen).toEqual(["node-red-contrib-x/thing:label.a"]);
  });
  it("falls back to an empty string (the caller shows the key) when there is no label or no translation", () => {
    const tpl = `<label for="node-input-other"><span data-i18n="x.y"></span></label>`;
    expect(fieldLabel(tpl, "user", en, "node-red")).toBe(""); // no matching label
    expect(fieldLabel(tpl, "other", (k) => k, "node-red")).toBe(""); // untranslated key
    expect(fieldLabel("", "user", en, "node-red")).toBe("");
    expect(fieldLabel(undefined as any, "user", en, "node-red")).toBe("");
    // a key with regex characters cannot break the lookup
    expect(fieldLabel(tpl, "a.b(", en, "node-red")).toBe("");
  });
  it("row title: '<name> (<type label>)' with a localized bracket style, or just the type label", () => {
    expect(JSON.parse(readFileSync(join(ROOT, "plugin/locales/en-US/enebular.json"), "utf8")).values.rowTitle).toBe("__name__ (__type__)");
    expect(JSON.parse(readFileSync(join(ROOT, "plugin/locales/ja/enebular.json"), "utf8")).values.rowTitle).toBe("__name__（__type__）");
    expect(html).toContain('name ? t("values.rowTitle", { name: name, type: tlabel }) : tlabel');
  });
});

describe("node icon swatch", () => {
  it("uses the editor's public helpers, is aria-hidden and degrades to an empty swatch", () => {
    expect(html).toContain("RED.utils.getNodeIcon(def || {}, node || { type: type })");
    expect(html).toContain("RED.utils.createIconElement(");
    expect(html).toContain('.attr("aria-hidden", "true")');
    expect(html).toMatch(/catch \(e\) \{ sw\.empty\(\); \}/);
    expect(html).toContain("RED.nodes.node(nodeId)");
  });
});

describe("fieldLabelFromTemplate edge cases", () => {
  it("an explicit ns:key that misses falls back (i18next answers with the key without its namespace)", () => {
    const tpl = `<label for="node-input-a"><span data-i18n="other:label.a"></span></label>`;
    const tr = (full: string) => full.slice(full.indexOf(":") + 1); // the miss answer: the key with the namespace removed
    expect(fieldLabel(tpl, "a", tr, "node-red")).toBe("");
  });
  it("decodes &amp; last: '&amp;lt;' is the text '&lt;', not '<'", () => {
    const tpl = `<label for="node-input-a">Fish &amp;lt; Chips &amp; Peas &lt;b&gt;</label>`;
    expect(fieldLabel(tpl, "a", (k) => k, "node-red")).toBe("Fish &lt; Chips & Peas <b>");
  });
  it("text is decoded exactly once: '&amp;lt;b&amp;gt;' stays the literal text '&lt;b&gt;' when no data-i18n entry resolves", () => {
    const miss = (k: string) => k;
    expect(fieldLabel(`<label for="node-input-a" data-i18n="x.none">&amp;lt;b&amp;gt;</label>`, "a", miss, "node-red")).toBe("&lt;b&gt;");
    expect(fieldLabel(`<label for="node-input-a"><span data-i18n="x.none">&amp;lt;b&amp;gt;</span></label>`, "a", miss, "node-red")).toBe("&lt;b&gt;");
    expect(fieldLabel(`<label for="node-input-a">&amp;lt;b&amp;gt;</label>`, "a", miss, "node-red")).toBe("&lt;b&gt;");
    // a translated text and its surroundings are each decoded once too
    const tr = (k: string) => (k === "node-red:x.t" ? "Fish &amp;lt; Chips" : k);
    expect(fieldLabel(`<label for="node-input-a">&amp;amp; <span data-i18n="x.t"></span></label>`, "a", tr, "node-red")).toBe("&amp; Fish &lt; Chips");
  });
  it("a \\u0001 in the template cannot forge a token (it is stripped; a missing piece is empty)", () => {
    const tpl = `<label for="node-input-a">A\u00010\u0001B <span data-i18n="x.t"></span>\u00019\u0001</label>`;
    const tr = (k: string) => (k === "node-red:x.t" ? "T" : k);
    expect(fieldLabel(tpl, "a", tr, "node-red")).toBe("A0B T 9");
    expect(html).toContain('pieces[Number(i)] ?? ""');
  });
  it("[append] / [prepend] add the translation to the existing text; [title] is an attribute and not text", () => {
    const tr = (k: string) => ({ "node-red:x.suffix": " (secret)", "node-red:x.prefix": "My ", "node-red:x.tip": "TIP" } as Record<string, string>)[k] ?? k;
    expect(fieldLabel(`<label for="node-input-a"><span data-i18n="[append]x.suffix">Token</span></label>`, "a", tr, "node-red")).toBe("Token (secret)");
    expect(fieldLabel(`<label for="node-input-a"><span data-i18n="[prepend]x.prefix">Token</span></label>`, "a", tr, "node-red")).toBe("My Token");
    expect(fieldLabel(`<label for="node-input-a"><span data-i18n="[title]x.tip">Token</span></label>`, "a", tr, "node-red")).toBe("Token");
    expect(fieldLabel(`<label for="node-input-a" data-i18n="[append]x.suffix">Token</label>`, "a", tr, "node-red")).toBe("Token (secret)");
  });
  it("the template cache only keeps non-empty templates", () => {
    expect(html).toContain("if (src) tplCache[type] = src;");
    expect(html).toContain("else return key;");
  });
});
