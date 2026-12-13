import { randomBytes } from '@orbit/crypto';
import { LIMITS, WS_CLOSE } from '@orbit/protocol';
import { completeSetup } from './account';
import { decodeB64 } from './base64';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import { ensurePreKeys } from './prekeys';
import { processEnvelope } from './receive';
import { loadAccount } from './state';
import type { SocketHandle } from './types';

/** Text frames longer than this (UTF-16 units) are ignored unread; the server never sends one near it. */
export const MAX_FRAME_CHARS = 1_048_576;

/** WebSocket status 1000: the client closes normally. */
const CLOSE_NORMAL = 1000;

/** Jitter on top of each reconnect delay, as a fraction of it. */
const JITTER = 0.2;

/** Bounds the exponent so the delay arithmetic stays exact however long the client stays offline. */
const MAX_BACKOFF_EXPONENT = 16;

type ServerFrame = { type: 'ready' } | { type: 'queue_empty' } | { type: 'envelope'; id: number; envelope: string };

/**
 * A server frame of exactly one of the three shapes of docs/protocol.md §9.5, or null. Anything else (bad JSON, a
 * non-object, an unknown type, a missing, extra or wrongly typed field, an id the server could not have issued) is
 * null, and so is a text over `MAX_FRAME_CHARS`, which is not even parsed.
 */
export function parseServerFrame(text: unknown): ServerFrame | null {
  if (typeof text !== 'string' || text.length > MAX_FRAME_CHARS) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const fields = Object.keys(o);
  if (o['type'] === 'ready' || o['type'] === 'queue_empty') return fields.length === 1 ? { type: o['type'] } : null;
  if (o['type'] !== 'envelope' || fields.length !== 3) return null;
  const id = o['id'];
  const envelope = o['envelope'];
  // Queue ids are positive; an ack naming 0 would be a protocol violation (4003).
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof envelope !== 'string') return null;
  return { type: 'envelope', id, envelope };
}

/** Failures that waiting cures: the next attempt (the next connection) tries again. */
function transient(e: unknown): boolean {
  if (!(e instanceof OrbitError)) return false;
  return ['network', 'rate_limited', 'busy', 'internal', 'stale_device_list'].includes(e.code);
}

/**
 * The open login steps (`completeSetup`), then the prekey upkeep (`ensurePreKeys`). Runs inside `core.queue` (the
 * caller holds it). A transient failure is swallowed (a `rate_limited` one is reported through `rateLimited`) and
 * retried at the next run (the next connection, or `upkeepIntervalMs` later on a live one); any other failure is
 * rethrown when `strict`, swallowed otherwise.
 */
export async function upkeep(core: Core, strict: boolean): Promise<void> {
  try {
    await completeSetup(core);
    await ensurePreKeys(core);
  } catch (e) {
    if (e instanceof OrbitError && e.code === 'rate_limited') {
      core.events.emit('rateLimited', { retryAfterSeconds: e.retryAfterSeconds ?? 1 });
    }
    if (strict && !transient(e)) throw e;
  }
}

/** A uniform number in [0, 1) from the crypto RNG. */
function unitRandom(): number {
  const b = randomBytes(4);
  const n = (((b[0] ?? 0) << 24) | ((b[1] ?? 0) << 16) | ((b[2] ?? 0) << 8) | (b[3] ?? 0)) >>> 0;
  return n / 0x1_0000_0000;
}

/** One WebSocket attempt. Every callback checks that its socket is still the current one. */
interface Socket {
  handle: SocketHandle | null;
  ready: boolean;
  /** Clock time of `ready`. */
  readyAt: number;
  /** Envelope ids received on this socket (the server never sends one twice on a connection). */
  received: Set<number>;
  /** Envelope jobs queued for this socket and not finished. */
  pending: number;
  /** Ids safe to acknowledge, not yet sent. */
  acks: number[];
  /** Claimed names whose request check failed on this connection: their envelopes stay unacknowledged (redelivered on reconnect). */
  unchecked: Set<string>;
  /** An envelope was left unacknowledged: the socket is dropped (with backoff) once its queue has caught up. */
  retrying: boolean;
  upkeepScheduled: boolean;
  cancelReady: (() => void) | null;
  /** The periodic upkeep timer, armed while the socket is ready. */
  cancelUpkeep: (() => void) | null;
}

export interface ConnectionHooks {
  /** The server ended the session (4001). Nothing is reconnected. A 4002 is checked with a request first. */
  onSignedOut(): void;
  /** Another instance of this device took over (4000). Nothing is reconnected. */
  onReplaced(): void;
  /** `ready` arrived. */
  onOnline(): void;
}

/**
 * The WebSocket side of the client (spec §4.9): connects, authenticates with the first frame, receives envelopes one
 * at a time through `core.queue`, acknowledges what is durably handled, and reconnects with backoff.
 *
 * Acknowledgement: an id is acknowledged only after `processEnvelope` resolved for it (stored, duplicate, dropped or
 * held), only on the socket it arrived on, in frames of at most `LIMITS.maxAckIds` ids. Ids that become ready while
 * more envelopes of the same socket wait in the queue are collected and sent together once the queue has caught up
 * (or 100 are collected). An envelope whose sender could not be checked (`processEnvelope` answered `retry`) is not
 * acknowledged and later envelopes claiming that name on this socket are skipped the same way; when the queue has
 * caught up the socket is dropped and reconnects with backoff, and the server redelivers them. A store failure acknowledges nothing for that id and drops the socket; the server
 * redelivers on the next connection.
 */
export class Connection {
  private running = false;
  private current: Socket | null = null;
  private state: 'connecting' | 'online' | 'offline' = 'offline';
  /** Consecutive failed attempts: the exponent of the next reconnect delay. */
  private attempt = 0;
  private readonly timers = new Set<() => void>();

  constructor(
    private readonly core: Core,
    private readonly hooks: ConnectionHooks,
  ) {}

  /** Starts connecting. A second call while running does nothing. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    void this.connect();
  }

  /**
   * Stops for good (a later `start()` begins again): cancels every timer, acknowledges what is already safe, closes
   * the socket with 1000 and reports `offline`, all synchronously; the returned promise waits for the queue work
   * still running. Safe to call inside a queue job as long as the job does not await the result.
   */
  stop(): Promise<void> {
    this.halt();
    return this.core.queue.idle();
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  private halt(): void {
    const s = this.current;
    // What is already durable is acknowledged before the socket goes (it would only be redelivered otherwise).
    if (s !== null) this.flush(s);
    this.running = false;
    for (const cancel of [...this.timers]) cancel();
    this.timers.clear();
    if (s !== null) {
      this.release(s);
      this.closeHandle(s);
    }
    this.setState('offline');
  }

  private live(s: Socket): boolean {
    return this.running && this.current === s;
  }

  private setState(state: 'connecting' | 'online' | 'offline'): void {
    if (this.state === state) return;
    this.state = state;
    this.core.events.emit('connection', { state });
  }

  private timer(fn: () => void, ms: number): () => void {
    let cancel: () => void = () => {};
    const run = (): void => {
      this.timers.delete(cancel);
      fn();
    };
    const cancelClock = this.core.clock.setTimeout(run, ms);
    cancel = () => {
      this.timers.delete(cancel);
      cancelClock();
    };
    this.timers.add(cancel);
    return cancel;
  }

  private async connect(): Promise<void> {
    if (!this.running || this.current !== null) return;
    this.setState('connecting');
    let token: string | null;
    try {
      token = (await loadAccount(this.core.store))?.token ?? null;
    } catch {
      // The store failed: try again later.
      if (this.running && this.current === null) this.reconnectLater();
      return;
    }
    if (!this.running || this.current !== null) return;
    if (token === null) {
      // Signed out meanwhile (the sign-out stops this connection too).
      this.halt();
      return;
    }
    const auth = token;
    const s: Socket = {
      handle: null,
      ready: false,
      readyAt: 0,
      received: new Set(),
      pending: 0,
      acks: [],
      unchecked: new Set(),
      retrying: false,
      upkeepScheduled: false,
      cancelReady: null,
      cancelUpkeep: null,
    };
    this.current = s;
    // `ready` must arrive within this window of the attempt (which includes the auth frame).
    s.cancelReady = this.timer(() => this.down(s, true), TIMING.readyTimeoutMs);
    try {
      s.handle = this.core.transport.connect({
        open: () => {
          if (this.live(s)) this.sendText(s, JSON.stringify({ type: 'auth', token: auth }));
        },
        frame: (text) => {
          if (this.live(s)) this.onFrame(s, text);
        },
        close: (code) => {
          if (this.live(s)) this.onClose(s, code);
        },
        error: () => {
          // A close event follows.
        },
      });
    } catch {
      this.down(s, false);
    }
  }

  /** The socket `s` is gone or abandoned: close it if `close`, then reconnect later. */
  private down(s: Socket, close: boolean): void {
    if (!this.live(s)) return;
    this.release(s);
    if (close) this.closeHandle(s);
    if (s.ready && this.core.clock.now() - s.readyAt >= TIMING.stableConnectionMs) this.attempt = 0;
    this.setState('offline');
    this.reconnectLater();
  }

  private onClose(s: Socket, code: number): void {
    if (code === WS_CLOSE.replaced) {
      this.release(s);
      this.halt();
      this.hooks.onReplaced();
      return;
    }
    if (code === WS_CLOSE.unauthorized) {
      // 4002 is also what the server answers a socket whose auth frame came too late (a stalled or loaded client),
      // which says nothing about the token. Reconnect, and let one authenticated request decide: a 401 reports the
      // revocation (`onUnauthorized` signs out and halts, cancelling the reconnect); anything else leaves the session.
      this.down(s, false);
      void this.core.api.keyCount().catch(() => {});
      return;
    }
    if ((TIMING.closeSignedOut as readonly number[]).includes(code)) {
      this.release(s);
      this.halt();
      this.hooks.onSignedOut();
      return;
    }
    this.down(s, false);
  }

  /** `s` stops being current; nothing it still holds (pending acks, jobs) will reach the server. */
  private release(s: Socket): void {
    if (this.current === s) this.current = null;
    s.cancelReady?.();
    s.cancelReady = null;
    s.cancelUpkeep?.();
    s.cancelUpkeep = null;
  }

  private closeHandle(s: Socket): void {
    try {
      s.handle?.close(CLOSE_NORMAL);
    } catch {
      // already closed
    }
  }

  private reconnectLater(): void {
    const n = Math.min(this.attempt, MAX_BACKOFF_EXPONENT);
    const base = Math.min(TIMING.reconnectBaseMs * 2 ** n, TIMING.reconnectMaxMs);
    const delay = base + Math.floor(base * JITTER * unitRandom());
    this.attempt = n + 1;
    this.timer(() => void this.connect(), delay);
  }

  private sendText(s: Socket, text: string): void {
    try {
      s.handle?.send(text);
    } catch {
      // The socket is closing; its close event follows.
    }
  }

  // ---- frames ------------------------------------------------------------------------------

  private onFrame(s: Socket, text: string): void {
    const f = parseServerFrame(text);
    if (f === null) return;
    if (f.type === 'ready') {
      if (s.ready) return;
      s.ready = true;
      s.readyAt = this.core.clock.now();
      s.cancelReady?.();
      s.cancelReady = null;
      this.armUpkeep(s);
      this.setState('online');
      this.hooks.onOnline();
      return;
    }
    // Nothing but `ready` is expected before `ready`, and nothing may be acknowledged before it.
    if (!s.ready) return;
    if (f.type === 'queue_empty') {
      this.flush(s);
      this.scheduleUpkeep(s);
      return;
    }
    if (s.received.has(f.id)) return;
    s.received.add(f.id);
    this.receive(s, f.id, f.envelope);
  }

  private receive(s: Socket, id: number, text: string): void {
    s.pending += 1;
    const bytes = decodeB64(text);
    this.core.queue
      .run(async (): Promise<boolean> => {
        if (!this.live(s)) return false;
        if (bytes === undefined) {
          // Not even base64url: it can never become readable. Acknowledged and dropped, like an unreadable one.
          this.core.events.emit('undecryptable', { reason: 'unreadable' });
          return true;
        }
        // `retry`: the stranger could not be checked (offline, 5xx, 429). Not acknowledged, not stored, not shown.
        return (await processEnvelope(this.core, bytes, { skipNames: s.unchecked })) !== 'retry';
      })
      .then(
        (handled) => {
          s.pending -= 1;
          if (!this.live(s)) return;
          if (handled) {
            s.acks.push(id);
            if (s.pending === 0 || s.acks.length >= LIMITS.maxAckIds) this.flush(s);
          } else {
            s.retrying = true;
          }
          // Once the queue has caught up, an unchecked envelope is fetched again on a fresh connection (the server
          // redelivers what is unacknowledged); the reconnect backoff keeps a failing lookup from looping.
          if (s.retrying && s.pending === 0) {
            this.flush(s);
            this.down(s, true);
          }
        },
        () => {
          // The store failed: this id must not be acknowledged. What is already safe is, then the server redelivers.
          s.pending -= 1;
          if (!this.live(s)) return;
          this.flush(s);
          this.down(s, true);
        },
      );
  }

  private flush(s: Socket): void {
    if (!this.live(s) || !s.ready) return;
    while (s.acks.length > 0) {
      const ids = s.acks.splice(0, LIMITS.maxAckIds);
      this.sendText(s, JSON.stringify({ type: 'ack', ids }));
    }
  }

  /** Once per connection, after the backlog: the open setup steps and the prekey supply. */
  private scheduleUpkeep(s: Socket): void {
    if (s.upkeepScheduled) return;
    s.upkeepScheduled = true;
    this.runUpkeep(s);
  }

  /**
   * While `s` is ready, the upkeep runs again every `upkeepIntervalMs`, so a connection that stays up for days still
   * rotates its signed prekey and tops up its one-time prekeys. The timer goes with the socket (`release`).
   */
  private armUpkeep(s: Socket): void {
    s.cancelUpkeep = this.timer(() => {
      s.cancelUpkeep = null;
      if (!this.live(s) || !s.ready) return;
      this.armUpkeep(s);
      this.runUpkeep(s);
    }, TIMING.upkeepIntervalMs);
  }

  private runUpkeep(s: Socket): void {
    this.core.queue
      .run(async () => {
        if (this.live(s)) await upkeep(this.core, false);
      })
      .catch(() => {});
  }
}
