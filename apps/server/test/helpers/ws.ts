import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';

export interface OpenOptions {
  /** Sent as the first frame, `{type:'auth', token}`, as soon as the socket opens. */
  token?: string;
  /** Do not answer pings. */
  noPong?: boolean;
  /** `X-Forwarded-For` header (needs `trustProxy` in the app config). */
  forwardedFor?: string;
}

export interface TestSocket {
  readonly ws: WebSocket;
  /** Every text frame received, parsed. */
  readonly frames: any[];
  /** Set once the socket has closed (a refused upgrade has `code` 1006 and `status`). */
  closed: { code: number; reason: string } | null;
  /** HTTP status of a refused upgrade, if there was one. */
  status: number | null;
  /** Headers and body of a refused upgrade. */
  refusal: { headers: Record<string, string | string[] | undefined>; text: string } | null;
  /** Resolves once the connection is open. */
  opened: Promise<void>;
  send(data: string | Buffer, binary?: boolean): void;
  /** Stop reading from the TCP connection (the peer's buffers fill up). */
  pauseReading(): void;
  resumeReading(): void;
  /** Resolves when `predicate(this)` holds; rejects after `timeoutMs`. Polls, never sleeps for a fixed time. */
  waitFor(predicate: (s: TestSocket) => boolean, timeoutMs?: number): Promise<void>;
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>;
  envelopes(): { id: number; envelope: string }[];
  /** Closes (terminates) the client side and waits for it. */
  close(): Promise<void>;
}

const open = new Set<TestSocket>();

/** Polls `predicate` every few milliseconds until it holds; rejects at the deadline. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Makes the app listen on an ephemeral port (once) and returns its `ws://` URL. */
export async function listen(app: FastifyInstance): Promise<string> {
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  return `ws://127.0.0.1:${port}/v1/messages/ws`;
}

export async function openSocket(app: FastifyInstance, opts: OpenOptions = {}): Promise<TestSocket> {
  const url = await listen(app);
  const ws = new WebSocket(url, {
    autoPong: opts.noPong !== true,
    ...(opts.forwardedFor === undefined ? {} : { headers: { 'x-forwarded-for': opts.forwardedFor } }),
  });
  const s: TestSocket = {
    ws,
    frames: [],
    closed: null,
    status: null,
    refusal: null,
    opened: new Promise<void>((resolve) => {
      ws.once('open', () => resolve());
      ws.once('close', () => resolve());
    }),
    send: (data, binary = false) => ws.send(data, { binary }),
    pauseReading: () => (ws as any)._socket.pause(),
    resumeReading: () => (ws as any)._socket.resume(),
    waitFor: (predicate, timeoutMs = 5000) => waitFor(() => predicate(s), timeoutMs, 'socket state'),
    waitForClose: async (timeoutMs = 5000) => {
      await waitFor(() => s.closed !== null, timeoutMs, 'close');
      return s.closed as { code: number; reason: string };
    },
    envelopes: () => s.frames.filter((f) => f.type === 'envelope'),
    close: async () => {
      if (s.closed === null) {
        ws.terminate();
        await waitFor(() => s.closed !== null, 5000, 'client close');
      }
      open.delete(s);
    },
  };
  ws.on('message', (data, isBinary) => {
    if (!isBinary) s.frames.push(JSON.parse(String(data)));
  });
  ws.on('unexpected-response', (_req, res) => {
    s.status = res.statusCode ?? null;
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => (text += chunk));
    res.on('close', () => {
      s.refusal = { headers: res.headers, text };
      s.closed ??= { code: 1006, reason: '' };
      ws.terminate();
    });
  });
  ws.on('error', () => {});
  ws.on('close', (code, reason) => {
    s.closed = { code, reason: reason.toString('utf8') };
  });
  if (opts.token !== undefined) {
    const token = opts.token;
    ws.once('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
  }
  open.add(s);
  return s;
}

/** Terminates every client socket a test left open. Call in `afterEach`, before closing the app. */
export async function closeAllSockets(): Promise<void> {
  await Promise.all([...open].map((s) => s.close()));
  open.clear();
}
