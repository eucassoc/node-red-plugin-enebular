import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Node } from "../enebular/api";

/** New array, same order, with the `credentials` property removed from every node. */
export function stripCredentials(flow: Node[]): Node[] {
  return flow.map((n) => {
    const { credentials: _credentials, ...rest } = n;
    return rest as Node;
  });
}

/** Equal ignoring credentials and node order (matched by id), deep-comparing the rest. */
export function sameFlow(a: Node[], b: Node[]): boolean {
  const index = (f: Node[]) => new Map(stripCredentials(f).map((n) => [String(n.id), n]));
  const ma = index(a);
  const mb = index(b);
  if (a.length !== b.length || ma.size !== a.length || mb.size !== b.length) return false;
  for (const [id, n] of ma) {
    const o = mb.get(id);
    if (!o || !isDeepStrictEqual(n, o)) return false;
  }
  return true;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, canonical(x)]));
  return v;
}
/** Hash of a flow under the same normalization as sameFlow: credentials removed, nodes ordered by id, keys sorted. */
export function flowHash(flow: Node[]): string {
  const nodes = stripCredentials(flow).slice().sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(canonical(nodes))).digest("hex");
}
