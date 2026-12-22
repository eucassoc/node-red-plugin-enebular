import { createHash } from 'node:crypto';
import type { EnebularClient } from './client';
import { stripCredentials } from '../flow/sanitize';

export type Node = Record<string, unknown> & { id: string; type: string };
export type AgentRef = { id: string; deviceId: string; identifier: string; connectionId: string; title: string };
export type FlowSource = { flow: Node[]; packages: Record<string, string> };
export type DeployArgs = { assetId: string; assetVersionId: string; targetIds: string[] };

// Every route and response shape here was checked against production enebular with scripts/probe.ts
// (2026-10-21 for mcp-enebular, 2026-10-23 for this plugin; see docs/e2e-results.md).

const agentBase = (pid: string) => `/projects/${encodeURIComponent(pid)}/execution-environment/agent`;

type SourceCodeResponse = { assetItem?: { sourceCode?: Record<string, unknown>; updatedAt?: string } };

/** Array of { id, title, projectRole, ... } (verified). */
export function listProjects(c: EnebularClient) {
  return c.request<unknown>('GET', '/projects');
}

/** Array of { id, title, type: "flow", updatedAt, ... } (verified). */
export function listFlows(c: EnebularClient, pid: string) {
  return c.request<unknown>('GET', `/projects/${encodeURIComponent(pid)}/flows`);
}

/** Flow asset: { assetItem: { sourceCode: { flow, packages, credentialIds }, ... } } (verified). */
export async function getFlow(c: EnebularClient, pid: string, fid: string) {
  const res = await c.request<SourceCodeResponse>('GET', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}`);
  const sc = res?.assetItem?.sourceCode ?? {};
  return {
    flow: (sc.flow ?? []) as Node[],
    packages: (sc.packages ?? {}) as Record<string, string>,
    credentialIds: (sc.credentialIds ?? []) as string[],
    updatedAt: res?.assetItem?.updatedAt,
  };
}

/**
 * Creates an empty flow in the project: POST /projects/:pid/flows {title, description, projectId} returns { id, ... }
 * (the call scripts/probe.ts makes; checked against production enebular on 2026-10-23, docs/e2e-results.md 3.1).
 */
export async function createFlow(c: EnebularClient, pid: string, title: string, description = ''): Promise<{ id: string }> {
  const r = await c.request<Record<string, unknown>>('POST', `/projects/${encodeURIComponent(pid)}/flows`, { title, description, projectId: pid });
  const id = r?.id ?? (r?.assetItem as { id?: unknown })?.id ?? (r?.item as { id?: unknown })?.id;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('flow created but no id in response');
  return { id };
}

/** Deletes a flow and its versions: DELETE /projects/:pid/flows/:fid (the call scripts/probe.ts makes to clean up). */
export function deleteFlow(c: EnebularClient, pid: string, fid: string) {
  return c.request<unknown>('DELETE', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}`);
}

/** The server stores the request body itself as the flow's sourceCode (verified). Node credentials are never sent. */
export function putFlowSource(c: EnebularClient, pid: string, fid: string, src: FlowSource) {
  const flow = stripCredentials(src.flow);
  return c.request<unknown>('PUT', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/source`, { flow, packages: src.packages, credentialIds: [] });
}

export type VersionItem = { id: string; title?: string; comment?: string; version?: number; createdAt?: string; sourceCode?: { flow?: Node[]; packages?: Record<string, string> } };
export type VersionPage = { items: VersionItem[]; size?: number; pageCount?: number; pageLen?: number };

/** { items: [{ id, title, comment, version, createdAt, sourceCode: { flow, ... } }], size, pageCount, pageLen } (verified; 10 per page). */
export function listVersions(c: EnebularClient, pid: string, fid: string, page?: number) {
  return c.request<VersionPage>(
    'GET',
    `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions`,
    undefined,
    page ? { page: String(page) } : undefined,
  );
}

/**
 * There is no GET .../versions/:vid (404, verified), but each item of the version list carries its sourceCode,
 * so the version is looked up in the list, page by page.
 */
export async function getVersion(c: EnebularClient, pid: string, fid: string, vid: string) {
  for (let page = 1; page <= 100; page++) {
    const res = await listVersions(c, pid, fid, page);
    const hit = (res?.items ?? []).find((v) => v?.id === vid);
    if (hit) return { flow: (hit.sourceCode?.flow ?? []) as Node[] };
    if (!res?.items?.length || page >= (res.pageCount ?? 1)) break;
  }
  throw new Error(`version ${vid} not found`);
}

/** All versions of a flow (every page, capped), each with its sourceCode. */
export async function listAllVersions(c: EnebularClient, pid: string, fid: string): Promise<VersionItem[]> {
  const out: VersionItem[] = [];
  for (let page = 1; page <= 100; page++) {
    const res = await listVersions(c, pid, fid, page);
    out.push(...(res?.items ?? []));
    if (!res?.items?.length || page >= (res.pageCount ?? 1)) break;
  }
  return out;
}

/** enebular rejects a version title over 30 characters with 400 "Exceeded number of characters" (verified, flows and files). */
export const VERSION_TITLE_MAX = 30;
function checkTitle(title: string): void {
  if ([...title].length > VERSION_TITLE_MAX) throw new Error(`invalid version title: at most ${VERSION_TITLE_MAX} characters`);
}

/** Returns the new version { id, version, sourceCode, ... } (verified; an empty flow is rejected with 400). */
export async function createVersion(c: EnebularClient, pid: string, fid: string, title: string, description: string) {
  checkTitle(title);
  return c.request<{ id: string; sourceCode?: { flow?: Node[] } }>('POST', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions`, { title, description });
}

/** File assets version under /assets/:aid/versions (flows use /flows/:fid/versions); returns { id, version, ... } (verified). */
export async function createFileVersion(c: EnebularClient, pid: string, assetId: string, title: string, description: string) {
  checkTitle(title);
  return c.request<{ id: string }>('POST', `/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(assetId)}/versions`, { title, description });
}

export async function listAgents(c: EnebularClient, pid: string): Promise<AgentRef[]> {
  const res = await c.request<unknown>('GET', agentBase(pid));
  return (Array.isArray(res) ? res : ((res as { items?: unknown[] })?.items ?? [])) as AgentRef[];
}

export type AgentDetail = Record<string, unknown> & { id?: string; envVariables: Record<string, string>; flowIsRunning?: boolean };

/**
 * GET agent/:id returns { device: { id, status, deviceInfo: { envVariables?, ... }, flowIsRunning, deployStatus, ... }, userAcl }
 * (verified). The env set lives at device.deviceInfo.envVariables and is absent while empty. Returns the device with
 * envVariables lifted to the top. Throws if the response has no device/deviceInfo, so callers never PUT an env set
 * built from a misread (that would erase the agent's other variables).
 */
export async function getAgent(c: EnebularClient, pid: string, aid: string): Promise<AgentDetail> {
  const res = await c.request<{ device?: Record<string, unknown> }>('GET', `${agentBase(pid)}/${encodeURIComponent(aid)}`);
  const d = res?.device;
  const info = d?.deviceInfo as { envVariables?: Record<string, string> } | undefined;
  if (!d || typeof d !== 'object' || !info || typeof info !== 'object') throw new Error('unexpected agent response: no device.deviceInfo');
  const env = info.envVariables;
  if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env))) throw new Error('unexpected agent response: envVariables is not an object');
  return { ...d, envVariables: { ...(env ?? {}) } };
}

/** Replaces the whole env set (the agent removes names that are missing). Changing it restarts Node-RED on the agent. */
export function putAgentEnv(c: EnebularClient, pid: string, aid: string, env: Record<string, string>) {
  return c.request<unknown>('PUT', `${agentBase(pid)}/${encodeURIComponent(aid)}/env-variables`, { envVariables: env });
}

/**
 * logs/filter returns agent-internal lines as a JSON envelope (verified):
 * '{"module":"asset-man","context":"internal","level":"info","message":"Output: [enebular-plugin] install-ok 0.1.0"}'.
 * Node-RED service lines are plain text. Returns the inner message for an envelope, else the text itself.
 */
export function unwrapLogMessage(m: unknown): string {
  const s = String(m ?? '');
  if (!s.startsWith('{')) return s;
  try {
    const o = JSON.parse(s) as { message?: unknown };
    return o && typeof o === 'object' && typeof o.message === 'string' ? o.message : s;
  } catch {
    return s;
  }
}

export type LogWindow = { startTime: number; endTime?: number };
export type LogEvent = { message: string; timestamp: number };
/** truncated: the page cap was hit, so lines in the middle of the window may be missing (the newest stream is merged in). */
export type LogResult = { events: LogEvent[]; truncated: boolean };
export const LOG_MAX_PAGES = 20;

/**
 * Agent log events in [startTime, endTime] (ms; endTime defaults to now), oldest first (verified).
 * GET .../logs returns only the newest log stream, so lines are lost when a stream rolls over between polls;
 * GET .../logs/filter?startTime&endTime returns {events, nextToken} across streams. Follows nextToken
 * (at most LOG_MAX_PAGES pages; stops on a missing or repeated token). Lines reach enebular ~30-60 s late,
 * and enebular's pipeline can drop lines (verified), so callers must tolerate a missing line.
 * When the page cap is hit, the newest pages are the ones not read; the latest stream (GET .../logs) is then
 * merged in so the newest lines (e.g. the latest pubkey) are not missed, and `truncated` is set.
 */
export async function getAgentLogs(c: EnebularClient, pid: string, aid: string, w: LogWindow): Promise<LogResult> {
  const start = Math.floor(w.startTime);
  const end = Math.floor(w.endTime ?? Date.now());
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('invalid log window');
  const out: LogEvent[] = [];
  let token: string | undefined;
  let truncated = false;
  for (let page = 0; ; page++) {
    if (page >= LOG_MAX_PAGES) { truncated = true; break; }
    const q = `startTime=${start}&endTime=${end}${token ? `&nextToken=${encodeURIComponent(token)}` : ''}`;
    const res = await c.request<{ events?: { message?: string; timestamp?: number }[]; nextToken?: string | null }>(
      'GET',
      `${agentBase(pid)}/${encodeURIComponent(aid)}/logs/filter?${q}`,
    );
    for (const e of res?.events ?? []) out.push({ message: unwrapLogMessage(e.message), timestamp: e.timestamp ?? 0 });
    const next = typeof res?.nextToken === 'string' && res.nextToken ? res.nextToken : undefined;
    if (!next || next === token) break;
    token = next;
  }
  if (truncated) {
    const seen = new Set(out.map((e) => `${e.timestamp}\u0000${e.message}`));
    for (const e of await getLatestLogStream(c, pid, aid)) {
      if (e.timestamp < start || e.timestamp > end) continue;
      const k = `${e.timestamp}\u0000${e.message}`;
      if (!seen.has(k)) { seen.add(k); out.push(e); }
    }
    out.sort((a, b) => a.timestamp - b.timestamp);
  }
  return { events: out, truncated };
}

/** The newest log stream only (GET .../logs; verified shape {logEventsInfo: {events}}). */
export async function getLatestLogStream(c: EnebularClient, pid: string, aid: string): Promise<LogEvent[]> {
  const res = await c.request<{ logEventsInfo?: { events?: { message?: string; timestamp?: number }[] } }>(
    'GET',
    `${agentBase(pid)}/${encodeURIComponent(aid)}/logs`,
  );
  return (res?.logEventsInfo?.events ?? []).map((e) => ({ message: unwrapLogMessage(e.message), timestamp: e.timestamp ?? 0 }));
}

export function deployFlow(c: EnebularClient, pid: string, args: DeployArgs) {
  return c.request<unknown>('POST', `${agentBase(pid)}/deploys/flow`, args);
}

/** { deploys: [{ id, assetId, assetVersionId, status: "deployed" | ..., actionType, createdAt, updateTs, ... }] }, newest first (verified). */
export function getAgentDeploys(c: EnebularClient, pid: string, aid: string) {
  return c.request<unknown>('GET', `${agentBase(pid)}/${encodeURIComponent(aid)}/deploys`);
}

export function deployFile(c: EnebularClient, pid: string, args: DeployArgs) {
  return c.request<unknown>('POST', `${agentBase(pid)}/deploys/file`, args);
}

/**
 * Upload a file to enebular's storage and create a file asset, as the web UI does (verified). The server stores
 * fileTypeConfig.exec / execConfig as sent; the agent's file-asset.js reads them (exec runs after install).
 */
export async function uploadFileAsset(
  c: EnebularClient,
  pid: string,
  args: { name: string; data: Buffer; destPath: string; exec: { args: string; maxTime: number } },
  /** Called right before the create call (from then on an asset may exist even if this function throws). */
  onCreating?: () => void,
): Promise<{ assetId: string }> {
  const integrity = createHash('sha256').update(args.data).digest('base64');
  const contentType = 'application/octet-stream';
  const info = await c.request<{ url: string; key: string }>('POST', `/projects/${encodeURIComponent(pid)}/assets/upload-info`, {
    contentType,
    integrity,
    objKey: null,
    projectId: pid,
  });
  let storage: URL;
  try {
    storage = new URL(String(info?.url));
  } catch {
    throw new Error('upload-info returned no valid upload URL');
  }
  // The presigned URL comes from the API response: never send the installer anywhere but https.
  if (storage.protocol !== 'https:') throw new Error(`refusing a non-https upload URL (${storage.protocol})`);
  const put = await c.timedFetch(storage.href, { method: 'PUT', headers: { 'content-type': contentType }, body: new Uint8Array(args.data) }, 'PUT', '(storage upload)', c.uploadTimeoutMs);
  if (!put.ok) throw new Error(`file upload to storage failed with ${put.status}`);
  const fileTypeConfig = {
    src: 'internal',
    internalSrcConfig: { stored: true, key: info.key },
    filename: args.name,
    integrity,
    size: args.data.length,
    exec: true,
    execConfig: { args: args.exec.args, envs: '', maxTime: args.exec.maxTime },
  };
  onCreating?.();
  const created = await c.request<Record<string, unknown>>(
    'POST',
    `/projects/${encodeURIComponent(pid)}/assets`,
    {
      title: args.name,
      description: '',
      type: 'file',
      sourceCode: { name: args.name, type: 'file', fileTypeConfig, destPath: args.destPath },
      projectId: pid,
      role: 'user',
      fileSize: args.data.length,
    },
    { type: 'file' },
  );
  const id = created?.id ?? (created?.assetItem as { id?: string })?.id ?? (created?.item as { id?: string })?.id;
  if (typeof id !== 'string') throw new Error(`file asset created but no id in response: keys=${Object.keys(created ?? {})}`);
  return { assetId: id };
}

/** DELETE /projects/:pid/assets/:aid (verified: empty 200; the asset disappears from GET /projects/:pid/assets). */
export function deleteAsset(c: EnebularClient, pid: string, aid: string) {
  return c.request<unknown>('DELETE', `/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(aid)}`);
}
