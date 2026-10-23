export type ClientConfig = {
  baseUrl: string;
  email: string;
  password: string;
  /** Per-request timeout for enebular API calls (default 30 s). */
  timeoutMs?: number;
  /** Timeout for the upload to the presigned storage URL (default 5 min). */
  uploadTimeoutMs?: number;
};

export const REQUEST_TIMEOUT_MS = 30_000;
export const UPLOAD_TIMEOUT_MS = 5 * 60_000;

export class EnebularHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly method: string,
    readonly path: string,
  ) {
    const detail =
      body && typeof body === 'object' && 'message' in body ? String((body as { message: unknown }).message) : JSON.stringify(body);
    super(`${method} ${path} failed with ${status}: ${detail}`);
    this.name = 'EnebularHttpError';
  }
}

export class EnebularAuthError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'EnebularAuthError';
  }
}

export class EnebularTimeoutError extends Error {
  constructor(readonly method: string, readonly path: string, ms: number) {
    super(`enebular ${method} ${path} timed out after ${ms} ms`);
    this.name = 'EnebularTimeoutError';
  }
}

const isAbort = (e: unknown) => {
  const n = (e as { name?: string })?.name;
  return n === 'TimeoutError' || n === 'AbortError';
};

/**
 * Error text that is safe to show in job details and logs: an enebular HTTP error is reduced to method, path and
 * status (its body can echo request data); other errors keep their message.
 */
export function describeError(e: unknown): string {
  if (e instanceof EnebularHttpError) return `enebular ${e.method} ${e.path} failed with ${e.status}`;
  if (e instanceof AggregateError) return e.errors.map(describeError).join('; ');
  return e instanceof Error ? e.message : String(e);
}

// Without this header the API treats the caller as the retired desktop editor (probe-results #1).
const X_SOURCE = 'enebular-webui';

/** Thin HTTP client for enebular's internal API, authenticating with the user's JWT. */
export class EnebularClient {
  private token: string | undefined;

  constructor(
    readonly cfg: ClientConfig,
    readonly fetchImpl: typeof fetch = fetch,
  ) {
    if (!/^https:\/\//i.test(cfg.baseUrl)) throw new Error(`baseUrl must use https: ${cfg.baseUrl}`);
  }

  /** Performs the login now and keeps the token (used to verify credentials). */
  async authenticate(): Promise<void> {
    await this.login();
  }

  get timeoutMs(): number {
    return this.cfg.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }
  get uploadTimeoutMs(): number {
    return this.cfg.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
  }

  /** fetch + body read under one timeout; an abort becomes EnebularTimeoutError. */
  async timedFetch(url: string, init: RequestInit, method: string, path: string, ms: number = this.timeoutMs): Promise<{ status: number; ok: boolean; body: unknown }> {
    try {
      const res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });
      return { status: res.status, ok: res.ok, body: await readBody(res) };
    } catch (e) {
      if (isAbort(e)) throw new EnebularTimeoutError(method, path, ms);
      throw e;
    }
  }

  private async login(): Promise<string> {
    const res = await this.timedFetch(`${this.cfg.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-source': X_SOURCE },
      // policy:false = no new privacy-policy consent is given here.
      body: JSON.stringify({ email: this.cfg.email, password: this.cfg.password, policy: false }),
    }, 'POST', '/auth/login');
    const body = res.body;
    if (!res.ok) throw new EnebularAuthError(`login failed with ${res.status}`);
    const token = ((body ?? {}) as Record<string, unknown>).token;
    if (typeof token !== 'string') throw new EnebularAuthError('login response has no token');
    this.token = token;
    return token;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
    const url = `${this.cfg.baseUrl}${path}${qs}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = this.token && attempt === 0 ? this.token : await this.login();
      const res = await this.timedFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-source': X_SOURCE,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, method, path);
      if (res.status === 401) {
        this.token = undefined;
        continue;
      }
      const resBody = res.body;
      if (!res.ok) throw new EnebularHttpError(res.status, resBody, method, path);
      return resBody as T;
    }
    throw new EnebularAuthError(`${method} ${path} rejected with 401 after re-login`);
  }
}

async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
