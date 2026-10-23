export type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };
export type Reply = { status: number; body?: unknown };

/** Scripted fetch: each call takes the next reply whose matcher accepts the request. */
export function fakeFetch(handler: (call: Call, index: number) => Reply | Promise<Reply>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    let body: unknown = init.body;
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: Call = { method: (init.method ?? 'GET').toUpperCase(), url: String(input), headers, body };
    calls.push(call);
    const reply = await handler(call, calls.length - 1);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
