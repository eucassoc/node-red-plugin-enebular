/**
 * Probe the enebular routes this plugin uses against the real service (demo project only).
 *
 *   ENV_FILE=/path/to/.env npx tsx scripts/probe.ts read            read-only checks
 *   ENV_FILE=/path/to/.env npx tsx scripts/probe.ts write           creates a throw-away flow ("nrpe-e2e-probe-*")
 *                                                                   and a file asset (never deployed), checks
 *                                                                   versions, then deletes both
 *   ENV_FILE=/path/to/.env npx tsx scripts/probe.ts raw GET /projects/:pid/...   one ad-hoc call (":pid", ":aid" expand)
 *
 * Needs ENEBULAR_EMAIL, ENEBULAR_PASSWORD, ENEBULAR_PROJECT_ID, ENEBULAR_AGENT_ID (id or device id); ENEBULAR_FLOW_ID
 * is optional (read-only use). Output shows response *shapes*; secrets and the .env values are redacted.
 * Raw responses are written to PROBE_OUT (default: $TMPDIR/nrpe-probe), never into the repository.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnebularClient } from "../src/enebular/client";
import * as api from "../src/enebular/api";

if (process.env.ENV_FILE) process.loadEnvFile(process.env.ENV_FILE);
const env = (k: string, optional = false): string => {
  const v = process.env[k];
  if (!v && !optional) throw new Error(`missing ${k}`);
  return v ?? "";
};

const email = env("ENEBULAR_EMAIL");
const password = env("ENEBULAR_PASSWORD");
const pid = env("ENEBULAR_PROJECT_ID");
const agentRef = env("ENEBULAR_AGENT_ID");
const demoFlow = env("ENEBULAR_FLOW_ID", true);
const outDir = process.env.PROBE_OUT || join(tmpdir(), "nrpe-probe");
mkdirSync(outDir, { recursive: true, mode: 0o700 });

const c = new EnebularClient({ baseUrl: "https://enebular.com/api/v1", email, password });

// Values from .env are replaced by placeholders in anything printed.
const placeholders: [string, string][] = [
  [password, "<password>"],
  [email, "<email>"],
  [pid, "<projectId>"],
  [agentRef, "<agentRef>"],
  ...(demoFlow ? ([[demoFlow, "<demoFlowId>"]] as [string, string][]) : []),
];
const SECRET_KEY = /pass|token|secret|authorization|^key$|credential|privateKey|url$/i;

function scrub(s: string): string {
  let out = s;
  for (const [v, p] of placeholders) if (v) out = out.split(v).join(p);
  return out.replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, "<jwt>");
}

/** Shape of a value: types, array lengths, env-variable names without values. */
function shape(v: unknown, key = "", depth = 0): unknown {
  if (key === "envVariables" && v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, `<${String(x).length} chars>`]));
  }
  if (SECRET_KEY.test(key) && v !== null && typeof v !== "object" && typeof v !== "boolean") return "<redacted>";
  if (Array.isArray(v)) return v.length ? [shape(v[0], key, depth + 1), `…${v.length} items`] : [];
  if (v && typeof v === "object") {
    if (depth >= 4) return "{…}";
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, k, depth + 1)]));
  }
  if (typeof v === "string") return /^(status|type|state|deployStatus|actionType|title|assetType)$/.test(key) ? v : `string(${v.length})`;
  return v === null ? null : typeof v === "number" || typeof v === "boolean" ? v : typeof v;
}

let n = 0;
async function step<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
  const t0 = Date.now();
  const file = `${String(++n).padStart(2, "0")}-${name}.json`;
  try {
    const res = await fn();
    writeFileSync(join(outDir, file), JSON.stringify(res, null, 2) ?? "null", { mode: 0o600 });
    console.log(`OK   ${name} (${Date.now() - t0}ms)`);
    console.log(scrub(JSON.stringify(shape(res), null, 1)).split("\n").slice(0, 60).join("\n"));
    return res;
  } catch (e) {
    console.log(`FAIL ${name} (${Date.now() - t0}ms): ${scrub((e as Error).message)}`);
    return undefined;
  }
}

async function resolveAgentId(): Promise<string> {
  const list = await api.listAgents(c, pid);
  const hit = list.find((a) => a.id === agentRef || a.deviceId === agentRef || a.identifier === agentRef);
  if (!hit) throw new Error("agent from ENEBULAR_AGENT_ID not found in the project");
  placeholders.push([hit.id, "<agentId>"], [hit.deviceId, "<deviceId>"]);
  return hit.id;
}

const expand = (p: string, aid: string) => p.replace(":pid", encodeURIComponent(pid)).replace(":aid", encodeURIComponent(aid));

async function read(aid: string): Promise<void> {
  await step("projects", () => api.listProjects(c));
  await step("flows", () => api.listFlows(c, pid));
  await step("agents", () => api.listAgents(c, pid));
  await step("agent", () => api.getAgent(c, pid, aid));
  await step("agent-deploys", () => api.getAgentDeploys(c, pid, aid));
  await step("assets", () => c.request("GET", `/projects/${encodeURIComponent(pid)}/assets`));
  await step("agent-logs", async () => {
    const { events, truncated } = await api.getAgentLogs(c, pid, aid, { startTime: Date.now() - 15 * 60_000 });
    return { count: events.length, truncated, first: events[0]?.timestamp, last: events.at(-1)?.timestamp };
  });
  if (demoFlow) {
    const vs = await step("demo-flow-versions", () => api.listVersions(c, pid, demoFlow));
    const first = (vs as { items?: { id?: string }[] } | undefined)?.items?.[0]?.id;
    if (first) await step("demo-flow-version", () => api.getVersion(c, pid, demoFlow, first).then((v) => ({ nodes: v.flow.length })));
  }
}

async function write(): Promise<void> {
  const title = `nrpe-e2e-probe-${Date.now()}`;
  const created = await step("create-flow", () => c.request<{ id: string }>("POST", `/projects/${encodeURIComponent(pid)}/flows`, { title, description: "node-red-plugin-enebular probe", projectId: pid }));
  if (!created) return;
  const fid = created.id;
  placeholders.push([fid, "<probeFlowId>"]);
  try {
    const flow = [
      { id: "probe-tab", type: "tab", label: "probe" },
      { id: "probe-inject", type: "inject", z: "probe-tab", wires: [["probe-debug"]] },
      { id: "probe-debug", type: "debug", z: "probe-tab", wires: [] },
    ] as api.Node[];
    await step("put-flow-source", () => api.putFlowSource(c, pid, fid, { flow, packages: {} }));
    const v = await step("create-flow-version", () => api.createVersion(c, pid, fid, "probe", "probe"));
    await step("flow-versions", () => api.listVersions(c, pid, fid));
    if (v?.id) {
      await step("get-flow-version-raw", () => c.request("GET", `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions/${encodeURIComponent(v.id)}`));
      await step("get-flow-version", () => api.getVersion(c, pid, fid, v.id).then((r) => ({ nodes: r.flow.length })));
    }

    const file = await step("upload-file-asset", () =>
      api.uploadFileAsset(c, pid, { name: "nrpe-e2e-probe.sh", data: Buffer.from("#!/bin/sh\necho probe\n"), destPath: "nrpe-probe", exec: { args: "", maxTime: 60 } }),
    );
    if (file) {
      placeholders.push([file.assetId, "<probeAssetId>"]);
      await step("file-asset", () => c.request("GET", `/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(file.assetId)}`));
      await step("create-file-version", () => api.createFileVersion(c, pid, file.assetId, "probe", "probe"));
      await step("delete-asset", () => api.deleteAsset(c, pid, file.assetId));
      await step("assets-after-delete", async () => {
        const all = await c.request<unknown>("GET", `/projects/${encodeURIComponent(pid)}/assets`);
        return { stillListed: JSON.stringify(all).includes(file.assetId) };
      });
    }
  } finally {
    await step("delete-flow", () => c.request("DELETE", `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}`));
    await step("flows-after-delete", async () => ({ stillListed: JSON.stringify(await api.listFlows(c, pid)).includes(fid) }));
  }
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const aid = await resolveAgentId();
  if (cmd === "read") await read(aid);
  else if (cmd === "write") await write();
  else if (cmd === "raw") await step("raw", () => c.request(args[0], expand(args[1], aid), args[2] ? JSON.parse(args[2]) : undefined));
  else {
    console.error("usage: probe.ts read | write | raw METHOD PATH [JSON]");
    process.exitCode = 1;
  }
  console.log(`raw responses: ${outDir}`);
}

main().catch((e) => {
  console.error(scrub(String((e as Error)?.message ?? e)));
  process.exitCode = 1;
});
