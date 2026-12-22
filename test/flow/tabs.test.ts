import { describe, it, expect } from "vitest";
import { changeTab, extractFlow } from "../../src/flow/extract";

const ALL = [
  { id: "et", type: "tab", label: "enebular" },
  { id: "eb", type: "mqtt-broker" },
  { id: "en", type: "mqtt in", z: "et", broker: "eb" },
  { id: "ut", type: "tab", label: "mine" },
  { id: "ub", type: "mqtt-broker" },
  { id: "un", type: "mqtt in", z: "ut", broker: "ub" },
  { id: "uu", type: "mqtt out", z: "ut", broker: "eb" },
];
const M = { tabs: ["et"], extras: ["eb"] };
const ids = (f: { id: string }[]) => f.map((n) => n.id);

describe("changeTab", () => {
  it("adds a local tab: its nodes and the config nodes they use become part of the flow", () => {
    const m = changeTab(ALL, M, "ut", true);
    expect(m).toEqual({ tabs: ["et", "ut"], extras: ["eb"] });
    expect(ids(extractFlow(ALL, m))).toEqual(ids(ALL));
    expect(changeTab(ALL, m, "ut", true)).toBe(m);
  });
  it("removes a tab: config nodes only it used drop out, shared ones stay", () => {
    const both = { tabs: ["et", "ut"], extras: ["eb", "ub"] };
    const m = changeTab(ALL, both, "ut", false);
    expect(m).toEqual({ tabs: ["et"], extras: ["eb"] });
    expect(ids(extractFlow(ALL, m))).toEqual(["et", "eb", "en"]);
  });
  it("refuses the last tab, a missing tab and a non-tab", () => {
    expect(() => changeTab(ALL, M, "et", false)).toThrow("cannot remove the last tab");
    expect(() => changeTab(ALL, M, "nope", true)).toThrow("no such tab");
    expect(() => changeTab(ALL, M, "eb", true)).toThrow("no such tab");
  });
});
