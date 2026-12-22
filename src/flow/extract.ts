import { isDeepStrictEqual } from "node:util";
import type { Node } from "../enebular/api";
import { stripCredentials } from "./sanitize";

/**
 * Which part of the editor is an enebular flow. An enebular flow is opened as its own tab(s) next to the user's flows,
 * so the plugin has to tell its nodes apart from everything else in the editor:
 * - `tabs`: the flow's tabs (every node whose `z` is one of them belongs to it, groups and flow-scoped config nodes too);
 * - `extras`: its nodes without a tab (config nodes and subflow definitions), kept even when no node uses them.
 * Config nodes and subflows that the tabs' nodes refer to are found by following the references, so a config node the
 * user adds while editing the flow is part of it.
 */
export type Membership = { tabs: string[]; extras: string[] };

const z = (n: Node): string => (typeof n.z === "string" ? n.z : "");
const isTab = (n: Node) => n.type === "tab";

/** The membership of a whole flow as enebular has it (or as it was just saved). */
export function membershipOf(flow: Node[]): Membership {
  return {
    tabs: flow.filter(isTab).map((n) => String(n.id)),
    extras: flow.filter((n) => !isTab(n) && !z(n)).map((n) => String(n.id)),
  };
}

/** Every string inside a node except its own id: where references to config nodes and subflows live. */
function refs(n: Node, out: Set<string>): void {
  const walk = (v: unknown, top: boolean, key?: string) => {
    if (top && (key === "id" || key === "credentials")) return;
    if (typeof v === "string") out.add(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, false));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, false, k);
  };
  for (const [k, v] of Object.entries(n)) walk(v, true, k);
  if (typeof n.type === "string" && n.type.startsWith("subflow:")) out.add(n.type.slice("subflow:".length));
}

/**
 * Closure over `all`: starting from `seed` ids (tabs, or any node), adds the nodes inside the containers (tabs and
 * subflows) in the set, and the tab-less nodes (config nodes, subflow definitions) referred to by nodes in the set.
 */
function closure(all: Node[], seed: Iterable<string>): Set<string> {
  const byId = new Map(all.map((n) => [String(n.id), n]));
  const tabless = new Set(all.filter((n) => !isTab(n) && !z(n)).map((n) => String(n.id)));
  const children = new Map<string, string[]>();
  for (const n of all) if (z(n)) (children.get(z(n)) ?? children.set(z(n), []).get(z(n))!).push(String(n.id));
  const set = new Set<string>();
  const todo = [...seed].filter((id) => byId.has(id));
  while (todo.length) {
    const id = todo.pop()!;
    if (set.has(id)) continue;
    set.add(id);
    for (const c of children.get(id) ?? []) todo.push(c);
    const r = new Set<string>();
    refs(byId.get(id)!, r);
    for (const x of r) if (tabless.has(x) && !set.has(x)) todo.push(x);
  }
  return set;
}

/** The nodes of the enebular flow described by `m`, in the editor's order. */
export function extractFlow(all: Node[], m: Membership): Node[] {
  const ids = closure(all, [...m.tabs, ...m.extras]);
  return all.filter((n) => ids.has(String(n.id)));
}

/** True when none of the flow's tabs is in the editor any more (it has tabs, but the user deleted them all). */
export function tabsGone(all: Node[], m: Membership): boolean {
  if (!m.tabs.length) return false;
  const have = new Set(all.filter(isTab).map((n) => String(n.id)));
  return !m.tabs.some((t) => have.has(t));
}

/**
 * Adds an editor tab to the enebular flow, or takes one out. Taking a tab out also drops the flow's tab-less extras
 * (config nodes, subflows) that only that tab used, so they are no longer sent; the nodes stay in the editor.
 */
export function changeTab(all: Node[], m: Membership, tabId: string, add: boolean): Membership {
  const tab = all.find((n) => String(n.id) === tabId);
  if (!tab || !isTab(tab)) throw new Error("no such tab in this editor");
  if (add) return m.tabs.includes(tabId) ? m : { tabs: [...m.tabs, tabId], extras: [...m.extras] };
  if (!m.tabs.includes(tabId)) return m;
  const tabs = m.tabs.filter((t) => t !== tabId);
  if (!tabs.length) throw new Error("cannot remove the last tab");
  const before = closure(all, [tabId]);
  const after = closure(all, tabs);
  return { tabs, extras: m.extras.filter((e) => !before.has(e) || after.has(e)) };
}

/** Some of the enebular flow's node ids are used by other, different nodes in the editor. */
export class IdCollisionError extends Error {
  constructor(readonly count: number) {
    super(`node ids in use: ${count}`);
    this.name = "IdCollisionError";
  }
}

const same = (a: Node, b: Node) => isDeepStrictEqual(stripCredentials([a])[0], stripCredentials([b])[0]);

/**
 * The editor's flows after opening `incoming` as tab(s) of its own. Only one enebular flow is open at a time, and nothing
 * of the user's own is removed:
 * - `remove`: the memberships to take out first: the open enebular flow (when another one is opened) and this flow's
 *   own earlier copy (when it is opened again). Config nodes and subflows that the user's own flows still use stay;
 * - `legacy`: an editor from 0.1.1, where the whole editor was this flow: nodes with the same ids are replaced, the
 *   rest stays;
 * - a node of `incoming` whose id the editor already uses for an identical node is shared (kept once); for a
 *   different node, opening is refused (IdCollisionError) rather than overwriting the user's node.
 * An enebular flow without a tab gets a new tab (labelled `label`), so that it has a place in the editor.
 * Returns the full flow set to deploy and the new membership.
 */
export function mergeForOpen(
  local: Node[],
  incoming: Node[],
  o: { remove?: Membership[]; legacy?: boolean; label: string; newId: () => string },
): { flows: Node[]; membership: Membership; added: Node[] } {
  const inIds = new Set(incoming.map((n) => String(n.id)));
  let mine = new Set<string>();
  for (const m of o.remove ?? []) for (const id of closure(local, [...m.tabs, ...m.extras])) mine.add(id);
  if (o.legacy) for (const n of local) if (inIds.has(String(n.id))) mine.add(String(n.id));
  // Config nodes and subflows of the old copy that the user's own nodes use stay (unless the new copy brings them).
  if (mine.size) {
    const others = local.filter((n) => !mine.has(String(n.id))).map((n) => String(n.id));
    for (const id of closure(local, others)) if (!inIds.has(id)) mine.delete(id);
  }
  const kept = local.filter((n) => !mine.has(String(n.id)));
  const keptById = new Map(kept.map((n) => [String(n.id), n]));
  let collisions = 0;
  const added: Node[] = [];
  for (const n of incoming) {
    const k = keptById.get(String(n.id));
    if (!k) added.push(n);
    else if (!same(k, n)) collisions++;
    // identical: shared with the user's flows, kept once
  }
  if (collisions) throw new IdCollisionError(collisions);
  if (!incoming.some(isTab)) {
    const tab = { id: o.newId(), type: "tab", label: o.label, disabled: false, info: "" } as Node;
    // Nodes whose tab is missing from the enebular flow are put on the new tab; subflow contents keep their subflow.
    const subflows = new Set(incoming.filter((n) => n.type === "subflow").map((n) => String(n.id)));
    const placed = added.map((n) => (z(n) && !subflows.has(z(n)) ? ({ ...n, z: tab.id } as Node) : n));
    return { flows: [...kept, tab, ...placed], membership: { tabs: [String(tab.id)], extras: membershipOf(incoming).extras }, added: [tab, ...placed] };
  }
  return { flows: [...kept, ...added], membership: membershipOf(incoming), added };
}
