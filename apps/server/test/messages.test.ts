import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { LIMITS } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import type { Pool, PoolClient } from '../src/db';
import type { DeliveryNotifier } from '../src/delivery';
import { createInlineHasher } from '../src/hasher';
import { fetchEnvelopes, insertEnvelope, sweepExpiredEnvelopes } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { beginSignup, login, makeFixture, signedListWire, signedPreKeyWire, signUp, totpCode, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const b = toBase64Url;

/** Sign-ups from one address are limited; these tests make many accounts. */
const config = (over: Partial<Config> = {}): Config => {
  const base = testConfig(over);
  return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...over.limits } };
};

/** Records every `notify`, and (to prove it ran after the commit) the queue length a fresh connection saw then. */
class RecordingNotifier implements DeliveryNotifier {
  readonly calls: [string, number][] = [];
  readonly visible: Promise<number>[] = [];
  constructor(private readonly pool: () => Pool) {}
  register(): () => void {
    return () => {};
  }
  notify(accountId: string, deviceId: number): void {
    this.calls.push([accountId, deviceId]);
    this.visible.push(
      this.pool()
        .query('SELECT count(*)::int AS n FROM envelopes WHERE account_id = $1 AND device_id = $2', [accountId, deviceId])
        .then((r) => r.rows[0].n as number),
    );
  }
  close(): void {}
  closeAccount(): void {}
}

describe('POST /v1/messages/:username', () => {
  let db: TestDatabase;
  let base: Fixture;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    base = await makeFixture();
    alice = { ...base, username: 'Alice_61' };
    bob = { ...base, username: 'Bob_61' };
  });
  beforeEach(async () => {
    logs = [];
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function make(cfg: Config = config(), custom?: DeliveryNotifier) {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier(() => db.pool);
    const app = await buildApp({
      config: cfg,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      notifier: custom ?? notifier,
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    return { app, clock, notifier, c: http(app) };
  }

  /**
   * Alice (device 1) and Bob: device 1 and device 2, both with a signed prekey and on the signed
   * list at version 2.
   */
  async function pair(cfg?: Config, opts: { signDevice2?: boolean; notifier?: DeliveryNotifier } = {}) {
    const ctx = await make(cfg, opts.notifier);
    const { app, clock, c } = ctx;
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    clock.advance(STEP_MS);
    const second = await login(app, bob, bo.totpSecret, clock);
    expect(second.status).toBe(200);
    const tb2: string = second.body.token;
    if (opts.signDevice2 !== false) {
      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 2) }, tb2)).status).toBe(200);
    }
    expect((await c.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), bo.token)).status).toBe(200);
    const bobId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'bob_61'`)).rows[0].id;
    const aliceId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'alice_61'`)).rows[0].id;
    return { ...ctx, ta: a.token, tb1: bo.token, tb2, bobId, aliceId, aliceSecret: a.totpSecret, bobSecret: bo.totpSecret };
  }

  const env = (n = 100): Uint8Array => randomBytes(n);
  const msgs = (version: number, items: [number, Uint8Array][]) => ({
    deviceListVersion: version,
    messages: items.map(([deviceId, e]) => ({ deviceId, envelope: b(e) })),
  });

  const stored = async () =>
    (await db.pool.query('SELECT id, account_id, device_id, body, expires_at FROM envelopes ORDER BY id')).rows.map((r) => ({
      accountId: r.account_id as string,
      deviceId: r.device_id as number,
      body: new Uint8Array(r.body as Buffer),
      expiresAt: r.expires_at as number,
    }));

  const count = async (): Promise<number> => (await db.pool.query('SELECT count(*)::int AS n FROM envelopes')).rows[0].n;

  async function waitForBlocked(n: number) {
    for (let i = 0; i < 400; i += 1) {
      const res = await db.pool.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (res.rows[0].n >= n) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`fewer than ${n} backends blocked on a lock`);
  }

  /** Holds `sql` (a lock) in a second connection; the caller changes rows through `client` and then `release`s. */
  async function hold(sql: string, params: unknown[]) {
    const client: PoolClient = await db.pool.connect();
    await client.query('BEGIN');
    await client.query(sql, params);
    return {
      client,
      async release() {
        await client.query('COMMIT');
        client.release();
      },
    };
  }

  describe('delivery', () => {
    it('stores one envelope per recipient device, nothing about the sender, and notifies after the commit', async () => {
      const { c, ta, bobId, notifier } = await pair();
      const e1 = env();
      const e2 = env();
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[2, e2], [1, e1]]), ta);
      expect(res.status).toBe(204);
      expect(res.body).toBeUndefined();

      const rows = await stored();
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.accountId === bobId)).toBe(true);
      expect(rows.find((r) => r.deviceId === 1)?.body).toEqual(e1);
      expect(rows.find((r) => r.deviceId === 2)?.body).toEqual(e2);
      // Nothing in the row names the sender.
      const cols = await db.pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'envelopes' ORDER BY column_name`,
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(['account_id', 'body', 'device_id', 'ephemeral', 'expires_at', 'id']);

      // What each device would be handed.
      expect((await fetchEnvelopes(db.pool, bobId, 1, 0, 10, 0)).map((e) => e.body)).toEqual([e1]);
      expect((await fetchEnvelopes(db.pool, bobId, 2, 0, 10, 0)).map((e) => e.body)).toEqual([e2]);

      expect(notifier.calls).toEqual([[bobId, 1], [bobId, 2]]);
      // Each notification fired when the envelope was already committed and visible to others.
      expect(await Promise.all(notifier.visible)).toEqual([1, 1]);
    });

    it('stores expires_at as the injected clock plus 30 days', async () => {
      const { c, clock, ta } = await pair();
      const at = clock.now();
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      expect(LIMITS.envelopeTtlMs).toBe(30 * 24 * HOUR_MS);
      expect((await stored()).map((r) => r.expiresAt)).toEqual([at + 30 * 24 * HOUR_MS, at + 30 * 24 * HOUR_MS]);
    });

    it('stores an ephemeral send for 10 s; it is not fetched after that and the sweeper removes it', async () => {
      const { c, clock, ta, bobId } = await pair();
      const at = clock.now();
      expect((await c.post('/v1/messages/bob_61', { ...msgs(2, [[1, env()], [2, env()]]), ephemeral: true }, ta)).status).toBe(204);
      expect((await stored()).map((r) => r.expiresAt)).toEqual([at + LIMITS.ephemeralTtlMs, at + LIMITS.ephemeralTtlMs]);
      expect(LIMITS.ephemeralTtlMs).toBe(10_000);
      expect(await fetchEnvelopes(db.pool, bobId, 1, 0, 10, clock.now())).toHaveLength(1);
      clock.advance(10_001);
      expect(await fetchEnvelopes(db.pool, bobId, 1, 0, 10, clock.now())).toEqual([]);
      expect(await sweepExpiredEnvelopes(db.pool, clock.now())).toBe(2);
      expect(await count()).toBe(0);
    });

    it('removes an ephemeral envelope within seconds (a 5 s sweep of its own), and leaves a normal one', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const { c, clock, ta } = await pair();
        expect((await c.post('/v1/messages/bob_61', { ...msgs(2, [[1, env()], [2, env()]]), ephemeral: true }, ta)).status).toBe(204);
        expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
        expect(await count()).toBe(4);
        clock.advance(10_001);
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(async () => expect(await count()).toBe(2));
        expect((await db.pool.query('SELECT ephemeral FROM envelopes')).rows).toEqual([{ ephemeral: false }, { ephemeral: false }]);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, 'yes'])('rejects ephemeral %j as invalid_request', async (ephemeral) => {
      const { c, ta } = await pair();
      const res = await c.post('/v1/messages/bob_61', { ...msgs(2, [[1, env()], [2, env()]]), ephemeral }, ta);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
      expect(await count()).toBe(0);
    });

    it('accepts the smallest and largest envelope', async () => {
      const { c, ta } = await pair();
      const small = env(LIMITS.minEnvelopeBytes);
      const large = env(LIMITS.maxEnvelopeBytes);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, small], [2, large]]), ta)).status).toBe(204);
      expect((await stored()).map((r) => r.body.length)).toEqual([73, 65536]);
    });
  });

  describe('device set mismatches', () => {
    async function expectStale(version: number, items: [number, Uint8Array][]) {
      const { c, ta, notifier } = await pair();
      const before = await db.pool.query('SELECT * FROM devices ORDER BY account_id, id');
      const res = await c.post('/v1/messages/bob_61', msgs(version, items), ta);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(0);
      expect((await db.pool.query('SELECT * FROM devices ORDER BY account_id, id')).rows).toEqual(before.rows);
      expect(notifier.calls).toEqual([]);
    }

    it('an envelope for device 1 only is 409', () => expectStale(2, [[1, env()]]));
    it('an extra envelope for device 3 is 409', () => expectStale(2, [[1, env()], [2, env()], [3, env()]]));
    it('a device list version that is too old is 409', () => expectStale(1, [[1, env()], [2, env()]]));
    it('a device list version that is too new is 409', () => expectStale(3, [[1, env()], [2, env()]]));
    it('an empty send to a recipient with devices is 409', () => expectStale(2, []));

    it('a device that is a row but not on the signed list is neither required nor allowed', async () => {
      const { app, c, clock, ta, bobSecret } = await pair();
      clock.advance(STEP_MS);
      const third = await login(app, bob, bobSecret, clock);
      expect(third.status).toBe(200);
      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 3) }, third.body.token)).status).toBe(200);

      const withThird = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()], [3, env()]]), ta);
      expect(withThird.status).toBe(409);
      expect(await count()).toBe(0);
      const without = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(without.status).toBe(204);
      expect((await stored()).map((r) => r.deviceId)).toEqual([1, 2]);
    });

    it('a listed device without a signed prekey is not deliverable until it has one', async () => {
      const { c, ta, tb2, bobId } = await pair(undefined, { signDevice2: false });
      const only1 = msgs(2, [[1, env()]]);
      expect((await c.post('/v1/messages/bob_61', only1, ta)).status).toBe(204);
      expect((await stored()).map((r) => [r.accountId, r.deviceId])).toEqual([[bobId, 1]]);

      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 2) }, tb2)).status).toBe(200);
      const again = await c.post('/v1/messages/bob_61', only1, ta);
      expect(again.status).toBe(409);
      expect(again.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(1);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
    });
  });

  describe('sending to yourself', () => {
    async function aliceWithTwoDevices() {
      const ctx = await make();
      const { app, clock, c } = ctx;
      const a = await signUp(app, clock, alice);
      clock.advance(STEP_MS);
      const second = await login(app, alice, a.totpSecret, clock);
      const t2: string = second.body.token;
      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(alice, 2) }, t2)).status).toBe(200);
      expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), a.token)).status).toBe(200);
      const aliceId: string = (await db.pool.query(`SELECT id FROM accounts WHERE username = 'alice_61'`)).rows[0].id;
      return { ...ctx, t1: a.token, t2, aliceId };
    }

    it('delivers to the other devices only', async () => {
      const { c, t1, t2, aliceId, notifier } = await aliceWithTwoDevices();
      const e = env();
      expect((await c.post('/v1/messages/Alice_61', msgs(2, [[2, e]]), t1)).status).toBe(204);
      expect((await stored()).map((r) => [r.accountId, r.deviceId, r.body])).toEqual([[aliceId, 2, e]]);
      expect(notifier.calls).toEqual([[aliceId, 2]]);
      // Including the sender's own device is a mismatch.
      expect((await c.post('/v1/messages/alice_61', msgs(2, [[1, env()], [2, env()]]), t1)).status).toBe(409);
      // And from device 2 it is device 1 that is wanted.
      expect((await c.post('/v1/messages/alice_61', msgs(2, [[1, env()]]), t2)).status).toBe(204);
      expect(await count()).toBe(2);
    });

    it('an empty send from the only device is a 204 no-op that costs no distinct-recipient slot', async () => {
      const { c, ta, notifier } = await pair(config({ limits: { ...testConfig().limits, sendRecipientsPerAccountPerHour: 1 } }));
      for (let i = 0; i < 3; i++) expect((await c.post('/v1/messages/alice_61', msgs(1, []), ta)).status).toBe(204);
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
      // The one slot is still free for a real recipient; a second new one is limited.
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      expect((await c.post('/v1/messages/nobody_61', msgs(0, []), ta)).status).toBe(429);
    });
  });

  describe('shape', () => {
    async function expectInvalid(body: unknown, opts: { raw?: string } = {}) {
      const { app, c, ta, notifier } = await pair();
      const res =
        opts.raw === undefined
          ? await c.post('/v1/messages/bob_61', body, ta)
          : await app.inject({
              method: 'POST',
              url: '/v1/messages/bob_61',
              headers: { authorization: `Bearer ${ta}`, 'content-type': 'application/json' },
              payload: opts.raw,
            }).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) as unknown }));
      expect(res.status).toBe(opts.raw === undefined ? 400 : 413);
      expect(res.body).toEqual({ error: opts.raw === undefined ? 'invalid_request' : 'too_large' });
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    }
    const good = (): [number, Uint8Array][] => [[1, env()], [2, env()]];
    const withEnvelope = (envelope: string) => ({ deviceListVersion: 2, messages: [{ deviceId: 1, envelope }, { deviceId: 2, envelope: b(env()) }] });

    it('rejects a 72-byte envelope', () => expectInvalid(withEnvelope(b(env(72)))));
    it('rejects a 65 537-byte envelope', () => expectInvalid(withEnvelope(b(env(65_537)))));
    it('rejects a padded envelope', () => expectInvalid(withEnvelope(`${b(env(100))}=`)));
    it('rejects a non-url-safe envelope', () => expectInvalid(withEnvelope(`${b(env(100)).slice(2)}+/`)));
    it('rejects a non-canonical envelope', () => {
      // 100 bytes leave 4 spare bits in the last character; a final byte of 0x01 ends in 'Q' (010000), so 'R'
      // (010001) is the same data with a spare bit set.
      const text = b(new Uint8Array(100).fill(1));
      expect(text.endsWith('Q')).toBe(true);
      const tampered = `${text.slice(0, -1)}R`;
      return expectInvalid(withEnvelope(tampered));
    });
    it('rejects duplicate device ids', () =>
      expectInvalid({ deviceListVersion: 2, messages: [{ deviceId: 1, envelope: b(env()) }, { deviceId: 1, envelope: b(env()) }] }));
    it('rejects 65 messages', () =>
      expectInvalid(msgs(2, Array.from({ length: 65 }, (_, i): [number, Uint8Array] => [i + 1, env()]))));
    it('rejects a missing messages field', () => expectInvalid({ deviceListVersion: 2 }));
    it('rejects a missing deviceListVersion', () => expectInvalid({ messages: [] }));
    it('rejects an extra field', () => expectInvalid({ ...msgs(2, good()), extra: 1 }));
    it('rejects a non-integer version', () => expectInvalid({ ...msgs(2, good()), deviceListVersion: 2.5 }));

    it('rejects a body over 6 291 456 bytes with 413', () => {
      const pad = 'a'.repeat(6_291_456);
      return expectInvalid(undefined, { raw: `{"deviceListVersion":2,"messages":[],"pad":"${pad}"}` });
    });
  });

  describe('recipient names', () => {
    it('finds a name whatever its case', async () => {
      const { c, ta, bobId } = await pair();
      expect((await c.post('/v1/messages/Bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      expect((await stored()).every((r) => r.accountId === bobId)).toBe(true);
    });

    it('answers unknown, pending, retired and invalid names with the same 404', async () => {
      const { app, c, clock, ta } = await pair();
      await beginSignup(app, clock, { ...base, username: 'Carol_61' });
      const dave: Fixture = { ...base, username: 'Dave_61' };
      const d = await signUp(app, clock, dave);
      clock.advance(STEP_MS);
      const gone = await c.del('/v1/account', { authKey: b(dave.authKey), code: totpCode(d.totpSecret, clock.now()) }, d.token);
      expect(gone.status).toBe(204);

      const names = ['nobody_61', 'carol_61', 'dave_61', 'b0b!', 'x'.repeat(2000), '%20', 'B%C3%96B', 'bob_61%00'];
      const answers = [];
      for (const name of names) {
        const res = await c.post(`/v1/messages/${name}`, msgs(0, []), ta);
        answers.push({ name: name.slice(0, 12), status: res.status, body: res.body, headers: Object.keys(res.headers).sort() });
      }
      const first = answers[0]!;
      expect(first).toMatchObject({ status: 404, body: { error: 'not_found' } });
      for (const a of answers) expect({ ...a, name: '' }, a.name).toEqual({ ...first, name: '' });
      expect(await count()).toBe(0);
    });

    it('is 401 without a token, with a malformed one, and after the token is revoked', async () => {
      const { c, tb1, tb2 } = await pair();
      for (const token of [undefined, 'A'.repeat(43), 'nonsense']) {
        const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), token);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid_credentials' });
      }
      expect((await c.del('/v1/devices/2', undefined, tb1)).status).toBe(204);
      expect((await c.post('/v1/messages/alice_61', msgs(1, []), tb2)).status).toBe(401);
      expect(await count()).toBe(0);
    });
  });

  describe('racing a device change', () => {
    it('a device deleted while the send waits for its row lock is 409 and stores nothing', async () => {
      const { c, ta, bobId, notifier } = await pair();
      const lock = await hold('SELECT 1 FROM devices WHERE account_id = $1 AND id = 2 FOR UPDATE', [bobId]);
      const pending = c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      try {
        await waitForBlocked(1);
        await lock.client.query('DELETE FROM devices WHERE account_id = $1 AND id = 2', [bobId]);
      } finally {
        await lock.release();
      }
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    });

    it('a send that loses a deadlock on device rows is 409 and stores nothing, never a 500', async () => {
      const { c, ta, bobId, notifier } = await pair();
      // The other writer holds device 2; the send locks device 1 and waits for 2. The other writer
      // then asks for device 1: a cycle. The send has waited longest, so its deadlock check (after
      // deadlock_timeout) finds the cycle and aborts the send, not the other writer.
      const lock = await hold('SELECT 1 FROM devices WHERE account_id = $1 AND id = 2 FOR UPDATE', [bobId]);
      const pending = c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      try {
        await waitForBlocked(1);
        await lock.client.query('SELECT 1 FROM devices WHERE account_id = $1 AND id = 1 FOR UPDATE', [bobId]);
      } finally {
        await lock.release();
      }
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    });

    it('a signed prekey removed while the send waits for its row lock is 409 and stores nothing', async () => {
      const { c, ta, bobId } = await pair();
      const lock = await hold('SELECT 1 FROM devices WHERE account_id = $1 AND id = 2 FOR UPDATE', [bobId]);
      const pending = c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      try {
        await waitForBlocked(1);
        await lock.client.query('UPDATE devices SET signed_prekey = NULL WHERE account_id = $1 AND id = 2', [bobId]);
      } finally {
        await lock.release();
      }
      expect((await pending).status).toBe(409);
      expect(await count()).toBe(0);
    });

    it('a device-list update committed between the send\'s first read and its device lock is 409 and stores nothing', async () => {
      const { c, ta, bobId, notifier } = await pair();
      // The send reads the account (version 2), then waits for device 1; the update commits meanwhile.
      const lock = await hold('SELECT 1 FROM devices WHERE account_id = $1 AND id = 1 FOR UPDATE', [bobId]);
      const pending = c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      try {
        await waitForBlocked(1);
        await lock.client.query(`UPDATE accounts SET device_list_version = 3, device_list_ids = '{1,2}' WHERE id = $1`, [bobId]);
      } finally {
        await lock.release();
      }
      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    });

    it('a send arriving after a device-list update to [1] with the old version is 409; the new version delivers to device 1 only', async () => {
      const { c, ta, tb1, bobId } = await pair();
      expect((await c.put('/v1/device-list', signedListWire(bob, 3, [1]), tb1)).status).toBe(200);
      const stale = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ error: 'stale_device_list' });
      expect(await count()).toBe(0);
      expect((await c.post('/v1/messages/bob_61', msgs(3, [[1, env()]]), ta)).status).toBe(204);
      expect((await stored()).map((r) => [r.accountId, r.deviceId])).toEqual([[bobId, 1]]);
    });

    it('sends take no lock on the recipient account: a held account lock and a waiting writer do not hold them up', async () => {
      const { c, ta, tb1, bobId } = await pair();
      const lock = await hold('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [bobId]);
      // Bob's own device-list update queues behind the held account lock.
      const update = c.put('/v1/device-list', signedListWire(bob, 3, [1]), tb1);
      try {
        await waitForBlocked(1);
        expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
        expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      } finally {
        await lock.release();
      }
      expect((await update).status).toBe(200);
      expect(await count()).toBe(4);
      // The update won the list afterwards: the old version is now stale.
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(409);
    });
  });

  describe('queue bound', () => {
    const small = () => config({ queueMaxPerDevice: 3 });

    it('fills a queue to the bound and then answers 429 queue_full without Retry-After', async () => {
      const { c, ta, notifier } = await pair(small());
      for (let i = 0; i < 3; i++) expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'queue_full' });
      expect(res.headers['retry-after']).toBeUndefined();
      expect(await count()).toBe(6);
      expect(notifier.calls).toHaveLength(6);
    });

    it('stores nothing for either device when only one queue is full', async () => {
      const { app, c, ta, bobId } = await pair(small());
      for (let i = 0; i < 3; i++) await insertEnvelope(db.pool, bobId, 1, env(), app.ctx.now() + 1_000_000);
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'queue_full' });
      expect(await count()).toBe(3);
      expect((await stored()).every((r) => r.deviceId === 1)).toBe(true);
    });

    it('accepts the send that reaches the bound exactly', async () => {
      const { app, c, ta, bobId } = await pair(small());
      for (let i = 0; i < 2; i++) await insertEnvelope(db.pool, bobId, 1, env(), app.ctx.now() + 1_000_000);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(429);
    });

    it('five parallel sends to a bound of three: exactly three succeed', async () => {
      const { c, ta } = await pair(small());
      const results = await Promise.all(
        Array.from({ length: 5 }, () => c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([204, 204, 204, 429, 429]);
      expect(await count()).toBe(6);
      const depth = await db.pool.query('SELECT device_id, count(*)::int AS n FROM envelopes GROUP BY device_id ORDER BY device_id');
      expect(depth.rows).toEqual([{ device_id: 1, n: 3 }, { device_id: 2, n: 3 }]);
    });
  });

  describe('limits', () => {
    it('counts an ephemeral send against the same account limit', async () => {
      const { c, ta } = await pair();
      for (let i = 0; i < 120; i++) expect((await c.post('/v1/messages/nobody_61', { ...msgs(0, []), ephemeral: true }, ta)).status).toBe(404);
      const res = await c.post('/v1/messages/bob_61', { ...msgs(2, [[1, env()], [2, env()]]), ephemeral: true }, ta);
      expect(res.status).toBe(429);
      expect(await count()).toBe(0);
    });

    it('limits one account to 120 sends a minute, with Retry-After, whatever the outcome', async () => {
      const { c, clock, ta } = await pair();
      for (let i = 0; i < 120; i++) expect((await c.post('/v1/messages/nobody_61', msgs(0, []), ta)).status).toBe(404);
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'rate_limited' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(await count()).toBe(0);
      clock.advance(MINUTE_MS + 1);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
    });

    it('limits one account to 50 distinct recipients an hour; a recipient already seen is not new', async () => {
      const { c, clock, ta } = await pair(config({ limits: { ...testConfig().limits, sendTargetsPerAccountPerDay: 1000 } }));
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      for (let i = 0; i < 49; i++) expect((await c.post(`/v1/messages/name_${i}`, msgs(0, []), ta)).status).toBe(404);
      // Known recipients, in any case, are free.
      expect((await c.post('/v1/messages/BOB_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      expect((await c.post('/v1/messages/name_0', msgs(0, []), ta)).status).toBe(404);
      const res = await c.post('/v1/messages/name_49', msgs(0, []), ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'rate_limited' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      clock.advance(HOUR_MS + 1);
      expect((await c.post('/v1/messages/name_49', msgs(0, []), ta)).status).toBe(404);
    });

    it('limits one account to 20 distinct recipients in 24 hours; a recipient already counted is not new', async () => {
      const { c, clock, ta } = await pair();
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      for (let i = 0; i < 19; i++) expect((await c.post(`/v1/messages/name_${i}`, msgs(0, []), ta)).status).toBe(404);
      const res = await c.post('/v1/messages/name_19', msgs(0, []), ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'rate_limited' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // The first recipient is already counted: a further send to it passes, in any case.
      expect((await c.post('/v1/messages/BOB_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(204);
      // Past the hourly window the daily one still holds.
      clock.advance(2 * HOUR_MS);
      expect((await c.post('/v1/messages/name_19', msgs(0, []), ta)).status).toBe(429);
      clock.advance(DAY_MS);
      expect((await c.post('/v1/messages/name_19', msgs(0, []), ta)).status).toBe(404);
    });

    it('stores nothing when the daily recipient limit refuses a real recipient', async () => {
      const { c, ta, notifier } = await pair(config({ limits: { ...testConfig().limits, sendTargetsPerAccountPerDay: 1 } }));
      expect((await c.post('/v1/messages/other_61', msgs(0, []), ta)).status).toBe(404);
      expect((await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta)).status).toBe(429);
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    });

    it('stores nothing when the distinct-recipient limit refuses a real recipient', async () => {
      const { c, ta, notifier } = await pair(config({ limits: { ...testConfig().limits, sendRecipientsPerAccountPerHour: 1 } }));
      expect((await c.post('/v1/messages/other_61', msgs(0, []), ta)).status).toBe(404);
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(res.status).toBe(429);
      expect(await count()).toBe(0);
      expect(notifier.calls).toEqual([]);
    });

    it('counts a 2 000-character name as one fixed-size recipient however often it is used', async () => {
      const { c, ta } = await pair(config({ limits: { ...testConfig().limits, sendRecipientsPerAccountPerHour: 2 } }));
      const long = 'j'.repeat(2000);
      for (const name of [long, long, long.toUpperCase()]) expect((await c.post(`/v1/messages/${name}`, msgs(0, []), ta)).status).toBe(404);
      expect((await c.post('/v1/messages/b0b!', msgs(0, []), ta)).status).toBe(404);
      expect((await c.post('/v1/messages/c0c!', msgs(0, []), ta)).status).toBe(429);
    });
  });

  describe('a failing notifier', () => {
    it('does not turn a stored send into an error and is logged without identifiers', async () => {
      const thrower: DeliveryNotifier = {
        register: () => () => {},
        notify: () => {
          throw Object.assign(new Error('leaks bob_61'), { code: 'E_NOTIFY' });
        },
        close: () => {},
        closeAccount: () => {},
      };
      const { c, ta, bobId } = await pair(undefined, { notifier: thrower });
      const res = await c.post('/v1/messages/bob_61', msgs(2, [[1, env()], [2, env()]]), ta);
      expect(res.status).toBe(204);
      expect((await stored()).map((r) => [r.accountId, r.deviceId])).toEqual([[bobId, 1], [bobId, 2]]);
      const text = logs.join('');
      expect(text.match(/delivery notification failed/g)).toHaveLength(2);
      expect(text).toContain('E_NOTIFY');
      for (const secret of ['leaks', 'bob', bobId]) expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    });
  });

  describe('logs', () => {
    it('carry no usernames, device ids or envelope bytes', async () => {
      const { c, ta } = await pair();
      const e1 = b(env());
      const e2 = b(env());
      const body = { deviceListVersion: 2, messages: [{ deviceId: 1, envelope: e1 }, { deviceId: 2, envelope: e2 }] };
      expect((await c.post('/v1/messages/Bob_61', body, ta)).status).toBe(204);
      expect((await c.post('/v1/messages/nobody_61', msgs(0, []), ta)).status).toBe(404);
      expect((await c.post('/v1/messages/bob_61', { ...body, deviceListVersion: 9 }, ta)).status).toBe(409);
      const text = logs.join('');
      expect(text).toContain('/v1/messages/:username');
      for (const secret of ['bob', 'alice', 'nobody', e1, e2, '"deviceId"', 'envelope']) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
      }
    });
  });
});
