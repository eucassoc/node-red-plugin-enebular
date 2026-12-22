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
    expect(ja.deploy.blockedDirty).toBe("まず Node-RED でデプロイしてください（未確定の変更は実行環境にデプロイされません）");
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
    expect(ja.conflict.reopen).toBe("enebular の内容を開き直す");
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
    expect(html).toMatch(/setUnsaved\(\{ flowId: payload\.flowId, payload: payload \}\)/);
    expect(html).toContain('t("conflict.unsaved")');
    expect(html).toContain('j.error === "conflict"');
  });
});

describe("review fixes", () => {
  it("the deploy dialog's conflict cancel leaves the same persistent warning as save-on-deploy", () => {
    const dlg = html.slice(html.indexOf("function deployDialog(version)"), html.indexOf("function installDialog"));
    expect(dlg).toMatch(/cancel: function \(\) \{[\s\S]{0,400}setUnsaved\(\{ flowId: fid, payload: \{ flowId: fid, flows: fl, packages: collectPackages\(fl\) \} \}\);\s*render\(\)/);
  });
  it("the unsaved warning is kept in sessionStorage inside try/catch", () => {
    expect(html).toMatch(/function loadUnsaved\(\) \{\s*try \{[^}]*sessionStorage\.getItem\(UNSAVED_KEY\)/);
    expect(html).toMatch(/function setUnsaved\(v\) \{[\s\S]*?try \{[^}]*sessionStorage\.setItem\(UNSAVED_KEY[\s\S]*?catch/);
  });
  it("the dirty-editor block applies to deploy-current only, not to rolling back a version", () => {
    expect(html).toContain("var gate = version ? null : deployGate(RED.nodes.dirty());");
    expect(html).toContain("var g = version ? null : deployGate(RED.nodes.dirty());");
  });
  it("ja: 配信 is used only for credentials; deploy wording for flows and versions", () => {
    const lines = Object.entries(flat(ja)).filter(([, v]) => v.includes("配信"));
    for (const [k, v] of lines) expect(v, k).toMatch(/認証情報/);
    expect(ja.versions.deployThis).toBe("このバージョンをデプロイ");
  });
  it("conflict text says 'opened or last saved' in both languages", () => {
    expect(en.conflict.message).toMatch(/opened or last saved/);
    expect(ja.conflict.message).toMatch(/開いたあと、または最後に保存したあと/);
  });
  it("one-time baseline notice is shown from /status notices", () => {
    expect(html).toContain('indexOf("baseline-adopted")');
    expect(en.notice.baselineAdopted).toBeTruthy();
  });
});
function flat(o: any, p = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) typeof v === "object" ? Object.assign(out, flat(v, p + k + ".")) : (out[p + k] = String(v));
  return out;
}

describe("unsaved-warning keep/drop decision", () => {
  function load(): (e: any, open: string | null) => boolean {
    const m = html.match(/\/\/ <unsaved>([\s\S]*?)\/\/ <\/unsaved>/);
    expect(m).not.toBeNull();
    return new Function(`${m![1]}; return keepUnsaved;`)();
  }
  const entry = { flowId: "F1", payload: { flowId: "F1", flows: [], packages: {} } };
  it("keeps the entry only for the same open flow", () => {
    const keep = load();
    expect(keep(entry, "F1")).toBe(true);
    expect(keep(entry, "F2")).toBe(false); // another flow was opened
    expect(keep(entry, null)).toBe(false); // nothing open (restore, logout, project switch)
    expect(keep(null, "F1")).toBe(false);
    expect(keep({ payload: entry.payload }, "F1")).toBe(false); // an old entry without a flowId
  });
  it("is cleared on the success paths of open / new / restore-backup / project / logout (not before the request), and the deploy dialog's cancel only records a clean editor", () => {
    for (const call of ['api("POST", "open"', 'api("POST", "flows"', 'api("POST", "restore-backup"', 'api("POST", "project"', 'api("POST", "logout"']) {
      const i = html.indexOf(call);
      expect(i).toBeGreaterThan(0);
      expect(html.slice(i, i + 700)).toContain("setUnsaved(null)"); // after the request answered
      expect(html.slice(Math.max(0, i - 300), i)).not.toContain("setUnsaved(null)"); // and not before it is sent
    }
    expect(html).toMatch(/if \(RED\.nodes\.dirty\(\) \|\| !S\.status \|\| !S\.status\.openFlow\) return;/);
    expect(html).toContain("sendSave({ flowId: st.openFlow.id,");
  });
});

describe("late confirmation in the UI", () => {
  it("keeps polling a finished job every 15 s while recheckPending, and releases the buttons at the end of the job", () => {
    expect(html).toContain("if (j.recheckPending) setTimeout(tick, 15000);");
    expect(html).toMatch(/function release\(\) \{ if \(!released\)/);
    expect(html).toContain('"acked-late": [tk("cred.ackedLate"), "good"]');
    expect(html).toContain('j.recheckPending && p.cred === "timeout"');
  });
  it("labels exist in both catalogs", () => {
    expect(en.cred.ackedLate).toBe("done (confirmation arrived late)");
    expect(en.cred.lateWaiting).toBe("waiting for late confirmation");
    expect(ja.cred.ackedLate).toBe("完了（確認が遅れて届きました）");
    expect(ja.cred.lateWaiting).toBe("確認待ち（後から届くことがあります）");
  });
});

describe("plugin update button and superseded label", () => {
  it("agents that have the plugin get an update button that reuses the install job, with a restart confirm", () => {
    expect(html).toContain('btn(t("agents.updatePlugin"), "enb-guard", function () { installDialog(a, true); })');
    expect(html).toContain('update ? t("install.updateConfirm") : t("install.confirm")');
    expect(html).toContain('"agents/" + encodeURIComponent(a.id) + "/install"');
    expect(html).toContain('t("agents.pluginVersion", { version: a.pluginVersion })');
    expect(ja.agents.updatePlugin).toBe("プラグインを更新");
    expect(en.agents.updatePlugin).toBe("update plugin");
    expect(ja.install.updateConfirm).toMatch(/再起動/);
    expect(en.install.updateConfirm).toMatch(/restarts Node-RED/);
  });
  it("superseded has its own label in both languages", () => {
    expect(html).toContain('superseded: [tk("cred.superseded"), "bad"]');
    expect(ja.cred.superseded).toBe("新しいデプロイに置き換えられました");
    expect(en.cred.superseded).toBe("superseded by a newer deploy");
  });
});

describe("flow changed notification", () => {
  it("offers only close (no retry) and drops the unsaved entry", () => {
    const i = html.indexOf('xhr.responseJSON.error === "flow changed"');
    const seg = html.slice(i, i + 600);
    expect(seg).toContain('buttons: [{ text: t("common.close")');
    expect(seg).not.toContain("common.retry");
    expect(seg).toContain("setUnsaved(null)");
  });
});
