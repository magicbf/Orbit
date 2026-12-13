import { describe, expect, it } from 'vitest';
import { createFetchTransport } from '../src/fetch-transport';
import type { SocketHandlers } from '../src/types';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

function headerOf(call: Call, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

type Listener = (ev: unknown) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly sent: string[] = [];
  closedWith: { code?: number } | undefined;
  private listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  send(text: string): void {
    this.sent.push(text);
  }

  close(code?: number): void {
    this.closedWith = code === undefined ? {} : { code };
  }

  emit(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

function newSocketEnv() {
  FakeWebSocket.instances = [];
  return FakeWebSocket as unknown as typeof WebSocket;
}

function recorder() {
  const log: unknown[][] = [];
  const handlers: SocketHandlers = {
    open: () => log.push(['open']),
    frame: (t) => log.push(['frame', t]),
    close: (c, r) => log.push(['close', c, r]),
    error: () => log.push(['error']),
  };
  return { log, handlers };
}

describe('createFetchTransport request', () => {
  it('resolves a 200 with parsed JSON', async () => {
    const f = fakeFetch(() => Response.json({ a: 1 }));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    const res = await t.request({ method: 'GET', path: '/v1/x' });
    expect(res).toEqual({ status: 200, body: { a: 1 } });
    expect('retryAfterSeconds' in res).toBe(false);
  });

  it('maps 204 to body undefined', async () => {
    const f = fakeFetch(() => new Response(null, { status: 204 }));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    expect(await t.request({ method: 'DELETE', path: '/v1/x' })).toEqual({ status: 204, body: undefined });
  });

  it('reads a 204 response to its end, so the browser does not report the request as cancelled', async () => {
    const res = new Response(null, { status: 204 });
    let read = false;
    const text = res.text.bind(res);
    res.text = () => {
      read = true;
      return text();
    };
    const t = createFetchTransport('http://h:1', { fetch: fakeFetch(() => res).fn });
    expect(await t.request({ method: 'POST', path: '/v1/x' })).toEqual({ status: 204, body: undefined });
    expect(read).toBe(true);
  });

  it('resolves a 500 with an HTML body as body undefined', async () => {
    const f = fakeFetch(() => new Response('<html>oops</html>', { status: 500 }));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    expect(await t.request({ method: 'GET', path: '/v1/x' })).toEqual({ status: 500, body: undefined });
  });

  it('reads retry-after when it is a non-negative integer', async () => {
    const f = fakeFetch(
      () => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }),
    );
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    expect((await t.request({ method: 'GET', path: '/v1/x' })).retryAfterSeconds).toBe(7);
  });

  it('accepts retry-after 0', async () => {
    const f = fakeFetch(() => new Response('{}', { status: 429, headers: { 'retry-after': '0' } }));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    expect((await t.request({ method: 'GET', path: '/v1/x' })).retryAfterSeconds).toBe(0);
  });

  it.each(['abc', '-3', '1.5', '', '7s', 'Wed, 21 Oct 2026 07:28:00 GMT'])(
    'ignores retry-after %j',
    async (value) => {
      const f = fakeFetch(
        () => new Response('{}', { status: 429, headers: { 'retry-after': value } }),
      );
      const t = createFetchTransport('http://h:1', { fetch: f.fn });
      const res = await t.request({ method: 'GET', path: '/v1/x' });
      expect(res.retryAfterSeconds).toBeUndefined();
      expect('retryAfterSeconds' in res).toBe(false);
    },
  );

  it('sends the bearer header only when a token is given', async () => {
    const f = fakeFetch(() => Response.json({}));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    await t.request({ method: 'GET', path: '/v1/a' });
    await t.request({ method: 'GET', path: '/v1/b', token: 'tok' });
    expect(headerOf(f.calls[0]!, 'authorization')).toBeNull();
    expect(headerOf(f.calls[1]!, 'authorization')).toBe('Bearer tok');
  });

  it('sends the JSON body and content-type only when a body is given', async () => {
    const f = fakeFetch(() => Response.json({}));
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    await t.request({ method: 'POST', path: '/v1/a', body: { x: [1, 'y'] } });
    await t.request({ method: 'GET', path: '/v1/b' });
    expect(f.calls[0]!.init.method).toBe('POST');
    expect(f.calls[0]!.init.body).toBe('{"x":[1,"y"]}');
    expect(headerOf(f.calls[0]!, 'content-type')).toBe('application/json');
    expect(f.calls[1]!.init.body).toBeUndefined();
    expect(headerOf(f.calls[1]!, 'content-type')).toBeNull();
  });

  it('joins the path to baseUrl with and without a trailing slash', async () => {
    const f = fakeFetch(() => Response.json({}));
    await createFetchTransport('http://h:1', { fetch: f.fn }).request({ method: 'GET', path: '/v1/x' });
    await createFetchTransport('http://h:1/', { fetch: f.fn }).request({ method: 'GET', path: '/v1/x' });
    expect(f.calls.map((c) => c.url)).toEqual(['http://h:1/v1/x', 'http://h:1/v1/x']);
  });

  it('rejects when fetch throws', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('network down');
    });
    const t = createFetchTransport('http://h:1', { fetch: f.fn });
    await expect(t.request({ method: 'GET', path: '/v1/x' })).rejects.toBeInstanceOf(Error);
  });

  it('rejects after requestTimeoutMs and fires the abort signal', async () => {
    let signal: AbortSignal | undefined;
    const f = fakeFetch((call) => {
      signal = call.init.signal ?? undefined;
      return new Promise<Response>(() => {});
    });
    const t = createFetchTransport('http://h:1', { fetch: f.fn, requestTimeoutMs: 20 });
    await expect(t.request({ method: 'GET', path: '/v1/x' })).rejects.toBeInstanceOf(Error);
    expect(signal?.aborted).toBe(true);
  });

  it('does not abort a request that completes in time', async () => {
    let signal: AbortSignal | undefined;
    const f = fakeFetch((call) => {
      signal = call.init.signal ?? undefined;
      return Response.json({});
    });
    const t = createFetchTransport('http://h:1', { fetch: f.fn, requestTimeoutMs: 20 });
    await t.request({ method: 'GET', path: '/v1/x' });
    await new Promise((r) => setTimeout(r, 40));
    expect(signal?.aborted).toBe(false);
  });
});

describe('createFetchTransport connect', () => {
  it('derives ws:// and wss:// URLs', () => {
    const WebSocketImpl = newSocketEnv();
    createFetchTransport('http://host:8080', { WebSocket: WebSocketImpl }).connect(recorder().handlers);
    createFetchTransport('https://host.example/', { WebSocket: WebSocketImpl }).connect(recorder().handlers);
    expect(FakeWebSocket.instances.map((s) => s.url)).toEqual([
      'ws://host:8080/v1/messages/ws',
      'wss://host.example/v1/messages/ws',
    ]);
  });

  it('maps events to handlers', () => {
    const WebSocketImpl = newSocketEnv();
    const { log, handlers } = recorder();
    createFetchTransport('http://h:1', { WebSocket: WebSocketImpl }).connect(handlers);
    const ws = FakeWebSocket.instances[0]!;
    ws.emit('open');
    ws.emit('message', { data: 'hello' });
    ws.emit('error');
    ws.emit('close', { code: 4001, reason: 'signed out' });
    expect(log).toEqual([['open'], ['frame', 'hello'], ['error'], ['close', 4001, 'signed out']]);
  });

  it('ignores binary messages', () => {
    const WebSocketImpl = newSocketEnv();
    const { log, handlers } = recorder();
    createFetchTransport('http://h:1', { WebSocket: WebSocketImpl }).connect(handlers);
    const ws = FakeWebSocket.instances[0]!;
    ws.emit('message', { data: new ArrayBuffer(4) });
    ws.emit('message', { data: new Uint8Array(2) });
    expect(log).toEqual([]);
  });

  it('passes send and close through', () => {
    const WebSocketImpl = newSocketEnv();
    const h = createFetchTransport('http://h:1', { WebSocket: WebSocketImpl }).connect(recorder().handlers);
    const ws = FakeWebSocket.instances[0]!;
    h.send('frame-1');
    expect(ws.sent).toEqual(['frame-1']);
    h.close(4000);
    expect(ws.closedWith).toEqual({ code: 4000 });
    h.close();
    expect(ws.closedWith).toEqual({});
  });
});

describe('createFetchTransport bytes', () => {
  it('sends bytes as application/octet-stream', async () => {
    const { fn, calls } = fakeFetch(() => new Response('{"id":"x"}', { status: 200 }));
    const t = createFetchTransport('http://h:1', { fetch: fn });
    const bytes = new Uint8Array([1, 2, 3]);
    await t.request({ method: 'POST', path: '/v1/blobs', token: 'tok', bytes });
    expect(headerOf(calls[0]!, 'content-type')).toBe('application/octet-stream');
    expect(calls[0]!.init.body).toBe(bytes);
  });

  it('returns a Uint8Array for a 2xx reply when bytes are expected', async () => {
    const { fn } = fakeFetch(() => new Response(new Uint8Array([9, 8, 7]), { status: 200 }));
    const res = await createFetchTransport('http://h:1', { fetch: fn }).request({ method: 'GET', path: '/v1/blobs/x', expect: 'bytes' });
    expect(res.body).toBeInstanceOf(Uint8Array);
    expect([...(res.body as Uint8Array)]).toEqual([9, 8, 7]);
  });

  it('fails and stops reading once a reply passes maxBytes', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fn } = fakeFetch(() => new Response(body, { status: 200 }));
    const t = createFetchTransport('http://h:1', { fetch: fn });
    await expect(t.request({ method: 'GET', path: '/v1/blobs/x', expect: 'bytes', maxBytes: 25 })).rejects.toThrow();
    expect(cancelled).toBe(true);
  });

  it('accepts a reply of exactly maxBytes', async () => {
    const { fn } = fakeFetch(() => new Response(new Uint8Array(25), { status: 200 }));
    const res = await createFetchTransport('http://h:1', { fetch: fn }).request({ method: 'GET', path: '/v1/blobs/x', expect: 'bytes', maxBytes: 25 });
    expect((res.body as Uint8Array).length).toBe(25);
  });

  it('parses an error reply as JSON even when bytes are expected', async () => {
    const { fn } = fakeFetch(() => new Response('{"error":"not_found"}', { status: 404 }));
    const res = await createFetchTransport('http://h:1', { fetch: fn }).request({ method: 'GET', path: '/v1/blobs/x', expect: 'bytes' });
    expect(res).toEqual({ status: 404, body: { error: 'not_found' } });
  });

  it('still parses JSON by default', async () => {
    const { fn } = fakeFetch(() => new Response('{"a":1}', { status: 200 }));
    const res = await createFetchTransport('http://h:1', { fetch: fn }).request({ method: 'GET', path: '/p' });
    expect(res.body).toEqual({ a: 1 });
  });
});
