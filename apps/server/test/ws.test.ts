import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { LIMITS, WS_CLOSE } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import type { Pool } from '../src/db';
import { InProcessNotifier, type DeliveryListener } from '../src/delivery';
import { createInlineHasher } from '../src/hasher';
import { insertEnvelope, queueDepth } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { login, makeFixture, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket, waitFor, type TestSocket } from './helpers/ws';

const STEP_MS = 30_000;
const b = toBase64Url;

/** Remembers which listeners are registered, so tests can see a socket's notifier entry go away. */
class TrackingNotifier extends InProcessNotifier {
  readonly live = new Set<DeliveryListener>();
  override register(accountId: string, deviceId: number, listener: DeliveryListener): () => void {
    this.live.add(listener);
    const unregister = super.register(accountId, deviceId, listener);
    return () => {
      this.live.delete(listener);
      unregister();
    };
  }
}

describe('GET /v1/messages/ws', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const base = await makeFixture();
    alice = { ...base, username: 'Alice_71' };
    bob = { ...base, username: 'Bob_71' };
  });
  beforeEach(async () => {
    logs = [];
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await closeAllSockets();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  const config = (over: Partial<Config> = {}): Config => {
    const base = testConfig(over);
    return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...over.limits } };
  };

  /** Alice and Bob with one device each, and a running server with the real in-process notifier. */
  async function setup(cfg: Config = config(), pool: Pool = db.pool) {
    const clock = new FakeClock();
    const notifier = new TrackingNotifier();
    const app = await buildApp({
      config: cfg,
      pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      notifier,
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    const bobId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'bob_71'`)).rows[0].id;
    const aliceId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'alice_71'`)).rows[0].id;
    return { app, clock, notifier, c: http(app), ta: a.token, tb: bo.token, bobId, aliceId, bobSecret: bo.totpSecret };
  }
  type Env = Awaited<ReturnType<typeof setup>>;

  const ttl = (clock: FakeClock): number => clock.now() + LIMITS.envelopeTtlMs;
  const bytes = (n = 100): Uint8Array => randomBytes(n);

  /** Queues envelopes straight into Bob's device 1; returns [id, bytes] pairs. */
  async function queue(e: Env, count: number, size = 100): Promise<[number, Uint8Array][]> {
    const out: [number, Uint8Array][] = [];
    for (let i = 0; i < count; i += 1) {
      const body = bytes(size);
      out.push([await insertEnvelope(db.pool, e.bobId, 1, body, ttl(e.clock)), body]);
    }
    return out;
  }

  const sendToBob = (e: Env, body: Uint8Array) =>
    e.c.post('/v1/messages/bob_71', { deviceListVersion: 1, messages: [{ deviceId: 1, envelope: b(body) }] }, e.ta);

  /** Opens a socket for Bob and waits for `ready`. */
  async function connect(e: Env, token = e.tb): Promise<TestSocket> {
    const s = await openSocket(e.app, { token });
    await s.waitFor((x) => x.frames.some((f) => f.type === 'ready'));
    return s;
  }

  const ackFrame = (ids: unknown) => JSON.stringify({ type: 'ack', ids });
  const depth = (e: Env) => queueDepth(db.pool, e.bobId, 1);

  describe('delivery', () => {
    it('sends the backlog in id order, then queue_empty, then live envelopes, and deletes on ack', async () => {
      const e = await setup();
      const first = await queue(e, 2);
      const s = await openSocket(e.app, { token: e.tb });
      await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
      expect(s.frames.map((f) => f.type)).toEqual(['ready', 'envelope', 'envelope', 'queue_empty']);
      expect(s.envelopes().map((f) => [f.id, f.envelope])).toEqual(first.map(([id, body]) => [id, b(body)]));

      const live = bytes(120);
      expect((await sendToBob(e, live)).status).toBe(204);
      await s.waitFor((x) => x.envelopes().length === 3);
      const third = s.envelopes()[2]!;
      expect(third.envelope).toBe(b(live));
      expect(third.id).toBeGreaterThan(first[1]![0]);
      // queue_empty is reported once only.
      expect(s.frames.filter((f) => f.type === 'queue_empty')).toHaveLength(1);

      expect(await depth(e)).toBe(3);
      s.send(ackFrame(s.envelopes().map((f) => f.id)));
      await waitFor(async () => (await depth(e)) === 0, 5000, 'queue to drain');
      expect(s.closed).toBeNull();
    });

    it('reports an empty queue right away', async () => {
      const e = await setup();
      const s = await openSocket(e.app, { token: e.tb });
      await s.waitFor((x) => x.frames.length === 2);
      expect(s.frames.map((f) => f.type)).toEqual(['ready', 'queue_empty']);
    });

    it('redelivers only unacknowledged envelopes after a reconnect', async () => {
      const e = await setup();
      const [one, two] = await queue(e, 2);
      const s1 = await connect(e);
      await s1.waitFor((x) => x.envelopes().length === 2);
      s1.send(ackFrame([one![0]]));
      await waitFor(async () => (await depth(e)) === 1, 5000, 'first ack');
      await s1.close();
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');

      const s2 = await openSocket(e.app, { token: e.tb });
      await s2.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
      expect(s2.envelopes().map((f) => [f.id, f.envelope])).toEqual([[two![0], b(two![1])]]);
    });

    it('ignores foreign, unknown, repeated and not-yet-sent ids and keeps delivering', async () => {
      const e = await setup();
      const aliceEnv = await insertEnvelope(db.pool, e.aliceId, 1, bytes(), ttl(e.clock));
      const [one] = await queue(e, 1);
      const s = await connect(e);
      await s.waitFor((x) => x.envelopes().length === 1);
      const unsent = await insertEnvelope(db.pool, e.bobId, 1, bytes(), ttl(e.clock));
      // `unsent` is stored but this socket has not been sent it yet.
      s.send(ackFrame([aliceEnv, 999_999, unsent, one![0], one![0]]));
      await waitFor(async () => (await depth(e)) === 1, 5000, 'ack applied');
      // Alice's envelope and the one never delivered to this socket are still stored.
      expect(await queueDepth(db.pool, e.aliceId, 1)).toBe(1);
      expect(await db.pool.query('SELECT 1 FROM envelopes WHERE id = $1', [unsent]).then((r) => r.rowCount)).toBe(1);
      expect(s.closed).toBeNull();

      // Deliveries continue, the not-yet-sent envelope included.
      await s.waitFor((x) => x.envelopes().length === 2);
      expect(s.envelopes()[1]!.id).toBe(unsent);
      expect((await sendToBob(e, bytes())).status).toBe(204);
      await s.waitFor((x) => x.envelopes().length === 3);
      expect(s.closed).toBeNull();
    });

    it('issues one delete for the same ids acknowledged in repeated frames', async () => {
      let deletes = 0;
      const counting = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (text: unknown, ...rest: unknown[]) => {
              if (typeof text === 'string' && text.includes('DELETE FROM envelopes')) deletes += 1;
              return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const e = await setup(config(), counting);
      const [one, two] = await queue(e, 2);
      const s = await connect(e);
      await s.waitFor((x) => x.envelopes().length === 2);
      deletes = 0;
      for (let i = 0; i < 5; i += 1) s.send(ackFrame([one![0]]));
      s.send(ackFrame([two![0], one![0]]));
      await waitFor(async () => (await depth(e)) === 0, 5000, 'acks applied');
      // One delete for `one`, one for `two`: the repeats never reached the database.
      expect(deletes).toBe(2);
      expect(s.closed).toBeNull();
    });

    it('drains a backlog of maximum-size envelopes for a client that reads and acknowledges', async () => {
      const e = await setup(config({ ws: { ackWindow: 100, authTimeoutMs: 5000, pingIntervalMs: 1000 } }));
      const all = await queue(e, 150, LIMITS.maxEnvelopeBytes);
      const s = await openSocket(e.app, { token: e.tb });
      s.ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const frame = JSON.parse(String(data));
        if (frame.type !== 'envelope') return;
        // Acknowledge as it arrives, like a real client.
        s.ws.send(ackFrame([frame.id]));
      });
      await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'), 30_000);
      await waitFor(async () => (await depth(e)) === 0, 10_000, 'queue to drain');
      expect(s.closed).toBeNull();
      const ids = s.envelopes().map((f) => f.id);
      expect(ids).toEqual(all.map(([id]) => id));
      expect(new Set(ids).size).toBe(150);
      expect(s.envelopes().every((f, i) => f.envelope === b(all[i]![1]))).toBe(true);
    });

    it('never has more than the window in flight, in ascending order, without repeats', async () => {
      const e = await setup();
      const all = await queue(e, 150);
      const s = await connect(e);
      await s.waitFor((x) => x.envelopes().length === 100);
      // The window is full: nothing more arrives, and no queue_empty yet.
      e.app.ctx.notifier.notify(e.bobId, 1);
      e.app.ctx.notifier.notify(e.bobId, 1);
      await new Promise((r) => setTimeout(r, 50));
      expect(s.envelopes()).toHaveLength(100);
      expect(s.frames.some((f) => f.type === 'queue_empty')).toBe(false);

      s.send(ackFrame(s.envelopes().slice(0, 30).map((f) => f.id)));
      await s.waitFor((x) => x.envelopes().length === 130);
      s.send(ackFrame(s.envelopes().slice(30, 100).map((f) => f.id)));
      await s.waitFor((x) => x.envelopes().length === 150);
      await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));

      const ids = s.envelopes().map((f) => f.id);
      expect(ids).toEqual(all.map(([id]) => id));
      expect(new Set(ids).size).toBe(150);
    });

    it('never delivers expired envelopes', async () => {
      const e = await setup();
      const [stale] = await queue(e, 1);
      const fresh = await insertEnvelope(db.pool, e.bobId, 1, bytes(), ttl(e.clock) + 10 * STEP_MS);
      e.clock.advance(LIMITS.envelopeTtlMs + 1);
      const s = await openSocket(e.app, { token: e.tb });
      await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
      expect(s.envelopes().map((f) => f.id)).toEqual([fresh]);
      expect(s.envelopes().some((f) => f.id === stale![0])).toBe(false);
    });
  });

  describe('authentication', () => {
    it('closes 4002 when no frame arrives in time', async () => {
      const e = await setup();
      const s = await openSocket(e.app);
      expect(await s.waitForClose()).toEqual({ code: WS_CLOSE.unauthorized, reason: 'unauthorized' });
    });

    it('closes bad, unknown, revoked and malformed tokens with the same code and reason', async () => {
      const e = await setup();
      // A second device for Bob, then removed: its token is revoked.
      e.clock.advance(STEP_MS);
      const second = await login(e.app, bob, e.bobSecret, e.clock);
      expect(second.status).toBe(200);
      expect((await e.c.del(`/v1/devices/${second.body.deviceId}`, undefined, e.tb)).status).toBe(204);

      const tokens: unknown[] = ['garbage', b(randomBytes(32)), second.body.token, '', 'A'.repeat(44), 5, null];
      const results: { code: number; reason: string }[] = [];
      for (const token of tokens) {
        const s = await openSocket(e.app);
        await s.opened;
        s.send(JSON.stringify({ type: 'auth', token }));
        results.push(await s.waitForClose());
      }
      expect(results).toEqual(tokens.map(() => ({ code: WS_CLOSE.unauthorized, reason: 'unauthorized' })));
      // And an auth frame without a token at all.
      const s = await openSocket(e.app);
      await s.opened;
      s.send('{"type":"auth"}');
      expect((await s.waitForClose()).code).toBe(WS_CLOSE.unauthorized);
      expect(e.notifier.live.size).toBe(0);
    });

    const protocolCases: [string, string | Buffer, boolean][] = [
      ['a binary frame', Buffer.from([1, 2, 3]), true],
      ['a JSON string', '"x"', false],
      ['a JSON array', '[]', false],
      ['not JSON', '{nope', false],
      ['an ack before auth', '{"type":"ack","ids":[1]}', false],
      ['an unknown type', '{"type":"nope"}', false],
      ['null', 'null', false],
    ];
    it.each(protocolCases)('closes 4003 on %s before auth', async (_name, payload, binary) => {
      const e = await setup();
      const s = await openSocket(e.app);
      await s.opened;
      s.send(payload, binary);
      expect(await s.waitForClose()).toEqual({ code: WS_CLOSE.protocol, reason: 'protocol' });
    });

    const afterAuth: [string, string | Buffer, boolean][] = [
      ['a binary frame', Buffer.from([1]), true],
      ['a second auth', '{"type":"auth","token":"x"}', false],
      ['an unknown type', '{"type":"nope"}', false],
      ['not JSON', 'oops', false],
      ['an array', '[1]', false],
      ['no ids', '{"type":"ack"}', false],
      ['an empty ids list', ackFrame([]), false],
      ['101 ids', ackFrame(Array.from({ length: 101 }, (_, i) => i + 1)), false],
      ['id zero', ackFrame([0]), false],
      ['a negative id', ackFrame([-1]), false],
      ['a fractional id', ackFrame([1.5]), false],
      ['a string id', ackFrame(['1']), false],
      ['an unsafe integer id', '{"type":"ack","ids":[9007199254740993]}', false],
      ['ids that are not an array', '{"type":"ack","ids":1}', false],
    ];
    it.each(afterAuth)('closes 4003 on %s after auth', async (_name, payload, binary) => {
      const e = await setup();
      const s = await connect(e);
      s.send(payload, binary);
      expect(await s.waitForClose()).toEqual({ code: WS_CLOSE.protocol, reason: 'protocol' });
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
    });

    it('accepts an ack of exactly 100 ids and duplicates within one frame', async () => {
      const e = await setup();
      const [one] = await queue(e, 1);
      const s = await connect(e);
      await s.waitFor((x) => x.envelopes().length === 1);
      s.send(ackFrame([one![0], one![0], ...Array.from({ length: 98 }, (_, i) => 900_000 + i)]));
      await waitFor(async () => (await depth(e)) === 0, 5000, 'ack');
      expect(s.closed).toBeNull();
    });

    it('answers a plain GET without an upgrade with a JSON error', async () => {
      const e = await setup();
      const res = await e.c.get('/v1/messages/ws');
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'invalid_request' });
    });
  });

  describe('replacement and revocation', () => {
    it('a second connection for the device closes the first with 4000 and gets later deliveries', async () => {
      const e = await setup();
      const s1 = await connect(e);
      const s2 = await connect(e);
      expect(await s1.waitForClose()).toEqual({ code: WS_CLOSE.replaced, reason: 'replaced' });
      expect((await sendToBob(e, bytes())).status).toBe(204);
      await s2.waitFor((x) => x.envelopes().length === 1);
      expect(s1.envelopes()).toHaveLength(0);
      expect(e.notifier.live.size).toBe(1);
    });

    it('closes with 4001 when the device is revoked between the token check and the registration', async () => {
      let hits = 0;
      const racing = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (text: unknown, ...rest: unknown[]) => {
              const result = await (target.query as (...a: unknown[]) => Promise<unknown>)(text, ...rest);
              // The first token lookup of the socket succeeds; the device is then removed, as a
              // concurrent revocation would, before the socket registers with the notifier.
              if (typeof text === 'string' && text.includes('token_hash')) {
                hits += 1;
                if (hits === 1) await target.query('DELETE FROM devices WHERE token_hash IS NOT NULL AND account_id = (SELECT id FROM accounts WHERE username = $1)', ['bob_71']);
              }
              return result;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const e = await setup(config(), racing);
      hits = 0;
      const s = await openSocket(e.app, { token: e.tb });
      expect(await s.waitForClose()).toEqual({ code: WS_CLOSE.revoked, reason: 'revoked' });
      expect(s.frames).toEqual([]);
      expect(hits).toBe(2);
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
    });

    it('sends ready before any envelope even when a notification arrives during the revocation re-check', async () => {
      let lookups = 0;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const holding = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (text: unknown, ...rest: unknown[]) => {
              // Hold the socket's second token lookup (the re-check after registering).
              if (typeof text === 'string' && text.includes('token_hash')) {
                lookups += 1;
                if (lookups === 2) await gate;
              }
              return (target.query as (...a: unknown[]) => Promise<unknown>)(text, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const e = await setup(config(), holding);
      lookups = 0;
      const s = await openSocket(e.app, { token: e.tb });
      await waitFor(() => lookups === 2 && e.notifier.live.size === 1, 5000, 're-check in flight');
      // The listener is registered and the re-check is pending: a send now notifies it.
      const [stored] = await queue(e, 1);
      e.app.ctx.notifier.notify(e.bobId, 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(s.frames).toEqual([]);
      release();
      await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
      expect(s.frames.map((f) => f.type)).toEqual(['ready', 'envelope', 'queue_empty']);
      expect(s.envelopes()[0]!.id).toBe(stored![0]);
      expect(s.closed).toBeNull();
    });

    it('closes with 4001 when the notifier revokes the device or the account', async () => {
      const e = await setup();
      const s1 = await connect(e);
      e.app.ctx.notifier.close(e.bobId, 1, 'revoked');
      expect(await s1.waitForClose()).toEqual({ code: WS_CLOSE.revoked, reason: 'revoked' });
      const s2 = await connect(e);
      e.app.ctx.notifier.closeAccount(e.bobId, 'revoked');
      expect((await s2.waitForClose()).code).toBe(WS_CLOSE.revoked);
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
    });

    it('closes live sockets when the app closes', async () => {
      const e = await setup();
      const s = await connect(e);
      const idle = await openSocket(e.app);
      await idle.opened;
      await e.app.close();
      await s.waitForClose();
      await idle.waitForClose();
      expect(e.notifier.live.size).toBe(0);
    });
  });

  describe('hostile sockets', () => {
    it('accepts eight idle unauthenticated sockets per prefix and refuses the ninth before upgrading', async () => {
      const e = await setup(config({ ws: { ackWindow: 100, authTimeoutMs: 1500, pingIntervalMs: 200 } }));
      const idle: TestSocket[] = [];
      for (let i = 0; i < 8; i += 1) idle.push(await openSocket(e.app));
      await Promise.all(idle.map((s) => s.opened));
      expect(idle.every((s) => s.closed === null)).toBe(true);

      const ninth = await openSocket(e.app);
      await ninth.waitForClose();
      expect(ninth.status).toBe(429);
      expect(JSON.parse(ninth.refusal?.text ?? '')).toEqual({ error: 'rate_limited' });
      expect(ninth.refusal?.headers['retry-after']).toBe('2');

      // After the idle ones time out (4002) there is room again.
      for (const s of idle) expect((await s.waitForClose()).code).toBe(WS_CLOSE.unauthorized);
      const again = await openSocket(e.app);
      await again.opened;
      expect(again.closed).toBeNull();
      expect(again.status).toBeNull();
    });

    it('does not leak unauthenticated slots over many connect, auth and close cycles', async () => {
      const e = await setup(config({ ws: { ackWindow: 100, authTimeoutMs: 10_000, pingIntervalMs: 200 } }));
      for (let i = 0; i < 30; i += 1) {
        // Closed before authenticating.
        const a = await openSocket(e.app);
        await a.opened;
        await a.close();
        // Authenticated, then closed.
        const s = await connect(e);
        await s.close();
        // Authentication failed.
        const bad = await openSocket(e.app, { token: 'nope' });
        await bad.waitForClose();
      }
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
      // Every slot is free again: eight unauthenticated sockets fit, a ninth does not.
      const idle: TestSocket[] = [];
      for (let i = 0; i < 8; i += 1) idle.push(await openSocket(e.app));
      await Promise.all(idle.map((s) => s.opened));
      expect(idle.every((s) => s.closed === null)).toBe(true);
      const ninth = await openSocket(e.app);
      await ninth.waitForClose();
      expect(ninth.status).toBe(429);
      // Authenticating frees a slot: one of the idle sockets signs in and a new one fits.
      const first = idle[0] as TestSocket;
      first.send(JSON.stringify({ type: 'auth', token: e.tb }));
      await first.waitFor((x) => x.frames.some((f) => f.type === 'ready'));
      const next = await openSocket(e.app);
      await next.opened;
      expect(next.closed).toBeNull();
      expect(next.status).toBeNull();
    });

    it('keeps counting a closing unauthenticated socket until it is really gone', async () => {
      const e = await setup(config({ ws: { ackWindow: 100, authTimeoutMs: 20_000, pingIntervalMs: 200, closeTimeoutMs: 3000 } }));
      // Eight clients that send garbage and then never read, so they never answer the close frame.
      const stubborn: TestSocket[] = [];
      for (let i = 0; i < 8; i += 1) {
        const s = await openSocket(e.app);
        await s.opened;
        s.pauseReading();
        s.send('garbage');
        stubborn.push(s);
      }
      const clients = [...e.app.websocketServer.clients];
      expect(clients).toHaveLength(8);
      // The server has started closing every one of them (readyState CLOSING) ...
      await waitFor(() => clients.every((c) => c.readyState === 2), 5000, 'server-side closing');
      // ... but each still holds its TCP connection, so each still counts against the prefix.
      const refused = await openSocket(e.app);
      await refused.waitForClose();
      expect(refused.status).toBe(429);
      // The close timeout destroys them, and then the slots are free again.
      await waitFor(() => e.app.websocketServer.clients.size === 0, 8000, 'close timeout');
      await waitFor(async () => {
        const probe = await openSocket(e.app);
        await probe.opened;
        const accepted = probe.status === null && probe.closed === null;
        await probe.close();
        return accepted;
      }, 8000, 'slots to be released');
      for (const s of stubborn) await s.close();
    });

    it('caps unauthenticated sockets at 256 in total across prefixes', async () => {
      const cfg = config({ trustProxy: 1, ws: { ackWindow: 100, authTimeoutMs: 20_000, pingIntervalMs: 200 } });
      const e = await setup(cfg);
      const idle: TestSocket[] = [];
      for (let i = 0; i < 256; i += 1) idle.push(await openSocket(e.app, { forwardedFor: `10.${i >> 8}.${i & 255}.1` }));
      await Promise.all(idle.map((s) => s.opened));
      expect(idle.every((s) => s.closed === null)).toBe(true);
      const extra = await openSocket(e.app, { forwardedFor: '172.16.0.1' });
      await extra.waitForClose();
      expect(extra.status).toBe(429);
      await Promise.all(idle.map((s) => s.close()));
      const fine = await openSocket(e.app, { forwardedFor: '172.16.0.1' });
      await fine.opened;
      expect(fine.closed).toBeNull();
    });

    it('closes a client that never answers pings within two intervals, and keeps one that does', async () => {
      const e = await setup();
      const quiet = await openSocket(e.app, { token: e.tb, noPong: true });
      await quiet.waitFor((x) => x.frames.some((f) => f.type === 'ready'));
      const started = Date.now();
      await quiet.waitForClose();
      // Interval 200 ms: ping at 200, found unanswered at 400; allow generous scheduling slack.
      expect(Date.now() - started).toBeLessThan(1500);
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');

      const polite = await connect(e);
      await new Promise((r) => setTimeout(r, 700));
      expect(polite.closed).toBeNull();
    });

    it('pauses at the high-water mark and closes a socket that never drains with 4004, within bounded memory', async () => {
      const PING_MS = 1000;
      const e = await setup(config({ ws: { ackWindow: 100, authTimeoutMs: 5000, pingIntervalMs: PING_MS } }));
      // Far more than any kernel socket buffer plus the 1 MiB high-water mark can hold.
      await queue(e, 100, LIMITS.maxEnvelopeBytes);
      const s = await openSocket(e.app, { token: e.tb });
      await s.opened;
      s.pauseReading();
      await waitFor(() => e.notifier.live.size === 1, 5000, 'registration');
      const server = [...e.app.websocketServer.clients][0]!;
      // Back-pressure: the buffer never grows past the high-water mark plus the envelope that crossed it.
      let peak = 0;
      const sampler = setInterval(() => (peak = Math.max(peak, server.bufferedAmount)), 5);
      const started = Date.now();
      try {
        await waitFor(() => e.notifier.live.size === 0, 10_000, 'slow consumer to be dropped');
      } finally {
        clearInterval(sampler);
      }
      // The buffer filled during the first interval; the stall is detected one ping interval later
      // (the missed-pong rule would only fire at two). Generous slack for scheduling.
      expect(Date.now() - started).toBeLessThan(2 * PING_MS + 1500);
      peak = Math.max(peak, server.bufferedAmount);
      const envelopeFrame = Math.ceil((LIMITS.maxEnvelopeBytes * 4) / 3) + 100;
      expect(peak).toBeLessThanOrEqual(1_048_576 + envelopeFrame);
      expect((await e.c.get('/v1/health')).status).toBe(200);
      s.resumeReading();
      expect((await s.waitForClose(10_000)).code).toBe(WS_CLOSE.slowConsumer);
      // Nothing was lost: the queue is untouched for the next connection.
      expect(await depth(e)).toBe(100);
    });

    it('closes on a frame over 8192 bytes without harming the server', async () => {
      const e = await setup();
      const s = await connect(e);
      s.send(JSON.stringify({ type: 'ack', ids: [1], pad: 'x'.repeat(9000) }));
      expect([WS_CLOSE.protocol, 1009]).toContain((await s.waitForClose()).code);
      expect((await e.c.get('/v1/health')).status).toBe(200);
      const t = await openSocket(e.app);
      await t.opened;
      t.send('x'.repeat(100_000));
      expect([WS_CLOSE.protocol, 1009]).toContain((await t.waitForClose()).code);
      expect((await e.c.get('/v1/health')).status).toBe(200);
    });

    it('ends a flood of 2000 garbage frames in a close', async () => {
      const e = await setup();
      const s = await connect(e);
      for (let i = 0; i < 2000; i += 1) s.ws.send(i % 2 === 0 ? 'garbage' : '{"type":"nope"}');
      expect((await s.waitForClose()).code).toBe(WS_CLOSE.protocol);
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
      expect((await e.c.get('/v1/health')).status).toBe(200);
    });

    it('closes with 1011, logs only a code and survives when the database fails mid-delivery', async () => {
      let failing = false;
      const flaky = new Proxy(db.pool, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return (text: unknown, ...rest: unknown[]) => {
              if (failing && typeof text === 'string' && text.includes('FROM envelopes')) {
                return Promise.reject(Object.assign(new Error('secret detail 4711'), { code: '57P01' }));
              }
              return (target.query as (...a: unknown[]) => unknown)(text, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const e = await setup(config(), flaky);
      await queue(e, 1);
      failing = true;
      const s = await openSocket(e.app, { token: e.tb });
      expect(await s.waitForClose()).toEqual({ code: 1011, reason: 'internal' });
      failing = false;
      expect((await e.c.get('/v1/health')).status).toBe(200);
      const logged = logs.join('');
      expect(logged).toContain('57P01');
      expect(logged).not.toContain('4711');
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
    });
  });

  describe('logs', () => {
    it('never contain tokens, usernames, account or device ids, addresses or envelope bytes', async () => {
      const e = await setup();
      const sent = bytes(200);
      const backlog = await queue(e, 1);
      const s = await connect(e);
      expect((await sendToBob(e, sent)).status).toBe(204);
      await s.waitFor((x) => x.envelopes().length === 2);
      s.send(ackFrame(s.envelopes().map((f) => f.id)));
      await waitFor(async () => (await depth(e)) === 0, 5000, 'ack');
      const bad = await openSocket(e.app, { token: b(randomBytes(32)) });
      await bad.waitForClose();
      const odd = await openSocket(e.app);
      await odd.opened;
      odd.send('{"type":"nope"}');
      await odd.waitForClose();
      await s.close();
      await waitFor(() => e.notifier.live.size === 0, 5000, 'unregister');
      await e.app.close();

      const text = logs.join('');
      for (const secret of [e.tb, e.ta, 'bob_71', 'alice_71', 'Bob_71', e.bobId, e.aliceId, b(sent), b(backlog[0]![1]), 'deviceId']) {
        expect(text, secret).not.toContain(secret);
      }
      // The only line that names an address is Fastify's own announcement of the listening socket.
      const lines = text.split('\n').filter((l) => l !== '' && !l.includes('Server listening'));
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(line).not.toContain('127.0.0.1');
    });
  });
});
