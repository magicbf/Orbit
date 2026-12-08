import type { FastifyInstance } from 'fastify';
import type { WebSocket, RawData } from 'ws';
import { LIMITS, WS_CLOSE, type WsServerFrame } from '@orbit/protocol';
import { authenticateToken, safeCode, type DeviceAuth } from '../app';
import type { DeliveryListener } from '../delivery';
import { ApiError } from '../errors';
import { ackEnvelopes, fetchEnvelopes } from '../queue';
import { ipPrefix } from '../ratelimit';
import { b64out } from '../wire';

/** Sockets that have connected but not yet authenticated (or closed). */
const MAX_UNAUTHENTICATED = 256;
const MAX_UNAUTHENTICATED_PER_PREFIX = 8;
/**
 * High-water mark of a socket's outbound buffer: the pump stops writing once `bufferedAmount`
 * exceeds it (so at most this plus the one envelope that crossed it is buffered) and resumes when
 * everything written so far has been flushed. A socket whose buffer has not drained for one ping
 * interval is a slow consumer and is closed.
 */
const HIGH_WATER_BYTES = 1_048_576;
/** Envelopes fetched (and held in memory) per query: about one high-water mark of maximum-size ones. */
const FETCH_BATCH = 16;
/** WebSocket status 1011: the server hit an unexpected condition. */
const INTERNAL_ERROR = 1011;

/** Fixed close reasons: nothing in them depends on the client or on why a check failed. */
const REASON: Record<number, string> = {
  [WS_CLOSE.replaced]: 'replaced',
  [WS_CLOSE.revoked]: 'revoked',
  [WS_CLOSE.unauthorized]: 'unauthorized',
  [WS_CLOSE.protocol]: 'protocol',
  [WS_CLOSE.slowConsumer]: 'slow_consumer',
  [INTERNAL_ERROR]: 'internal',
};

type Parsed = { ok: true; value: Record<string, unknown> } | { ok: false };

function parseFrame(data: RawData): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.concat(data as Buffer[]).toString('utf8'));
  } catch {
    return { ok: false };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false };
  return { ok: true, value: value as Record<string, unknown> };
}

/** The ids of an `ack` frame: 1 to 100 safe integers of at least 1, or null. */
function parseAckIds(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIMITS.maxAckIds) return null;
  for (const id of value) {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
  }
  return value as number[];
}

/**
 * `GET /v1/messages/ws`: the receive side of the relay. Text frames only. The client sends
 * `{type:'auth', token}` first; the server answers `ready`, then streams `envelope` frames in id
 * order (never more than `ws.ackWindow` unacknowledged) and one `queue_empty` once the backlog is
 * drained. `{type:'ack', ids}` deletes delivered envelopes and frees window.
 */
export async function registerWsRoutes(app: FastifyInstance): Promise<void> {
  const { ctx } = app;
  const { ackWindow, authTimeoutMs, pingIntervalMs } = ctx.config.ws;

  // Unauthenticated socket accounting. A slot is taken in onRequest (before the upgrade) and
  // released exactly once: when the socket authenticates, or when its TCP connection closes,
  // whichever comes first (that also covers a failed or abandoned handshake).
  let unauthenticated = 0;
  const perPrefix = new Map<string, number>();
  const releases = new WeakMap<object, () => void>();

  const takeSlot = (prefix: string): (() => void) => {
    unauthenticated += 1;
    perPrefix.set(prefix, (perPrefix.get(prefix) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unauthenticated -= 1;
      const left = (perPrefix.get(prefix) ?? 1) - 1;
      if (left <= 0) perPrefix.delete(prefix);
      else perPrefix.set(prefix, left);
    };
  };

  app.get(
    '/v1/messages/ws',
    {
      websocket: true,
      onRequest: async (req, reply) => {
        // A plain GET (no upgrade) is an unknown route like any other.
        if (!req.ws) return reply.code(404).send({ error: 'invalid_request' });
        const prefix = ipPrefix(req.ip);
        if (unauthenticated >= MAX_UNAUTHENTICATED || (perPrefix.get(prefix) ?? 0) >= MAX_UNAUTHENTICATED_PER_PREFIX) {
          throw new ApiError('rate_limited', Math.max(1, Math.ceil(authTimeoutMs / 1000)));
        }
        const release = takeSlot(prefix);
        releases.set(req.raw, release);
        const tcp = req.raw.socket;
        if (tcp === undefined || tcp.destroyed) release();
        else tcp.once('close', release);
        return undefined;
      },
    },
    (socket, req) => {
      handleSocket(socket, releases.get(req.raw) ?? (() => {}));
    },
  );

  function handleSocket(socket: WebSocket, releaseSlot: () => void): void {
    let state: 'unauthenticated' | 'authenticating' | 'ready' = 'unauthenticated';
    let closed = false;
    let device: DeviceAuth | null = null;
    let unregister: (() => void) | null = null;
    let pingTimer: NodeJS.Timeout | null = null;
    let awaitingPong = false;
    // Pump state. One pump runs at a time; a trigger during a pump schedules exactly one more.
    let pumping = false;
    let again = false;
    let lastSentId = 0;
    const inFlight = new Set<number>();
    let emptyReported = false;
    // Back-pressure. Every frame written gets a sequence number; callbacks arrive in order.
    // `waitingDrain` is set while the buffer is above the high-water mark: the pump writes nothing
    // until the frame that crossed it has been flushed, which triggers exactly one pump.
    let sentSeq = 0;
    let flushedSeq = 0;
    let drainUntil = 0;
    let waitingDrain = false;
    let stallTimer: NodeJS.Timeout | null = null;

    const cleanup = (): void => {
      closed = true;
      clearTimeout(authTimer);
      if (pingTimer !== null) clearInterval(pingTimer);
      pingTimer = null;
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = null;
      // The unauthenticated slot is deliberately not released here: a socket that is still
      // closing (the peer has not completed the close handshake) is still a socket. It is
      // released on authentication, or when the TCP connection is really gone.
      if (unregister !== null) unregister();
      unregister = null;
      inFlight.clear();
    };

    const closeWith = (code: number): void => {
      if (closed) return;
      cleanup();
      try {
        socket.close(code, REASON[code] ?? 'internal');
      } catch {
        socket.terminate();
      }
    };

    const fail = (err: unknown, what: string): void => {
      if (!closed) app.log.error({ code: safeCode(err) }, what);
      closeWith(INTERNAL_ERROR);
    };

    const endDrainWait = (): void => {
      if (stallTimer !== null) clearTimeout(stallTimer);
      stallTimer = null;
      waitingDrain = false;
      trigger();
    };

    const send = (frame: WsServerFrame): void => {
      sentSeq += 1;
      const seq = sentSeq;
      socket.send(JSON.stringify(frame), (err) => {
        if (err !== undefined && err !== null) {
          socket.terminate();
          return;
        }
        flushedSeq = seq;
        if (waitingDrain && !closed && flushedSeq >= drainUntil) endDrainWait();
      });
    };

    /** Called when the buffer is above the high-water mark after the last frame written. */
    const beginDrainWait = (): void => {
      if (waitingDrain) return;
      waitingDrain = true;
      drainUntil = sentSeq;
      stallTimer = setTimeout(() => closeWith(WS_CLOSE.slowConsumer), pingIntervalMs);
    };

    const authTimer = setTimeout(() => closeWith(WS_CLOSE.unauthorized), authTimeoutMs);

    /** Sends one batch; resolves true when another batch can follow at once (more is queued and window is left). */
    const pumpOnce = async (dev: DeviceAuth): Promise<boolean> => {
      if (waitingDrain) return false;
      const room = Math.max(ackWindow - inFlight.size, 0);
      if (room === 0 && emptyReported) return false;
      const batch = Math.min(room, FETCH_BATCH);
      // One more than fits, to learn whether the backlog is drained without another query.
      // Invariant: the `id > lastSentId` cursor never skips an envelope because one device's
      // envelope ids commit in id order. Sends lock the device rows FOR UPDATE before inserting
      // (routes/messages.ts), so concurrent sends to a device take turns; any new insert path
      // must keep that, or an envelope with a lower id committing late would be missed until the
      // next connection.
      const rows = await fetchEnvelopes(ctx.pool, dev.accountId, dev.deviceId, lastSentId, batch + 1, ctx.now());
      if (closed || waitingDrain) return false;
      for (const row of rows.slice(0, batch)) {
        send({ type: 'envelope', id: row.id, envelope: b64out(row.body) });
        inFlight.add(row.id);
        lastSentId = row.id;
        if (socket.bufferedAmount > HIGH_WATER_BYTES) {
          // Stop here; the flush of this frame resumes the pump. Unsent rows are fetched again then.
          if (flushedSeq < sentSeq) beginDrainWait();
          return false;
        }
      }
      if (rows.length > batch) return batch < room;
      if (!emptyReported) {
        emptyReported = true;
        send({ type: 'queue_empty' });
      }
      return false;
    };

    const trigger = (): void => {
      if (closed || device === null) return;
      if (pumping) {
        again = true;
        return;
      }
      pumping = true;
      const dev = device;
      void (async () => {
        try {
          let more: boolean;
          do {
            again = false;
            more = await pumpOnce(dev);
          } while ((again || more) && !closed);
        } catch (err) {
          fail(err, 'websocket delivery failed');
        } finally {
          pumping = false;
        }
      })();
    };

    const authenticate = async (token: string): Promise<void> => {
      let found: DeviceAuth | null;
      try {
        found = await authenticateToken(ctx.pool, token);
      } catch (err) {
        fail(err, 'websocket authentication failed');
        return;
      }
      if (closed) return;
      if (found === null) {
        closeWith(WS_CLOSE.unauthorized);
        return;
      }
      clearTimeout(authTimer);
      releaseSlot();
      // `device` and `state` stay unset until the re-check below has passed: until then a
      // notification (the listener is live) or a frame from the client must not start the pump or
      // an ack, so nothing can be sent before `ready`.
      const listener: DeliveryListener = {
        notify: trigger,
        close: (reason) => closeWith(reason === 'replaced' ? WS_CLOSE.replaced : WS_CLOSE.revoked),
      };
      unregister = ctx.notifier.register(found.accountId, found.deviceId, listener);
      // A revocation that committed between the token check and the registration reached nobody
      // (there was no listener to close yet). Registered now, any later revocation closes this
      // socket through the notifier; this second check covers the gap before it.
      let still: DeviceAuth | null;
      try {
        still = await authenticateToken(ctx.pool, token);
      } catch (err) {
        fail(err, 'websocket authentication failed');
        return;
      }
      if (closed) return;
      if (still === null || still.accountId !== found.accountId || still.deviceId !== found.deviceId) {
        closeWith(WS_CLOSE.revoked);
        return;
      }
      device = found;
      state = 'ready';
      send({ type: 'ready' });
      pingTimer = setInterval(() => {
        if (awaitingPong) {
          // The peer did not answer the previous ping: it is gone, a close handshake would hang.
          cleanup();
          socket.terminate();
          return;
        }
        awaitingPong = true;
        try {
          socket.ping();
        } catch {
          cleanup();
          socket.terminate();
        }
      }, pingIntervalMs);
      // The first pump reads the queue from the database, so a notification that arrived during
      // the re-check (and was ignored) is not lost.
      trigger();
    };

    const acknowledge = async (dev: DeviceAuth, ids: number[]): Promise<void> => {
      // Only what this connection delivered and still holds in flight is deleted: unknown, foreign,
      // repeated or not-yet-sent ids change nothing. The ids leave the in-flight set before the
      // query, so the same id in a later frame issues no second DELETE; if the query fails the
      // socket closes and the envelopes are redelivered on reconnect.
      const known = [...new Set(ids)].filter((id) => inFlight.delete(id));
      if (known.length > 0) {
        try {
          await ackEnvelopes(ctx.pool, dev.accountId, dev.deviceId, known);
        } catch (err) {
          fail(err, 'websocket acknowledgement failed');
          return;
        }
        if (closed) return;
      }
      trigger();
    };

    socket.on('pong', () => {
      awaitingPong = false;
    });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (closed) return;
      if (isBinary) return closeWith(WS_CLOSE.protocol);
      const parsed = parseFrame(data);
      if (!parsed.ok) return closeWith(WS_CLOSE.protocol);
      const frame = parsed.value;

      if (state === 'ready' && device !== null) {
        if (frame['type'] !== 'ack') return closeWith(WS_CLOSE.protocol);
        const ids = parseAckIds(frame['ids']);
        if (ids === null) return closeWith(WS_CLOSE.protocol);
        void acknowledge(device, ids).catch((err: unknown) => fail(err, 'websocket acknowledgement failed'));
        return;
      }
      // An ack before authentication, a second auth while the first is running, or anything else.
      if (state !== 'unauthenticated' || frame['type'] !== 'auth') return closeWith(WS_CLOSE.protocol);
      const token = frame['token'];
      if (typeof token !== 'string') return closeWith(WS_CLOSE.unauthorized);
      state = 'authenticating';
      void authenticate(token).catch((err: unknown) => fail(err, 'websocket authentication failed'));
    });

    socket.on('close', cleanup);
    // The plugin's error handler also listens; this one keeps cleanup deterministic.
    socket.on('error', cleanup);
  }
}
