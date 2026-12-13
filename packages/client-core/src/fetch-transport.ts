import type { SocketHandle, SocketHandlers, Transport, TransportRequest, TransportResponse } from './types';

export interface FetchTransportOptions {
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  /** Default 30000. */
  requestTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const WS_PATH = '/v1/messages/ws';

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || !/^\d+$/.test(value.trim())) return undefined;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

function parseBody(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The whole body as bytes (read through the stream: the platform scan forbids the name of the one-call reader). */
async function readAll(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('too_large');
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function createFetchTransport(baseUrl: string, opts: FetchTransportOptions = {}): Transport {
  const base = baseUrl.replace(/\/+$/, '');
  const timeoutMs = opts.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request(req: TransportRequest): Promise<TransportResponse> {
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    const headers: Record<string, string> = { ...req.headers };
    if (req.token !== undefined) headers['authorization'] = `Bearer ${req.token}`;
    const init: RequestInit = { method: req.method, headers };
    if (req.bytes !== undefined) {
      headers['content-type'] = 'application/octet-stream';
      init.body = req.bytes as BodyInit; // the DOM typings accept a narrower byte array type
    } else if (req.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(req.body);
    }

    const controller = new AbortController();
    init.signal = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Rejects on timeout even if the injected fetch ignores the abort signal.
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, timeoutMs);
    });
    try {
      const work = (async (): Promise<TransportResponse> => {
        const res = await fetchImpl(base + req.path, init);
        // Read every response to its end, a 204 too: Chromium can report an unread one as cancelled (ERR_ABORTED).
        let body: unknown;
        if (req.expect === 'bytes' && res.status >= 200 && res.status < 300) {
          body = await readAll(res, req.maxBytes ?? Number.POSITIVE_INFINITY);
        } else {
          const text = await res.text();
          body = res.status === 204 ? undefined : parseBody(text);
        }
        const retryAfterSeconds = parseRetryAfter(res.headers.get('retry-after'));
        return retryAfterSeconds === undefined
          ? { status: res.status, body }
          : { status: res.status, body, retryAfterSeconds };
      })();
      work.catch(() => {}); // a late failure after the timeout is not an unhandled rejection
      return await Promise.race([work, timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  function connect(handlers: SocketHandlers): SocketHandle {
    const WebSocketImpl = opts.WebSocket ?? globalThis.WebSocket;
    const url = new URL(base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = url.pathname.replace(/\/+$/, '') + WS_PATH;
    const ws = new WebSocketImpl(url.toString());
    ws.addEventListener('open', () => handlers.open());
    ws.addEventListener('message', (ev: MessageEvent) => {
      if (typeof ev.data === 'string') handlers.frame(ev.data);
    });
    ws.addEventListener('close', (ev: CloseEvent) => handlers.close(ev.code, ev.reason));
    ws.addEventListener('error', () => handlers.error());
    return {
      send: (text) => ws.send(text),
      close: (code) => (code === undefined ? ws.close() : ws.close(code)),
    };
  }

  return { request, connect };
}
