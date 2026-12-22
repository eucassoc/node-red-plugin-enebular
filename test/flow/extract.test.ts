import { describe, it, expect } from "vitest";
import { extractFlow, IdCollisionError, membershipOf, mergeForOpen, tabsGone } from "../../src/flow/extract";

const ids = (f: { id: string }[]) => f.map((n) => n.id);
let n = 0;
const newId = () => `new${++n}`;

// The user's own flows: a tab with a node using their own broker, and a subflow.
const USER = [
  { id: "ut", type: "tab", label: "mine" },
  { id: "ub", type: "mqtt-broker", broker: "home" },
  { id: "us", type: "subflow", name: "S" },
  { id: "usn", type: "function", z: "us" },
  { id: "un", type: "mqtt in", z: "ut", broker: "ub", wires: [["ui"]] },
  { id: "ui", type: "subflow:us", z: "ut" },
];
// An enebular flow: one tab, a config node, an unused config node, a group.
const ENE = [
  { id: "et", type: "tab", label: "enebular" },
  { id: "eb", type: "mqtt-broker", broker: "cloud" },
  { id: "eu", type: "ui-base", name: "unused" },
  { id: "eg", type: "group", z: "et", nodes: ["en"] },
  { id: "en", type: "mqtt in", z: "et", g: "eg", broker: "eb" },
];

describe("mergeForOpen", () => {
  it("adds the enebular flow after the user's flows and keeps all of them", () => {
    const r = mergeForOpen(USER, ENE, { label: "x", newId });
    expect(ids(r.flows)).toEqual([...ids(USER), ...ids(ENE)]);
    expect(r.membership).toEqual({ tabs: ["et"], extras: ["eb", "eu"] });
  });

  it("opening the same flow again replaces only its own nodes; user-used config stays", () => {
    // The user's node started using the enebular broker; the enebular flow was then changed on enebular.
    const local = [...USER.map((x) => (x.id === "un" ? { ...x, broker: "eb" } : x)), ...ENE, { id: "en2", type: "debug", z: "et" }];
    const remote = [ENE[0], { ...ENE[1], broker: "cloud2" }, ENE[4]];
    const r = mergeForOpen(local, remote, { remove: [membershipOf(ENE)], label: "x", newId });
    // en2 (local only) and eg, eu are gone; eb is replaced by enebular's version; the user's nodes are untouched
    expect(ids(r.flows).sort()).toEqual([...ids(USER), "et", "eb", "en"].sort());
    expect(r.flows.find((x) => x.id === "eb")!.broker).toBe("cloud2");
  });

  it("keeps a removed config node when only the user's flows still use it", () => {
    const local = [...USER.map((x) => (x.id === "un" ? { ...x, broker: "eb" } : x)), ...ENE];
    const remote = [ENE[0], { id: "en", type: "debug", z: "et" }]; // enebular no longer has eb
    const r = mergeForOpen(local, remote, { remove: [membershipOf(ENE)], label: "x", newId });
    expect(ids(r.flows)).toContain("eb");
    expect(ids(r.flows)).not.toContain("eu");
  });

  it("opening another enebular flow removes the open one's tabs, never the user's", () => {
    const local = [...USER, ...ENE];
    const other = [{ id: "ot", type: "tab", label: "other" }, { id: "on", type: "debug", z: "ot" }];
    const r = mergeForOpen(local, other, { remove: [membershipOf(ENE)], label: "x", newId });
    expect(ids(r.flows)).toEqual([...ids(USER), "ot", "on"]);
  });

  it("shares an identical node and refuses a different node with the same id", () => {
    const local = [...USER, { id: "eb", type: "mqtt-broker", broker: "cloud" }];
    const r = mergeForOpen(local, ENE, { label: "x", newId });
    expect(ids(r.flows).filter((i) => i === "eb")).toHaveLength(1);
    const clash = [...USER, { id: "en", type: "debug", z: "ut" }];
    expect(() => mergeForOpen(clash, ENE, { label: "x", newId })).toThrow(IdCollisionError);
  });

  it("an editor from 0.1.1 (no record, same flow linked): same ids are replaced, other nodes stay", () => {
    const local = [...ENE.map((x) => (x.id === "en" ? { ...x, topic: "old" } : x)), { id: "extra", type: "tab" }];
    const r = mergeForOpen(local, ENE, { legacy: true, label: "x", newId });
    expect(ids(r.flows).sort()).toEqual([...ids(ENE), "extra"].sort());
    expect(r.flows.find((x) => x.id === "en")!.topic).toBeUndefined();
  });

  it("gives a flow without a tab a new tab of its own", () => {
    const r = mergeForOpen(USER, [{ id: "c", type: "mqtt-broker" }, { id: "o", type: "debug", z: "gone" }], { label: "Empty", newId: () => "nt" });
    expect(r.flows.find((x) => x.id === "nt")).toMatchObject({ type: "tab", label: "Empty" });
    expect(r.flows.find((x) => x.id === "o")!.z).toBe("nt");
    expect(r.membership).toEqual({ tabs: ["nt"], extras: ["c"] });
    expect(mergeForOpen(USER, [], { label: "E", newId: () => "nt2" }).membership).toEqual({ tabs: ["nt2"], extras: [] });
  });
});

describe("extractFlow", () => {
  it("picks the flow's tabs, their nodes, the config nodes and subflows they use, and its tab-less extras", () => {
    const all = [
      ...USER,
      ...ENE,
      { id: "new", type: "mqtt-broker", broker: "added while editing" },
      { id: "en3", type: "mqtt out", z: "et", broker: "new" },
      { id: "en4", type: "subflow:us", z: "et" },
    ];
    const got = ids(extractFlow(all, membershipOf(ENE)));
    expect(got).toEqual(["us", "usn", "et", "eb", "eu", "eg", "en", "new", "en3", "en4"]);
    expect(got).not.toContain("ut");
    expect(got).not.toContain("ub");
  });
  it("tabsGone only when the flow had tabs and all are gone", () => {
    expect(tabsGone(USER, membershipOf(ENE))).toBe(true);
    expect(tabsGone([...USER, ...ENE], membershipOf(ENE))).toBe(false);
    expect(tabsGone(USER, { tabs: [], extras: ["eb"] })).toBe(false);
  });
});
