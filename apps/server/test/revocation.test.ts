import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { randomBytes, toBase64Url } from '@orbit/crypto';
import { LIMITS, WS_CLOSE } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import { createInlineHasher } from '../src/hasher';
import { insertEnvelope, queueDepth } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { recoverAccount } from './helpers/flows';
import {
  backupWire,
  login,
  makeFixture,
  oneTimePreKeysWire,
  signedListWire,
  signedPreKeyWire,
  signUp,
  totpCode,
  type Fixture,
} from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket, type TestSocket } from './helpers/ws';

const STEP_MS = 30_000;
const b = toBase64Url;
const REVOKED = { code: WS_CLOSE.revoked, reason: 'revoked' };

describe('closing delivery sockets on revocation', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const base = await makeFixture();
    alice = { ...base, username: 'Alice_81' };
    bob = { ...base, username: 'Bob_81' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await closeAllSockets();
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  const config = (): Config => {
    const base = testConfig();
    return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000 } };
  };

  /**
   * Alice (device 1) and Bob (devices 1 and 2, both with a signed prekey, signed list version 2
   * `[1, 2]`), on a real server with the real in-process notifier.
   */
  async function setup() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: config(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_chunk, _e, cb) => cb() }),
    });
    apps.push(app);
    const c = http(app);
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    clock.advance(STEP_MS);
    const second = await login(app, bob, bo.totpSecret, clock);
    expect(second.status).toBe(200);
    const tb2: string = second.body.token;
    expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 2) }, tb2)).status).toBe(200);
    expect((await c.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), bo.token)).status).toBe(200);
    clock.advance(STEP_MS);
    const idOf = async (name: string): Promise<string> =>
      (await db.pool.query('SELECT id FROM accounts WHERE username = $1', [name])).rows[0].id;
    return {
      app,
      clock,
      c,
      ta: a.token,
      tb1: bo.token,
      tb2,
      bobSecret: bo.totpSecret,
      bobId: await idOf('bob_81'),
      aliceId: await idOf('alice_81'),
    };
  }
  type Env = Awaited<ReturnType<typeof setup>>;

  /** Opens an authenticated socket and waits until the server says it is ready. */
  async function connect(e: Env, token: string): Promise<TestSocket> {
    const s = await openSocket(e.app, { token });
    await s.waitFor((x) => x.frames.some((f) => f.type === 'ready'));
    return s;
  }

  /** Proves a socket is still registered and open: a new envelope reaches it. */
  async function expectDelivers(e: Env, s: TestSocket, accountId: string, deviceId: number): Promise<void> {
    // The backlog (queued before the connection) is delivered first; measure after it.
    await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
    const before = s.envelopes().length;
    const id = await insertEnvelope(db.pool, accountId, deviceId, randomBytes(100), e.clock.now() + LIMITS.envelopeTtlMs);
    e.app.ctx.notifier.notify(accountId, deviceId);
    await s.waitFor((x) => x.envelopes().length === before + 1);
    expect(s.envelopes().at(-1)?.id).toBe(id);
    expect(s.closed).toBeNull();
  }

  const queueFor = (e: Env, accountId: string, deviceId: number, n = 2) =>
    Promise.all(
      Array.from({ length: n }, () =>
        insertEnvelope(db.pool, accountId, deviceId, randomBytes(100), e.clock.now() + LIMITS.envelopeTtlMs),
      ),
    );

  const envelopeRows = async (accountId: string): Promise<number> =>
    (await db.pool.query('SELECT count(*)::int AS n FROM envelopes WHERE account_id = $1', [accountId])).rows[0].n;

  describe('DELETE /v1/devices/:id', () => {
    it('closes the removed device\'s socket with 4001 and leaves the others open', async () => {
      const e = await setup();
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      const sa = await connect(e, e.ta);

      expect((await e.c.del('/v1/devices/2', undefined, e.tb1)).status).toBe(204);
      expect(await s2.waitForClose()).toEqual(REVOKED);

      // Bob's device 1 and Alice's device 1 (same id as a removed one elsewhere) are untouched.
      await expectDelivers(e, s1, e.bobId, 1);
      await expectDelivers(e, sa, e.aliceId, 1);
    });

    it('closes nothing for a device that is already gone, an unknown id, or a failed request', async () => {
      const e = await setup();
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      const close = vi.spyOn(e.app.ctx.notifier, 'close');

      expect((await e.c.del('/v1/devices/2', undefined, e.tb1)).status).toBe(204);
      await s2.waitForClose();
      expect(close).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledWith(e.bobId, 2, 'revoked');

      // Already gone, never existed, above the column range, malformed, unauthenticated.
      expect((await e.c.del('/v1/devices/2', undefined, e.tb1)).status).toBe(204);
      expect((await e.c.del('/v1/devices/77', undefined, e.tb1)).status).toBe(204);
      expect((await e.c.del('/v1/devices/4294967295', undefined, e.tb1)).status).toBe(204);
      expect((await e.c.del('/v1/devices/01', undefined, e.tb1)).status).toBe(400);
      expect((await e.c.del('/v1/devices/1', undefined, undefined)).status).toBe(401);
      // The removed device's own (revoked) token cannot remove anything either.
      expect((await e.c.del('/v1/devices/1', undefined, e.tb2)).status).toBe(401);
      expect(close).toHaveBeenCalledTimes(1);
      await expectDelivers(e, s1, e.bobId, 1);
    });

    it('closes a device\'s own socket when it removes itself, and only that one', async () => {
      const e = await setup();
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      expect((await e.c.del('/v1/devices/1', undefined, e.tb1)).status).toBe(204);
      expect(await s1.waitForClose()).toEqual(REVOKED);
      await expectDelivers(e, s2, e.bobId, 2);
    });

    it('drops the removed device\'s queued envelopes, and a send no longer includes it', async () => {
      const e = await setup();
      await queueFor(e, e.bobId, 1, 1);
      await queueFor(e, e.bobId, 2, 3);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(3);

      expect((await e.c.del('/v1/devices/2', undefined, e.tb1)).status).toBe(204);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(0);
      expect(await queueDepth(db.pool, e.bobId, 1)).toBe(1);

      const env = (n: number) => ({ deviceId: n, envelope: b(randomBytes(100)) });
      // The signed list still names device 2, but it is no longer deliverable: a send that still
      // includes it is stale and stores nothing.
      const stale = await e.c.post(
        '/v1/messages/bob_81',
        { deviceListVersion: 2, messages: [env(1), env(2)] },
        e.ta,
      );
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ error: 'stale_device_list' });
      expect(await queueDepth(db.pool, e.bobId, 1)).toBe(1);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(0);

      // A send with the set that is deliverable now works, and reaches only device 1.
      const ok = await e.c.post('/v1/messages/bob_81', { deviceListVersion: 2, messages: [env(1)] }, e.ta);
      expect(ok.status).toBe(204);
      expect(await queueDepth(db.pool, e.bobId, 1)).toBe(2);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(0);
    });
  });

  describe('POST /v1/recovery/finish', () => {
    const recoveryCreds = () => ({ salt: bob.salt, authKey: bob.authKey });

    it('closes every socket of the account with 4001 and leaves other accounts open', async () => {
      const e = await setup();
      // Queued before connecting, so each backlog is delivered (and counted) before the checks.
      await queueFor(e, e.bobId, 1);
      await queueFor(e, e.bobId, 2);
      await queueFor(e, e.aliceId, 1, 1);
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      const sa = await connect(e, e.ta);

      const recovered = await recoverAccount(e.app, e.clock, bob, recoveryCreds());
      expect(await s1.waitForClose()).toEqual(REVOKED);
      expect(await s2.waitForClose()).toEqual(REVOKED);

      // The new device can connect: the revocation targeted only the old sockets.
      const fresh = await connect(e, recovered.token);
      await expectDelivers(e, fresh, e.bobId, recovered.deviceId);
      await expectDelivers(e, sa, e.aliceId, 1);

      // The old devices' queues went with their rows; Alice's queue is untouched.
      expect(await queueDepth(db.pool, e.bobId, 1)).toBe(0);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(0);
      expect(await queueDepth(db.pool, e.aliceId, 1)).toBe(2);
    });

    it('closes nothing when the finish fails on a wrong code', async () => {
      const e = await setup();
      await queueFor(e, e.bobId, 2);
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      const closeAccount = vi.spyOn(e.app.ctx.notifier, 'closeAccount');

      const started = await e.c.post('/v1/recovery/start', {
        username: bob.username,
        recoveryAuthKey: b(bob.recoveryAuthKey),
      });
      expect(started.status).toBe(200);
      const nextDeviceId: number = (
        await db.pool.query('SELECT next_device_id FROM accounts WHERE id = $1', [e.bobId])
      ).rows[0].next_device_id;
      const valid = [-1, 0, 1].map((d) => totpCode(started.body.totp.secret, e.clock.now() + d * STEP_MS));
      const wrong = Array.from({ length: 1000 }, (_, n) => String(n).padStart(6, '0')).find((n) => !valid.includes(n));
      const finish = await e.c.post('/v1/recovery/finish', {
        username: bob.username,
        recoveryAuthKey: b(bob.recoveryAuthKey),
        newSalt: b(bob.salt),
        newAuthKey: b(bob.authKey),
        code: wrong,
        signedPreKey: signedPreKeyWire(bob, 7),
        oneTimePreKeys: oneTimePreKeysWire(1, 5),
        signedDeviceList: signedListWire(bob, started.body.deviceListVersion + 1, [nextDeviceId]),
        backup: backupWire(bob),
        backupBaseVersion: started.body.backupVersion,
      });
      expect(finish.status).toBe(401);
      expect(finish.body).toEqual({ error: 'invalid_credentials' });

      expect(closeAccount).not.toHaveBeenCalled();
      await expectDelivers(e, s1, e.bobId, 1);
      await expectDelivers(e, s2, e.bobId, 2);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(3);
    });
  });

  describe('DELETE /v1/account', () => {
    const body = (e: Env, over: Record<string, unknown> = {}) => ({
      authKey: b(bob.authKey),
      code: totpCode(e.bobSecret, e.clock.now()),
      ...over,
    });

    it('closes all of the account\'s sockets with 4001 and leaves another account\'s open', async () => {
      const e = await setup();
      await queueFor(e, e.bobId, 1);
      await queueFor(e, e.bobId, 2);
      await queueFor(e, e.aliceId, 1, 1);
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      // Alice's device 1 has the same device id as Bob's device 1.
      const sa = await connect(e, e.ta);

      expect((await e.c.del('/v1/account', body(e), e.tb1)).status).toBe(204);
      expect(await s1.waitForClose()).toEqual(REVOKED);
      expect(await s2.waitForClose()).toEqual(REVOKED);

      await expectDelivers(e, sa, e.aliceId, 1);
      expect(await envelopeRows(e.bobId)).toBe(0);
      expect(await queueDepth(db.pool, e.bobId, 1)).toBe(0);
      expect(await queueDepth(db.pool, e.bobId, 2)).toBe(0);
      expect(await queueDepth(db.pool, e.aliceId, 1)).toBe(2);
    });

    it('closes nothing when the deletion fails (wrong key, wrong code, no token)', async () => {
      const e = await setup();
      const s1 = await connect(e, e.tb1);
      const s2 = await connect(e, e.tb2);
      const closeAccount = vi.spyOn(e.app.ctx.notifier, 'closeAccount');

      const wrongKey = await e.c.del('/v1/account', body(e, { authKey: b(randomBytes(32)) }), e.tb1);
      expect(wrongKey.status).toBe(401);
      const valid = [-1, 0, 1].map((d) => totpCode(e.bobSecret, e.clock.now() + d * STEP_MS));
      const code = Array.from({ length: 1000 }, (_, n) => String(n).padStart(6, '0')).find((n) => !valid.includes(n));
      expect((await e.c.del('/v1/account', body(e, { code }), e.tb1)).status).toBe(401);
      expect((await e.c.del('/v1/account', body(e), undefined)).status).toBe(401);

      expect(closeAccount).not.toHaveBeenCalled();
      await expectDelivers(e, s1, e.bobId, 1);
      await expectDelivers(e, s2, e.bobId, 2);
    });
  });
});
