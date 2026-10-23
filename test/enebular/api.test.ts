import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EnebularClient } from '../../src/enebular/client';
import * as api from '../../src/enebular/api';
import { fakeFetch } from '../helpers/fakeFetch';

const cfg = { baseUrl: 'https://enebular.test/api/v1', email: 'e', password: 'p' };
const base = 'https://enebular.test/api/v1';

function setup(reply: unknown = {}) {
  const f = fakeFetch((c) => (c.url.endsWith('/auth/login') ? { status: 200, body: { token: 't' } } : { status: 200, body: reply }));
  return { client: new EnebularClient(cfg, f.fetchImpl), calls: f.calls };
}

describe('api routes', () => {
  it('listProjects GETs /projects', async () => {
    const { client, calls } = setup([{ id: 'p1' }]);
    expect(await api.listProjects(client)).toEqual([{ id: 'p1' }]);
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects` });
  });

  it('listFlows GETs /projects/:pid/flows', async () => {
    const { client, calls } = setup([]);
    await api.listFlows(client, 'p1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/flows` });
  });

  it('getFlow unwraps assetItem.sourceCode', async () => {
    const { client, calls } = setup({
      assetItem: { sourceCode: { flow: [{ id: 'n1', type: 'inject' }], packages: { a: '1' }, credentialIds: ['c'] }, updatedAt: '2026-01-01' },
    });
    const res = await api.getFlow(client, 'p1', 'f1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/flows/f1` });
    expect(res).toEqual({ flow: [{ id: 'n1', type: 'inject' }], packages: { a: '1' }, credentialIds: ['c'], updatedAt: '2026-01-01' });
  });

  it('getFlow defaults missing fields', async () => {
    const { client } = setup({ assetItem: { sourceCode: {} } });
    expect(await api.getFlow(client, 'p1', 'f1')).toEqual({ flow: [], packages: {}, credentialIds: [], updatedAt: undefined });
  });

  it('putFlowSource PUTs {flow, packages, credentialIds: []}', async () => {
    const { client, calls } = setup();
    const flow = [{ id: 'n1', type: 'inject' }];
    await api.putFlowSource(client, 'p1', 'f1', { flow, packages: { x: '1' } });
    expect(calls[1]).toMatchObject({
      method: 'PUT',
      url: `${base}/projects/p1/flows/f1/source`,
      body: { flow, packages: { x: '1' }, credentialIds: [] },
    });
  });

  it('putFlowSource strips node credentials before sending', async () => {
    const { client, calls } = setup();
    await api.putFlowSource(client, 'p1', 'f1', { flow: [{ id: 'n1', type: 'mqtt', credentials: { password: 'secret' } }], packages: {} });
    expect(JSON.stringify(calls[1].body)).not.toContain('secret');
    expect((calls[1].body as { flow: Record<string, unknown>[] }).flow[0]).not.toHaveProperty('credentials');
  });

  it('listVersions GETs flows/:fid/versions', async () => {
    const { client, calls } = setup([]);
    await api.listVersions(client, 'p1', 'f1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/flows/f1/versions` });
  });

  it('getVersion finds the version in the paged version list (there is no GET versions/:vid)', async () => {
    const pages: Record<string, unknown> = {
      '1': { items: [{ id: 'v9', sourceCode: { flow: [] } }], size: 2, pageCount: 2, pageLen: 1 },
      '2': { items: [{ id: 'v1', sourceCode: { flow: [{ id: 'n', type: 't' }] } }], size: 2, pageCount: 2, pageLen: 1 },
    };
    const f = fakeFetch((c) => (c.url.endsWith('/auth/login') ? { status: 200, body: { token: 't' } } : { status: 200, body: pages[new URL(c.url).searchParams.get('page') ?? ''] }));
    const client = new EnebularClient(cfg, f.fetchImpl);
    expect(await api.getVersion(client, 'p1', 'f1', 'v1')).toEqual({ flow: [{ id: 'n', type: 't' }] });
    expect(f.calls.slice(1).map((c) => c.url)).toEqual([`${base}/projects/p1/flows/f1/versions?page=1`, `${base}/projects/p1/flows/f1/versions?page=2`]);
    await expect(api.getVersion(client, 'p1', 'f1', 'nope')).rejects.toThrow(/not found/);
  });

  it('version titles over 30 characters are rejected before any request (enebular answers 400)', async () => {
    const { client, calls } = setup({ id: 'v1' });
    await expect(api.createVersion(client, 'p1', 'f1', 'x'.repeat(31), '')).rejects.toThrow(/invalid version title/);
    await expect(api.createFileVersion(client, 'p1', 'a1', 'x'.repeat(31), '')).rejects.toThrow(/invalid version title/);
    expect(calls).toHaveLength(0);
    expect(await api.createVersion(client, 'p1', 'f1', 'x'.repeat(30), '')).toEqual({ id: 'v1' });
  });

  it('createFileVersion posts to assets/:aid/versions', async () => {
    const { client, calls } = setup({ id: 'v1' });
    expect(await api.createFileVersion(client, 'p1', 'a1', 't', 'd')).toEqual({ id: 'v1' });
    expect(calls[1]).toMatchObject({ method: 'POST', url: `${base}/projects/p1/assets/a1/versions`, body: { title: 't', description: 'd' } });
  });

  it('createVersion posts title and description to flows/:fid/versions', async () => {
    const { client, calls } = setup({ id: 'v9' });
    expect(await api.createVersion(client, 'p1', 'f1', 'demo', 'desc')).toEqual({ id: 'v9' });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: `${base}/projects/p1/flows/f1/versions`,
      body: { title: 'demo', description: 'desc' },
    });
  });

  it('listAgents accepts an array or {items}', async () => {
    const a = { id: 'e1', deviceId: 'd1', identifier: 'd1', connectionId: 'c', title: 't' };
    expect(await api.listAgents(setup([a]).client, 'p1')).toEqual([a]);
    const s = setup({ items: [a] });
    expect(await api.listAgents(s.client, 'p1')).toEqual([a]);
    expect(s.calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/execution-environment/agent` });
  });

  it('getAgent unwraps device and lifts device.deviceInfo.envVariables', async () => {
    const { client, calls } = setup({ device: { id: 'a1', flowIsRunning: true, deviceInfo: { envVariables: { A: '1' } } }, userAcl: {} });
    const res = await api.getAgent(client, 'p1', 'a1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/execution-environment/agent/a1` });
    expect(res.envVariables).toEqual({ A: '1' });
    expect(res.id).toBe('a1');
    expect(res.flowIsRunning).toBe(true);
  });

  it('getAgent returns {} when the agent has no env set yet, and throws on an unexpected shape', async () => {
    expect((await api.getAgent(setup({ device: { id: 'a1', deviceInfo: {} } }).client, 'p1', 'a1')).envVariables).toEqual({});
    await expect(api.getAgent(setup({ id: 'a1', envVariables: { A: '1' } }).client, 'p1', 'a1')).rejects.toThrow(/deviceInfo/);
    await expect(api.getAgent(setup({ device: { id: 'a1', deviceInfo: { envVariables: [] } } }).client, 'p1', 'a1')).rejects.toThrow(/envVariables/);
  });

  it('putAgentEnv PUTs envVariables', async () => {
    const { client, calls } = setup();
    await api.putAgentEnv(client, 'p1', 'a1', { NRPE_PLUGIN: '1' });
    expect(calls[1]).toMatchObject({
      method: 'PUT',
      url: `${base}/projects/p1/execution-environment/agent/a1/env-variables`,
      body: { envVariables: { NRPE_PLUGIN: '1' } },
    });
  });

  it('getAgentLogs GETs logs/filter for the window and maps {message, timestamp}', async () => {
    const { client, calls } = setup({ events: [{ eventId: 'e', message: 'm', timestamp: 2, extra: 1 }, { timestamp: 3 }] });
    const res = await api.getAgentLogs(client, 'p1', 'a1', { startTime: 1000.7, endTime: 2000 });
    expect(calls[1].url).toBe(`${base}/projects/p1/execution-environment/agent/a1/logs/filter?startTime=1000&endTime=2000`);
    expect(res).toEqual({ events: [{ message: 'm', timestamp: 2 }, { message: '', timestamp: 3 }], truncated: false });
  });

  it('getAgentLogs unwraps the JSON envelope of agent-internal lines (verified shape)', async () => {
    const env = JSON.stringify({ module: 'asset-man', context: 'internal', level: 'info', message: 'Output: [enebular-plugin] install-ok 0.1.0' });
    const { client } = setup({ events: [{ message: env, timestamp: 1 }, { message: '23 Oct - [info] plain', timestamp: 2 }, { message: '{not json', timestamp: 3 }, { message: '{"level":"info"}', timestamp: 4 }] });
    expect((await api.getAgentLogs(client, 'p1', 'a1', { startTime: 0 })).events.map((l) => l.message)).toEqual([
      'Output: [enebular-plugin] install-ok 0.1.0', '23 Oct - [info] plain', '{not json', '{"level":"info"}',
    ]);
  });

  it('getAgentLogs follows nextToken and stops on a missing or repeated token', async () => {
    const pages: Record<string, unknown> = {
      '': { events: [{ message: 'a', timestamp: 1 }], nextToken: 'T1' },
      T1: { events: [], nextToken: 'T2/+' },
      'T2/+': { events: [{ message: 'b', timestamp: 2 }], nextToken: 'T2/+' },
    };
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return { status: 200, body: { token: 't' } };
      const tok = new URL(c.url).searchParams.get('nextToken') ?? '';
      return { status: 200, body: pages[tok] };
    });
    const client = new EnebularClient(cfg, f.fetchImpl);
    expect(await api.getAgentLogs(client, 'p1', 'a1', { startTime: 1, endTime: 9 })).toEqual({ events: [{ message: 'a', timestamp: 1 }, { message: 'b', timestamp: 2 }], truncated: false });
    expect(f.calls.slice(1).map((c) => new URL(c.url).searchParams.get('nextToken'))).toEqual([null, 'T1', 'T2/+']);
  });

  it('getAgentLogs caps the pages, sets truncated and merges the newest stream so the newest pubkey is not missed', async () => {
    let n = 0;
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return { status: 200, body: { token: 't' } };
      if (c.url.endsWith('/agent/a1/logs')) {
        // newest stream: an older duplicate of a page line, the newest pubkey, and a line outside the window
        return { status: 200, body: { logEventsInfo: { events: [
          { message: 'old', timestamp: 5 },
          { message: JSON.stringify({ context: 'service.node-red', message: '[enebular-plugin] pubkey NEWEST' }), timestamp: 900 },
          { message: 'after window', timestamp: 5000 },
        ] } } };
      }
      n++;
      return { status: 200, body: { events: n === 1 ? [{ message: 'old', timestamp: 5 }, { message: '[enebular-plugin] pubkey OLDER', timestamp: 6 }] : [], nextToken: `t${n}` } };
    });
    const res = await api.getAgentLogs(new EnebularClient(cfg, f.fetchImpl), 'p1', 'a1', { startTime: 1, endTime: 1000 });
    expect(n).toBe(api.LOG_MAX_PAGES);
    expect(res.truncated).toBe(true);
    expect(res.events).toEqual([
      { message: 'old', timestamp: 5 },
      { message: '[enebular-plugin] pubkey OLDER', timestamp: 6 },
      { message: '[enebular-plugin] pubkey NEWEST', timestamp: 900 },
    ]);
  });

  it('getAgentLogs returns [] when there are no events and rejects a bad window', async () => {
    expect(await api.getAgentLogs(setup({}).client, 'p1', 'a1', { startTime: 1 })).toEqual({ events: [], truncated: false });
    await expect(api.getAgentLogs(setup({}).client, 'p1', 'a1', { startTime: NaN })).rejects.toThrow(/invalid log window/);
  });

  it('deployFlow posts to deploys/flow', async () => {
    const { client, calls } = setup();
    await api.deployFlow(client, 'p1', { assetId: 'f1', assetVersionId: 'v1', targetIds: ['a1'] });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: `${base}/projects/p1/execution-environment/agent/deploys/flow`,
      body: { assetId: 'f1', assetVersionId: 'v1', targetIds: ['a1'] },
    });
  });

  it('deployFile posts to deploys/file', async () => {
    const { client, calls } = setup();
    await api.deployFile(client, 'p1', { assetId: 'x', assetVersionId: 'v', targetIds: ['a1'] });
    expect(calls[1]).toMatchObject({
      method: 'POST',
      url: `${base}/projects/p1/execution-environment/agent/deploys/file`,
      body: { assetId: 'x', assetVersionId: 'v', targetIds: ['a1'] },
    });
  });

  it('getAgentDeploys GETs agent/:id/deploys', async () => {
    const { client, calls } = setup([]);
    await api.getAgentDeploys(client, 'p1', 'a1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/execution-environment/agent/a1/deploys` });
  });

  it('deleteAsset DELETEs /projects/:pid/assets/:aid', async () => {
    const { client, calls } = setup();
    await api.deleteAsset(client, 'p1', 'x1');
    expect(calls[1]).toMatchObject({ method: 'DELETE', url: `${base}/projects/p1/assets/x1` });
  });

  it('uploadFileAsset: upload-info, storage PUT, then create with exec config', async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return { status: 200, body: { token: 't' } };
      if (c.url.endsWith('/assets/upload-info')) return { status: 200, body: { key: 'k1', url: 'https://s3.test/put' } };
      if (c.url.startsWith('https://s3.test')) return { status: 200 };
      return { status: 200, body: { id: 'new-asset' } };
    });
    const client = new EnebularClient(cfg, f.fetchImpl);
    const res = await api.uploadFileAsset(client, 'p1', {
      name: 'install.sh',
      data: Buffer.from('abc'),
      destPath: 'plugin',
      exec: { args: '--x', maxTime: 1800 },
    });
    expect(res).toEqual({ assetId: 'new-asset' });
    const integrity = createHash('sha256').update('abc').digest('base64');
    expect(f.calls[1]).toMatchObject({
      method: 'POST',
      url: `${base}/projects/p1/assets/upload-info`,
      body: { contentType: 'application/octet-stream', integrity, objKey: null, projectId: 'p1' },
    });
    expect(f.calls[2]).toMatchObject({ method: 'PUT', url: 'https://s3.test/put' });
    expect(f.calls[3]).toMatchObject({
      method: 'POST',
      url: `${base}/projects/p1/assets?type=file`,
      body: {
        title: 'install.sh',
        type: 'file',
        projectId: 'p1',
        role: 'user',
        fileSize: 3,
        sourceCode: {
          name: 'install.sh',
          type: 'file',
          destPath: 'plugin',
          fileTypeConfig: {
            src: 'internal',
            internalSrcConfig: { stored: true, key: 'k1' },
            filename: 'install.sh',
            integrity,
            size: 3,
            exec: true,
            execConfig: { args: '--x', envs: '', maxTime: 1800 },
          },
        },
      },
    });
  });

  it('uploadFileAsset fails when storage upload fails', async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return { status: 200, body: { token: 't' } };
      if (c.url.endsWith('/assets/upload-info')) return { status: 200, body: { key: 'k', url: 'https://s3.test/put' } };
      return { status: 500 };
    });
    const client = new EnebularClient(cfg, f.fetchImpl);
    await expect(
      api.uploadFileAsset(client, 'p1', { name: 'a', data: Buffer.from('x'), destPath: 'd', exec: { args: '', maxTime: 1 } }),
    ).rejects.toThrow(/500/);
  });

  it('uploadFileAsset refuses a non-https presigned URL before any PUT', async () => {
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return { status: 200, body: { token: 't' } };
      if (c.url.endsWith('/assets/upload-info')) return { status: 200, body: { key: 'k', url: 'http://s3.test/put' } };
      return { status: 200, body: {} };
    });
    const client = new EnebularClient(cfg, f.fetchImpl);
    await expect(
      api.uploadFileAsset(client, 'p1', { name: 'a', data: Buffer.from('x'), destPath: 'd', exec: { args: '', maxTime: 1 } }),
    ).rejects.toThrow(/non-https upload URL/);
    expect(f.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(f.calls.some((c) => c.url.includes('s3.test'))).toBe(false);
  });

  it('uploadFileAsset gives the storage PUT its own (longer) timeout', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const fetchImpl = (async (u: string, init: RequestInit = {}) => {
      seen.push(init.signal ?? undefined);
      const url = String(u);
      const body = url.endsWith('/auth/login') ? { token: 't' } : url.endsWith('/upload-info') ? { key: 'k', url: 'https://s3.test/put' } : { id: 'AS1' };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const client = new EnebularClient({ ...cfg, uploadTimeoutMs: 20, timeoutMs: 10_000 }, fetchImpl);
    await api.uploadFileAsset(client, 'p1', { name: 'a', data: Buffer.from('x'), destPath: 'd', exec: { args: '', maxTime: 1 } });
    expect(seen.every((s) => s instanceof AbortSignal)).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(seen.map((s) => s!.aborted)).toEqual([false, false, true, false]); // only the storage PUT (20 ms) has expired
  });
});
