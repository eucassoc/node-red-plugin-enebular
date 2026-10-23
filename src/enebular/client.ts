export type ClientConfig = { baseUrl: string; email: string; password: string };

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

  private async login(): Promise<string> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-source': X_SOURCE },
      // policy:false = no new privacy-policy consent is given here.
      body: JSON.stringify({ email: this.cfg.email, password: this.cfg.password, policy: false }),
    });
    const body = await readBody(res);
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
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-source': X_SOURCE,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 401) {
        this.token = undefined;
        continue;
      }
      const resBody = await readBody(res);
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
