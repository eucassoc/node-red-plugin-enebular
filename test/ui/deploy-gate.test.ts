import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");
const html = readFileSync(join(ROOT, "plugin/enebular.html"), "utf8");
const en = JSON.parse(readFileSync(join(ROOT, "plugin/locales/en-US/enebular.json"), "utf8"));
const ja = JSON.parse(readFileSync(join(ROOT, "plugin/locales/ja/enebular.json"), "utf8"));

/** deployGate is delimited by markers in the sidebar script so it can be evaluated here. */
function loadGate(): (dirty: boolean) => string | null {
  const m = html.match(/\/\/ <gate>([\s\S]*?)\/\/ <\/gate>/);
  expect(m).not.toBeNull();
  return new Function("tk", `${m![1]}; return deployGate;`)((k: string) => k);
}

describe("deploy dialog gate (undeployed editor changes)", () => {
  it("blocks only while the editor has undeployed changes", () => {
    const gate = loadGate();
    expect(gate(true)).toBe("deploy.blockedDirty");
    expect(gate(false)).toBeNull();
  });
  it("the block message exists in both languages", () => {
    expect(en.deploy.blockedDirty).toBe("Deploy in Node-RED first (undeployed changes are not sent).");
    expect(ja.deploy.blockedDirty).toBe("まずNode-REDでデプロイしてください（未確定の変更は配信されません）");
  });
  it("is checked when the dialog opens and again on click, and RED.nodes.dirty() feeds it", () => {
    expect(html).toMatch(/deployGate\(RED\.nodes\.dirty\(\)\)/g);
    expect((html.match(/deployGate\(RED\.nodes\.dirty\(\)\)/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});

describe("deploy dialog flow", () => {
  const dlg = html.slice(html.indexOf("function deployDialog(version)"), html.indexOf("function installDialog"));
  it("the main path has no version select and posts to deploy-current; the rollback path posts the version to /deploy", () => {
    expect(dlg).not.toContain('el("select")');
    expect(dlg).toContain('api("POST", "deploy-current"');
    expect(dlg).toContain('api("POST", "deploy", { versionId: version.id');
  });
  it("each listed version offers 'deploy this version'", () => {
    expect(html).toMatch(/btn\(t\("versions\.deployThis"\)[\s\S]{0,80}deployDialog\(v\)/);
    expect(html).toMatch(/btn\(t\("common\.deploy"\)[\s\S]{0,80}deployDialog\(null\)/);
  });
});

describe("conflict choices in the sidebar", () => {
  it("offers reopen / overwrite / cancel in both languages, with the exact labels", () => {
    expect(ja.conflict.reopen).toBe("enebularの内容を開き直す");
    expect(ja.conflict.overwrite).toBe("手元の内容で上書き");
    expect(ja.common.cancel).toBe("キャンセル");
    expect(en.conflict.reopen).toBe("reopen from enebular");
    expect(en.conflict.overwrite).toBe("overwrite with local");
    expect(en.conflict.overwriteConfirm).toMatch(/will be lost/);
    expect(ja.conflict.overwriteConfirm).toMatch(/失われます/);
  });
  it("save-on-deploy and the deploy dialog use the same choices; overwrite saves with force:true; cancel leaves a persistent warning", () => {
    expect((html.match(/conflictChoices\(/g) ?? []).length).toBeGreaterThanOrEqual(3); // definition + 2 uses
    expect(html).toContain("{ force: true }");
    expect(html).toContain("body.force = true");
    expect(html).toMatch(/S\.unsaved = \{ payload: payload \}/);
    expect(html).toContain('t("conflict.unsaved")');
    expect(html).toContain('j.error === "conflict"');
  });
});
