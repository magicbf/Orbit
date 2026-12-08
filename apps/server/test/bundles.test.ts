import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { fromBase64Url, toBase64Url, verifyPreKeyBundle } from '@orbit/crypto';
import type { BundleResponse } from '@orbit/protocol';
import { buildApp } from '../src/app';
import type { Config } from '../src/config';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import {
  beginSignup,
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

const STEP_MS = 30_000;
const HOUR_MS = 3_600_000;
const b = toBase64Url;

/** Sign-ups from one address are limited; these tests make many accounts. */
const config = (over: Partial<Config['limits']> = {}): Config => {
  const base = testConfig();
  return { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...over } };
};

describe('GET /v1/bundles/:username', () => {
  let db: TestDatabase;
  let base: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    base = await makeFixture();
    alice = fx('Alice_31');
    bob = fx('Bob_31');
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

  const fx = (username: string): Fixture => ({ ...base, username });
  let alice: Fixture;
  let bob: Fixture;

  async function make(cfg: Config = config()) {
    const clock = new FakeClock();
    const app = await buildApp({
      config: cfg,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    return { app, clock, c: http(app) };
  }

  /** Alice and Bob signed up; Bob has device 1 (20 one-time prekeys) and, one step later, device 2 (none). */
  async function pair(cfg?: Config) {
    const ctx = await make(cfg);
    const { app, clock } = ctx;
    const a = await signUp(app, clock, alice);
    const bo = await signUp(app, clock, bob);
    clock.advance(STEP_MS);
    const second = await login(app, bob, bo.totpSecret, clock);
    expect(second.status).toBe(200);
    return { ...ctx, ta: a.token, tb1: bo.token, tb2: second.body.token as string, bobSecret: bo.totpSecret };
  }

  const listedDevices = async (c: ReturnType<typeof http>, token: string): Promise<number[]> =>
    ((await c.get('/v1/bundles/bob_31', undefined, token)).body as BundleResponse).devices.map((d) => d.deviceId);

  const bobCount = async (device: number): Promise<number> =>
    (
      await db.pool.query(
        `SELECT count(*)::int AS n FROM one_time_prekeys p JOIN accounts a ON a.id = p.account_id
          WHERE a.username = 'bob_31' AND p.device_id = $1`,
        [device],
      )
    ).rows[0].n;

  describe('a bundle', () => {
    it('carries the identity key, the stored signed list and the listed devices, and consumes one prekey', async () => {
      const { c, ta, tb1 } = await pair();
      expect((await c.get('/v1/keys/count', undefined, tb1)).body).toEqual({ oneTimePreKeys: 20 });

      const res = await c.get('/v1/bundles/bob_31', undefined, ta);
      expect(res.status).toBe(200);
      const bundle: BundleResponse = res.body;
      expect(bundle.identityKey).toBe(b(bob.identity.signing.publicKey));
      expect(bundle.deviceList).toEqual(signedListWire(bob, 1, [1]));
      expect(bundle.devices.map((d) => d.deviceId)).toEqual([1]);

      const dev = bundle.devices[0]!;
      const otp = dev.oneTimePreKey!;
      expect(otp).toBeDefined();
      expect(() =>
        verifyPreKeyBundle({
          identityKey: bob.identity.signing.publicKey,
          signedPreKeyId: dev.signedPreKey.id,
          signedPreKey: fromBase64Url(dev.signedPreKey.publicKey),
          signedPreKeySignature: fromBase64Url(dev.signedPreKey.signature),
          oneTimePreKeyId: otp.id,
          oneTimePreKey: fromBase64Url(otp.publicKey),
        }),
      ).not.toThrow();
      expect(otp.id).toBeGreaterThanOrEqual(1);
      expect(otp.id).toBeLessThanOrEqual(20);

      expect((await c.get('/v1/keys/count', undefined, tb1)).body).toEqual({ oneTimePreKeys: 19 });
      // The consumed key is gone for good: the next bundle carries a different one.
      const again: BundleResponse = (await c.get('/v1/bundles/bob_31', undefined, ta)).body;
      expect(again.devices[0]!.oneTimePreKey!.id).not.toBe(otp.id);
    });


    it('lists a device once it has a signed prekey and is on the signed list, and never touches an unlisted device', async () => {
      const { app, c, clock, ta, tb1, tb2, bobSecret } = await pair();
      // Device 2 has no signed prekey yet, so it is not listed even if the list named it.
      expect(await listedDevices(c, ta)).toEqual([1]);

      // A third device that uploads prekeys but is never put on the list.
      clock.advance(STEP_MS);
      const third = await login(app, bob, bobSecret, clock);
      expect(third.status).toBe(200);
      const t3 = third.body.token as string;
      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 3), oneTimePreKeys: oneTimePreKeysWire(100, 5) }, t3)).status).toBe(
        200,
      );

      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(bob, 2) }, tb2)).status).toBe(200);
      expect((await c.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), tb1)).status).toBe(200);

      const res = await c.get('/v1/bundles/bob_31', undefined, ta);
      expect(res.status).toBe(200);
      const bundle: BundleResponse = res.body;
      expect(bundle.deviceList).toEqual(signedListWire(bob, 2, [1, 2]));
      expect(bundle.devices.map((d) => d.deviceId)).toEqual([1, 2]);
      expect(bundle.devices[0]!.oneTimePreKey).toBeDefined();
      expect('oneTimePreKey' in bundle.devices[1]!).toBe(false);
      // One key went to the first fetch above, one to this one.
      expect(await bobCount(1)).toBe(18);
      expect(await bobCount(2)).toBe(0);
      expect(await bobCount(3)).toBe(5);
    });

    it('does not list the caller\'s own device when fetching its own account', async () => {
      const { app, c, clock } = await make();
      const a = await signUp(app, clock, alice);
      clock.advance(STEP_MS);
      const second = await login(app, alice, a.totpSecret, clock);
      const t2 = second.body.token as string;
      expect((await c.put('/v1/keys', { signedPreKey: signedPreKeyWire(alice, 2), oneTimePreKeys: oneTimePreKeysWire(50, 4) }, t2)).status).toBe(
        200,
      );
      expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), a.token)).status).toBe(200);

      const own: BundleResponse = (await c.get('/v1/bundles/alice_31', undefined, a.token)).body;
      expect(own.devices.map((d) => d.deviceId)).toEqual([2]);
      const fromTwo: BundleResponse = (await c.get('/v1/bundles/Alice_31', undefined, t2)).body;
      expect(fromTwo.devices.map((d) => d.deviceId)).toEqual([1]);
      // Only the other device's prekeys were consumed.
      expect((await c.get('/v1/keys/count', undefined, t2)).body).toEqual({ oneTimePreKeys: 3 });
      expect((await c.get('/v1/keys/count', undefined, a.token)).body).toEqual({ oneTimePreKeys: 19 });
    });
  });

  describe('names', () => {
    it('finds a name whatever its case', async () => {
      const { c, ta } = await pair();
      const res = await c.get('/v1/bundles/Bob_31', undefined, ta);
      expect(res.status).toBe(200);
      expect(res.body.deviceList.username).toBe('bob_31');
    });

    it('answers unknown, pending, retired and invalid names with the same 404', async () => {
      const { app, c, clock, ta } = await pair();
      await beginSignup(app, clock, fx('Carol_31'));
      const dave = fx('Dave_31');
      const d = await signUp(app, clock, dave);
      clock.advance(STEP_MS);
      const gone = await c.del('/v1/account', { authKey: b(dave.authKey), code: totpCode(d.totpSecret, clock.now()) }, d.token);
      expect(gone.status).toBe(204);
      const retired = await db.pool.query('SELECT count(*)::int AS n FROM retired_usernames');
      expect(retired.rows[0].n).toBe(1);

      const names = ['nobody_31', 'carol_31', 'dave_31', 'b0b!', 'x'.repeat(2000), '%20', 'B%C3%96B', 'bob_31%00'];
      const answers = [];
      for (const name of names) {
        const res = await c.get(`/v1/bundles/${name}`, undefined, ta);
        answers.push({ name: name.slice(0, 12), status: res.status, body: res.body, headers: Object.keys(res.headers).sort() });
      }
      const first = answers[0]!;
      expect(first).toMatchObject({ status: 404, body: { error: 'not_found' } });
      for (const a of answers) {
        expect({ ...a, name: '' }, a.name).toEqual({ ...first, name: '' });
      }
    });
  });

  describe('concurrency', () => {
    it('hands each one-time prekey to exactly one of ten parallel fetches', async () => {
      const { app, c, clock } = await pair();
      // Bob keeps exactly three one-time prekeys on device 1.
      await db.pool.query(
        `DELETE FROM one_time_prekeys WHERE id > 3 AND account_id = (SELECT id FROM accounts WHERE username = 'bob_31')`,
      );
      expect(await bobCount(1)).toBe(3);

      const tokens: string[] = [];
      for (let i = 0; i < 10; i++) tokens.push((await signUp(app, clock, fx(`Caller_${i}_31`))).token);
      const results = await Promise.all(tokens.map((t) => c.get('/v1/bundles/bob_31', undefined, t)));

      for (const r of results) expect(r.status).toBe(200);
      const devices = results.map((r) => (r.body as BundleResponse).devices);
      for (const ds of devices) expect(ds.map((d) => d.deviceId)).toEqual([1]);
      const keys = devices.flatMap((ds) => ds.flatMap((d) => (d.oneTimePreKey === undefined ? [] : [d.oneTimePreKey])));
      expect(keys).toHaveLength(3);
      expect(new Set(keys.map((k) => k.id))).toEqual(new Set([1, 2, 3]));
      expect(new Set(keys.map((k) => k.publicKey)).size).toBe(3);
      expect(devices.filter((ds) => ds[0]!.oneTimePreKey === undefined)).toHaveLength(7);
      expect(await bobCount(1)).toBe(0);
    });
  });

  describe('authentication', () => {
    it('is 401 without a token, with a malformed one, and after the token is revoked', async () => {
      const { c, ta, tb1, tb2 } = await pair();
      for (const token of [undefined, 'A'.repeat(43), 'nonsense']) {
        const res = await c.get('/v1/bundles/bob_31', undefined, token);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: 'invalid_credentials' });
      }
      expect((await c.get('/v1/bundles/alice_31', undefined, tb2)).status).toBe(200);
      expect((await c.del('/v1/devices/2', undefined, tb1)).status).toBe(204);
      expect((await c.get('/v1/bundles/alice_31', undefined, tb2)).status).toBe(401);
      expect((await c.get('/v1/bundles/bob_31', undefined, ta)).status).toBe(200);
      // Unauthenticated requests consumed nothing.
      expect(await bobCount(1)).toBe(19);
    });
  });

  describe('limits', () => {
    it('limits one account to 60 fetches an hour, with Retry-After, and consumes nothing when limited', async () => {
      const { c, clock, ta } = await pair();
      for (let i = 0; i < 60; i++) expect((await c.get('/v1/bundles/bob_31', undefined, ta)).status).toBe(200);
      const before = await bobCount(1);
      const res = await c.get('/v1/bundles/bob_31', undefined, ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'rate_limited' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(await bobCount(1)).toBe(before);
      clock.advance(HOUR_MS + 1);
      expect((await c.get('/v1/bundles/bob_31', undefined, ta)).status).toBe(200);
    });

    it('limits one account to 30 distinct usernames an hour; a name already seen is not a new target', async () => {
      const { c, clock, ta } = await pair();
      for (let i = 0; i < 30; i++) expect((await c.get(`/v1/bundles/name_${i}`, undefined, ta)).status).toBe(404);
      for (let i = 0; i < 5; i++) expect((await c.get('/v1/bundles/name_0', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/NAME_1', undefined, ta)).status).toBe(404);
      const res = await c.get('/v1/bundles/name_30', undefined, ta);
      expect(res.status).toBe(429);
      expect(res.body).toEqual({ error: 'rate_limited' });
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      // A real, new target is limited too, and an already seen one is not.
      expect((await c.get('/v1/bundles/bob_31', undefined, ta)).status).toBe(429);
      expect((await c.get('/v1/bundles/name_29', undefined, ta)).status).toBe(404);
      clock.advance(HOUR_MS + 1);
      expect((await c.get('/v1/bundles/name_30', undefined, ta)).status).toBe(404);
    });

    it('limits an IP prefix across accounts', async () => {
      const { c, ta, tb1 } = await pair(config({ bundlesPerIpPerHour: 5 }));
      const here = { ip: '198.51.100.7' };
      const near = { ip: '198.51.100.200' };
      for (let i = 0; i < 3; i++) expect((await c.get('/v1/bundles/bob_31', undefined, ta, here)).status).toBe(200);
      for (let i = 0; i < 2; i++) expect((await c.get('/v1/bundles/alice_31', undefined, tb1, near)).status).toBe(200);
      const res = await c.get('/v1/bundles/bob_31', undefined, ta, here);
      expect(res.status).toBe(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect((await c.get('/v1/bundles/bob_31', undefined, ta, { ip: '203.0.113.9' })).status).toBe(200);
    });

    it('counts an invalid username toward the account limit', async () => {
      const { c, ta } = await pair(config({ bundlesPerAccountPerHour: 3 }));
      for (let i = 0; i < 3; i++) expect((await c.get('/v1/bundles/b0b!', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/bob_31', undefined, ta)).status).toBe(429);
    });

    it('counts an invalid username toward the distinct-target limit, keyed by its ASCII-lowercased spelling', async () => {
      const { c, ta } = await pair(config({ bundleTargetsPerAccountPerHour: 2 }));
      expect((await c.get('/v1/bundles/B0B!', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/b0b!', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/x!', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/y!', undefined, ta)).status).toBe(429);
      // An already seen target (same ASCII-lowercased spelling) is not a new one.
      expect((await c.get('/v1/bundles/B0B!', undefined, ta)).status).toBe(404);
    });
  });

  describe('long names', () => {
    it('counts a 16 KiB name as one target however often and in whatever case it is fetched', async () => {
      const { c, ta } = await pair(config({ bundleTargetsPerAccountPerHour: 2 }));
      const long = 'j'.repeat(16_000);
      for (const name of [long, long, long.toUpperCase()]) {
        expect((await c.get(`/v1/bundles/${name}`, undefined, ta)).status).toBe(404);
      }
      // One target is used up, so a second new one fits and a third does not.
      expect((await c.get('/v1/bundles/x!', undefined, ta)).status).toBe(404);
      expect((await c.get('/v1/bundles/y!', undefined, ta)).status).toBe(429);
    });

    it('does not break the other routes with a path parameter', async () => {
      const { c, tb1 } = await pair();
      const res = await c.del(`/v1/devices/${'9'.repeat(16_000)}`, undefined, tb1);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    });
  });

  describe('logs', () => {
    it('carry no usernames, device ids or key bytes', async () => {
      const { c, ta } = await pair();
      const res = await c.get('/v1/bundles/Bob_31', undefined, ta);
      expect(res.status).toBe(200);
      await c.get('/v1/bundles/nobody_31', undefined, ta);
      const dev = (res.body as BundleResponse).devices[0]!;
      const text = logs.join('');
      expect(text).toContain('/v1/bundles/:username');
      for (const secret of [
        'bob',
        'alice',
        'nobody',
        (res.body as BundleResponse).identityKey,
        dev.signedPreKey.publicKey,
        dev.signedPreKey.signature,
        dev.oneTimePreKey!.publicKey,
      ]) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
      }
    });
  });
});
