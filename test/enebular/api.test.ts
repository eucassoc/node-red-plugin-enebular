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

  it('getVersion GETs flows/:fid/versions/:vid and returns the flow', async () => {
    const { client, calls } = setup({ assetItem: { sourceCode: { flow: [{ id: 'n', type: 't' }] } } });
    const res = await api.getVersion(client, 'p1', 'f1', 'v1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/flows/f1/versions/v1` });
    expect(res).toEqual({ flow: [{ id: 'n', type: 't' }] });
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

  it('getAgent GETs the agent and returns envVariables', async () => {
    const { client, calls } = setup({ id: 'a1', envVariables: { A: '1' } });
    const res = await api.getAgent(client, 'p1', 'a1');
    expect(calls[1]).toMatchObject({ method: 'GET', url: `${base}/projects/p1/execution-environment/agent/a1` });
    expect(res.envVariables).toEqual({ A: '1' });
  });

  it('putAgentEnv PUTs envVariables', async () => {
    const { client, calls } = setup();
    await api.putAgentEnv(client, 'p1', 'a1', { ENEBULAR_PLUGIN: '1' });
    expect(calls[1]).toMatchObject({
      method: 'PUT',
      url: `${base}/projects/p1/execution-environment/agent/a1/env-variables`,
      body: { envVariables: { ENEBULAR_PLUGIN: '1' } },
    });
  });

  it('getAgentLogs returns {message, timestamp} events from the latest stream', async () => {
    const { client, calls } = setup({ logEventsInfo: { events: [{ message: 'm', timestamp: 2, extra: 1 }, { timestamp: 3 }] } });
    const res = await api.getAgentLogs(client, 'p1', 'a1');
    expect(calls[1].url).toBe(`${base}/projects/p1/execution-environment/agent/a1/logs`);
    expect(res).toEqual([{ message: 'm', timestamp: 2 }, { message: '', timestamp: 3 }]);
  });

  it('getAgentLogs returns [] when there are no events', async () => {
    expect(await api.getAgentLogs(setup({}).client, 'p1', 'a1')).toEqual([]);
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
});
