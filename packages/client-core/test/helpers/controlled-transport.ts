import type {
  SocketHandle,
  SocketHandlers,
  Transport,
  TransportRequest,
  TransportResponse,
} from '../../src/types';

export type RequestAction =
  | 'pass'
  | 'fail-before'
  | 'fail-after'
  | { respond: TransportResponse }
  | ((res: TransportResponse) => TransportResponse);

interface Rule {
  match: (r: TransportRequest) => boolean;
  action: RequestAction;
  remaining: number;
}

interface Connection {
  handlers: SocketHandlers;
  handle: SocketHandle;
  /** No longer connected to the handlers: dropped, closed by the peer or closed by the world. */
  finished: boolean;
  /** The real socket reported its close (whatever the handlers were told). */
  closed: boolean;
}

export interface FrameEntry {
  /** `out`: sent by the client (`swallowed` when discarded); `in`: delivered to the client (`injected` by a test). */
  dir: 'in' | 'out';
  text: string;
  socket: number;
  swallowed?: boolean;
  injected?: boolean;
}

export interface LogEntry {
  method: string;
  path: string;
  body: unknown;
  /** Whether the request carried a session token (an Authorization header). */
  authorized: boolean;
  /** The extra headers (lower-case names), e.g. the delivery token. */
  headers?: Record<string, string>;
  status?: number;
  response?: unknown;
}

/** Wraps a `Transport` so that tests can fail, rewrite or observe requests and the socket. */
export class ControlledTransport implements Transport {
  /** Every request attempted, in order. Requests that fail before sending carry no `status`. */
  readonly log: LogEntry[] = [];
  private readonly rules: Rule[] = [];
  private readonly swallow: ((text: string) => boolean)[] = [];
  private readonly connections: Connection[] = [];
  private readonly frameLog: FrameEntry[] = [];

  constructor(private readonly inner: Transport) {}

  /**
   * The first rule with uses left that matches decides the fate of a request; each use consumes
   * one of `times` (default 1).
   * `fail-before` rejects without sending; `fail-after` sends, discards the reply and rejects;
   * `{ respond }` answers without sending; a function rewrites the real reply.
   */
  onRequest(match: (r: TransportRequest) => boolean, action: RequestAction, times = 1): void {
    this.rules.push({ match, action, remaining: times });
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    const entry: LogEntry = { method: req.method, path: req.path, body: req.body, authorized: req.token !== undefined, ...(req.headers === undefined ? {} : { headers: req.headers }) };
    this.log.push(entry);
    const record = (res: TransportResponse): TransportResponse => {
      entry.status = res.status;
      entry.response = res.body;
      return res;
    };

    const rule = this.rules.find((r) => r.remaining > 0 && r.match(req));
    if (rule !== undefined) rule.remaining -= 1;
    const action = rule?.action ?? 'pass';

    if (action === 'fail-before') throw new Error('network');
    if (typeof action === 'object') return record(action.respond);
    const real = await this.inner.request(req);
    if (action === 'fail-after') {
      record(real);
      throw new Error('network');
    }
    return record(typeof action === 'function' ? action(real) : real);
  }

  connect(handlers: SocketHandlers): SocketHandle {
    const conn: Connection = {
      handlers,
      finished: false,
      closed: false,
      handle: undefined as unknown as SocketHandle,
    };
    const socket = this.connections.length;
    conn.handle = this.inner.connect({
      open: () => {
        if (!conn.finished) handlers.open();
      },
      frame: (text) => {
        if (conn.finished) return;
        this.frameLog.push({ dir: 'in', text, socket });
        handlers.frame(text);
      },
      close: (code, reason) => {
        conn.closed = true;
        if (conn.finished) return;
        conn.finished = true;
        handlers.close(code, reason);
      },
      error: () => {
        if (!conn.finished) handlers.error();
      },
    });
    this.connections.push(conn);
    return {
      send: (text) => {
        if (conn.finished) return;
        if (this.swallow.some((m) => m(text))) {
          this.frameLog.push({ dir: 'out', text, socket, swallowed: true });
          return;
        }
        this.frameLog.push({ dir: 'out', text, socket });
        conn.handle.send(text);
      },
      close: (code) => conn.handle.close(code),
    };
  }

  /**
   * Abandons the current WebSocket as if the network had failed: the real socket is closed, the
   * handlers get `close(1006, '')` and nothing else from it afterwards. No-op without a live socket.
   */
  dropSocket(): void {
    const conn = this.current();
    if (conn === undefined) return;
    conn.finished = true;
    try {
      conn.handle.close();
    } catch {
      // already gone
    }
    conn.handlers.close(1006, '');
  }

  /** Frames the client sends for which `match` is true are silently discarded, from now on. */
  swallowOutgoingFrames(match: (text: string) => boolean): void {
    this.swallow.push(match);
  }

  /** Delivers a frame to the current handlers as if the server had sent it. */
  injectFrame(text: string): void {
    const conn = this.current();
    if (conn === undefined) throw new Error('no live socket');
    this.frameLog.push({ dir: 'in', text, socket: this.connections.indexOf(conn), injected: true });
    conn.handlers.frame(text);
  }

  /** Every frame sent or delivered so far, in order (`socket` is the index of the socket, from 0). */
  frames(): FrameEntry[] {
    return [...this.frameLog];
  }

  /** Real sockets that have not reported their close yet (connecting, open or closing). */
  openSockets(): number {
    return this.connections.filter((c) => !c.closed).length;
  }

  /** Sockets opened so far (live or not). */
  sockets(): number {
    return this.connections.length;
  }

  /** Test teardown: closes every live real socket without telling the handlers. */
  closeSockets(): void {
    for (const conn of this.connections) {
      if (conn.finished) continue;
      conn.finished = true;
      try {
        conn.handle.close();
      } catch {
        // already gone
      }
    }
  }

  private current(): Connection | undefined {
    const conn = this.connections[this.connections.length - 1];
    return conn !== undefined && !conn.finished ? conn : undefined;
  }
}
