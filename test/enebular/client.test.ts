import { describe, expect, it } from 'vitest';
import { EnebularClient, EnebularAuthError, EnebularHttpError, EnebularTimeoutError, describeError, REQUEST_TIMEOUT_MS } from '../../src/enebular/client';
import { fakeFetch } from '../helpers/fakeFetch';

const cfg = { baseUrl: 'https://enebular.test/api/v1', email: 'demo@example.com', password: 'pw' };
const isLogin = (u: string) => u.endsWith('/auth/login');

describe('EnebularClient', () => {
  it('logs in once and sends Bearer token', async () => {
    const { fetchImpl, calls } = fakeFetch((c) =>
      isLogin(c.url) ? { status: 200, body: { token: 'jwt-1' } } : { status: 200, body: { ok: true } },
    );
    const client = new EnebularClient(cfg, fetchImpl);
    await client.request('GET', '/projects/p1');
    await client.request('GET', '/projects/p1/assets');

    expect(calls.filter((c) => isLogin(c.url))).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://enebular.test/api/v1/auth/login',
      body: { email: 'demo@example.com', password: 'pw', policy: false },
    });
    expect(calls[1].headers.authorization).toBe('Bearer jwt-1');
    expect(calls[2].headers.authorization).toBe('Bearer jwt-1');
  });

  it('sends x-source: enebular-webui on login and API calls', async () => {
    const { fetchImpl, calls } = fakeFetch((c) =>
      isLogin(c.url) ? { status: 200, body: { token: 't' } } : { status: 200, body: {} },
    );
    await new EnebularClient(cfg, fetchImpl).request('GET', '/projects/p1');
    expect(calls.map((c) => c.headers['x-source'])).toEqual(['enebular-webui', 'enebular-webui']);
  });

  it('retries once after 401: re-login, PUT exactly twice', async () => {
    let logins = 0;
    let puts = 0;
    const { fetchImpl, calls } = fakeFetch((c) => {
      if (isLogin(c.url)) return { status: 200, body: { token: `jwt-${++logins}` } };
      puts++;
      return puts === 1 ? { status: 401 } : { status: 200, body: { ok: true } };
    });
    const client = new EnebularClient(cfg, fetchImpl);
    const res = await client.request<{ ok: boolean }>('PUT', '/projects/p1/flows/f1/source', { flow: [] });

    expect(res).toEqual({ ok: true });
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
    expect(logins).toBe(2);
    expect(calls.at(-1)!.headers.authorization).toBe('Bearer jwt-2');
  });

  it('throws EnebularAuthError on two consecutive 401s', async () => {
    const { fetchImpl } = fakeFetch((c) => (isLogin(c.url) ? { status: 200, body: { token: 't' } } : { status: 401 }));
    await expect(new EnebularClient(cfg, fetchImpl).request('GET', '/projects/p1')).rejects.toBeInstanceOf(EnebularAuthError);
  });

  it('throws EnebularAuthError when login fails', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 403, body: { message: 'no' } }));
    await expect(new EnebularClient(cfg, fetchImpl).request('GET', '/x')).rejects.toBeInstanceOf(EnebularAuthError);
  });

  it('throws EnebularHttpError with status and body on non-2xx', async () => {
    const { fetchImpl } = fakeFetch((c) =>
      isLogin(c.url) ? { status: 200, body: { token: 't' } } : { status: 404, body: { message: 'Asset not found' } },
    );
    const err = (await new EnebularClient(cfg, fetchImpl).request('GET', '/projects/p1/assets/x').catch((e) => e)) as EnebularHttpError;
    expect(err).toBeInstanceOf(EnebularHttpError);
    expect(err.status).toBe(404);
    expect(err.body).toEqual({ message: 'Asset not found' });
    expect(err.message).toContain('Asset not found');
  });

  it('appends query parameters', async () => {
    const { fetchImpl, calls } = fakeFetch((c) =>
      isLogin(c.url) ? { status: 200, body: { token: 't' } } : { status: 200, body: {} },
    );
    await new EnebularClient(cfg, fetchImpl).request('GET', '/projects/p1/logs', undefined, { keyword: 'OTA' });
    expect(calls[1].url).toBe('https://enebular.test/api/v1/projects/p1/logs?keyword=OTA');
  });

  it('rejects non-https baseUrl', () => {
    expect(() => new EnebularClient({ ...cfg, baseUrl: 'http://enebular.test/api/v1' })).toThrow(/https/);
  });
});

describe('EnebularClient.authenticate', () => {
  it('logs in once and reuses the token; throws on bad credentials', async () => {
    const ok = fakeFetch((c) => (c.url.endsWith('/auth/login') ? { status: 200, body: { token: 'T' } } : { status: 200, body: {} }));
    const c = new EnebularClient({ baseUrl: 'https://x/api/v1', email: 'a', password: 'b' }, ok.fetchImpl);
    await c.authenticate();
    await c.request('GET', '/anything');
    expect(ok.calls.filter((x) => x.url.endsWith('/auth/login'))).toHaveLength(1);
    expect(ok.calls[1].headers.authorization).toBe('Bearer T');
    const bad = fakeFetch(() => ({ status: 401, body: {} }));
    await expect(new EnebularClient({ baseUrl: 'https://x/api/v1', email: 'a', password: 'b' }, bad.fetchImpl).authenticate()).rejects.toThrow(EnebularAuthError);
  });
});

describe('EnebularClient timeouts', () => {
  /** A fetch that never answers unless its signal aborts. */
  const hanging = (calls: string[]) =>
    ((u: string, init: RequestInit = {}) => {
      calls.push(String(u));
      if (String(u).endsWith('/auth/login')) return Promise.resolve(new Response(JSON.stringify({ token: 't' }), { status: 200 }));
      return new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener('abort', () => rej(init.signal!.reason));
      });
    }) as typeof fetch;

  it('aborts a hanging request with EnebularTimeoutError', async () => {
    const calls: string[] = [];
    const c = new EnebularClient({ ...cfg, timeoutMs: 50 }, hanging(calls));
    const t0 = Date.now();
    const err = await c.request('GET', '/projects').catch((e) => e);
    expect(err).toBeInstanceOf(EnebularTimeoutError);
    expect(err.message).toBe('enebular GET /projects timed out after 50 ms');
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls).toHaveLength(2); // login + the one request, no retry
  });

  it('defaults to 30 s per request', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(new EnebularClient(cfg).timeoutMs).toBe(30_000);
    expect(new EnebularClient(cfg).uploadTimeoutMs).toBe(300_000);
  });
});

describe('describeError', () => {
  it('reduces an enebular HTTP error to method, path and status', () => {
    const e = new EnebularHttpError(500, { message: 'secret echo' }, 'PUT', '/projects/p/x');
    expect(describeError(e)).toBe('enebular PUT /projects/p/x failed with 500');
    expect(describeError(new AggregateError([e, new Error('b')], 'agg secret echo'))).toBe('enebular PUT /projects/p/x failed with 500; b');
    expect(describeError(new Error('plain'))).toBe('plain');
  });
});
