import { createHash } from 'node:crypto';
import type { EnebularClient } from './client';
import { stripCredentials } from '../flow/sanitize';

export type Node = Record<string, unknown> & { id: string; type: string };
export type AgentRef = { id: string; deviceId: string; identifier: string; connectionId: string; title: string };
export type FlowSource = { flow: Node[]; packages: Record<string, string> };
export type DeployArgs = { assetId: string; assetVersionId: string; targetIds: string[] };

// Routes verified against production are listed in docs/probe-results.md (2026-10-21).
// Routes marked UNVERIFIED come from the api.xlsx spec only; confirm them in Task 10.

const agentBase = (pid: string) => `/projects/${encodeURIComponent(pid)}/execution-environment/agent`;

type SourceCodeResponse = { assetItem?: { sourceCode?: Record<string, unknown>; updatedAt?: string } };

// UNVERIFIED: confirm in Task 10 (api.xlsx: GET /projects)
export function listProjects(c: EnebularClient) {
  return c.request<unknown>('GET', '/projects');
}

// UNVERIFIED: confirm in Task 10 (api.xlsx: GET /projects/:pid/flows)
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

/** The server stores the request body itself as the flow's sourceCode (verified). Node credentials are never sent. */
export function putFlowSource(c: EnebularClient, pid: string, fid: string, src: FlowSource) {
  const flow = stripCredentials(src.flow);
  return c.request<unknown>('PUT', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/source`, { flow, packages: src.packages, credentialIds: [] });
}

export function listVersions(c: EnebularClient, pid: string, fid: string) {
  return c.request<unknown>('GET', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions`);
}

// UNVERIFIED: confirm in Task 10 (route and response shape assumed to mirror GET flows/:fid)
export async function getVersion(c: EnebularClient, pid: string, fid: string, vid: string) {
  const res = await c.request<SourceCodeResponse & { sourceCode?: { flow?: Node[] }; flow?: Node[] }>(
    'GET',
    `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions/${encodeURIComponent(vid)}`,
  );
  const flow = res?.assetItem?.sourceCode?.flow ?? res?.sourceCode?.flow ?? res?.flow ?? [];
  return { flow: flow as Node[] };
}

export function createVersion(c: EnebularClient, pid: string, fid: string, title: string, description: string) {
  return c.request<{ id: string }>('POST', `/projects/${encodeURIComponent(pid)}/flows/${encodeURIComponent(fid)}/versions`, { title, description });
}

// UNVERIFIED: confirm in Task 10 (file assets use /assets/:aid/versions as in mcp-enebular; flows use /flows/:fid/versions)
export function createFileVersion(c: EnebularClient, pid: string, assetId: string, title: string, description: string) {
  return c.request<{ id: string }>('POST', `/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(assetId)}/versions`, { title, description });
}

export async function listAgents(c: EnebularClient, pid: string): Promise<AgentRef[]> {
  const res = await c.request<unknown>('GET', agentBase(pid));
  return (Array.isArray(res) ? res : ((res as { items?: unknown[] })?.items ?? [])) as AgentRef[];
}

// UNVERIFIED: confirm in Task 10 (GET agent/:id is in the spec; the envVariables field in its response is assumed)
export function getAgent(c: EnebularClient, pid: string, aid: string) {
  return c.request<{ envVariables?: Record<string, string> } & Record<string, unknown>>('GET', `${agentBase(pid)}/${encodeURIComponent(aid)}`);
}

export function putAgentEnv(c: EnebularClient, pid: string, aid: string, env: Record<string, string>) {
  return c.request<unknown>('PUT', `${agentBase(pid)}/${encodeURIComponent(aid)}/env-variables`, { envVariables: env });
}

/** Latest log stream of the agent (verified); reflects with ~30-60s delay. */
export async function getAgentLogs(c: EnebularClient, pid: string, aid: string) {
  const res = await c.request<{ logEventsInfo?: { events?: { message?: string; timestamp?: number }[] } }>(
    'GET',
    `${agentBase(pid)}/${encodeURIComponent(aid)}/logs`,
  );
  return (res?.logEventsInfo?.events ?? []).map((e) => ({ message: String(e.message ?? ''), timestamp: e.timestamp ?? 0 }));
}

export function deployFlow(c: EnebularClient, pid: string, args: DeployArgs) {
  return c.request<unknown>('POST', `${agentBase(pid)}/deploys/flow`, args);
}

export function getAgentDeploys(c: EnebularClient, pid: string, aid: string) {
  return c.request<unknown>('GET', `${agentBase(pid)}/${encodeURIComponent(aid)}/deploys`);
}

export function deployFile(c: EnebularClient, pid: string, args: DeployArgs) {
  return c.request<unknown>('POST', `${agentBase(pid)}/deploys/file`, args);
}

/**
 * Upload a file to enebular's storage and create a file asset, as the web UI does (verified except exec).
 * UNVERIFIED: confirm in Task 10 — the exec / execConfig field names follow the agent's file-asset.js.
 */
export async function uploadFileAsset(
  c: EnebularClient,
  pid: string,
  args: { name: string; data: Buffer; destPath: string; exec: { args: string; maxTime: number } },
): Promise<{ assetId: string }> {
  const integrity = createHash('sha256').update(args.data).digest('base64');
  const contentType = 'application/octet-stream';
  const info = await c.request<{ url: string; key: string }>('POST', `/projects/${encodeURIComponent(pid)}/assets/upload-info`, {
    contentType,
    integrity,
    objKey: null,
    projectId: pid,
  });
  const put = await c.fetchImpl(info.url, { method: 'PUT', headers: { 'content-type': contentType }, body: new Uint8Array(args.data) });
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

// UNVERIFIED: confirm in Task 10 (api.xlsx: /projects/:pid/assets/:aid; DELETE method assumed)
export function deleteAsset(c: EnebularClient, pid: string, aid: string) {
  return c.request<unknown>('DELETE', `/projects/${encodeURIComponent(pid)}/assets/${encodeURIComponent(aid)}`);
}
