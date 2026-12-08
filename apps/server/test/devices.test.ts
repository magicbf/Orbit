import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import {
  login,
  makeFixture,
  oneTimePreKeysWire,
  signedListWire,
  signUp,
  type Fixture,
} from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });
const STEP_MS = 30_000;

describe('devices and the signed device list', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_12' };
    bob = { ...(await makeFixture()), username: 'Bob_12' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function make() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: quiet(),
    });
    apps.push(app);
    return { app, clock };
  }

  /** Alice signed up (device 1), then logged in a second time (device 2) one step later. */
  async function aliceWithTwoDevices() {
    const { app, clock } = await make();
    const s1 = await signUp(app, clock, alice);
    const signedUpAt = clock.now();
    clock.advance(STEP_MS);
    const second = await login(app, alice, s1.totpSecret, clock);
    expect(second.status).toBe(200);
    return {
      app,
      clock,
      signedUpAt,
      loggedInAt: clock.now(),
      t1: s1.token,
      t2: second.body.token as string,
      totpSecret: s1.totpSecret,
    };
  }

  const listRow = async (username: string) =>
    (
      await db.pool.query(
        'SELECT device_list_version, device_list_ids, device_list_signature FROM accounts WHERE username = $1',
        [username.toLowerCase()],
      )
    ).rows[0];

  it('rejects every route without a valid token', async () => {
    const { app } = await make();
    const c = http(app);
    const list = signedListWire(alice, 2, [1]);
    for (const res of [
      await c.get('/v1/devices'),
      await c.del('/v1/devices/1'),
      await c.put('/v1/device-list', list),
      await c.get('/v1/devices', undefined, 'A'.repeat(43)),
      await c.put('/v1/device-list', list, 'A'.repeat(43)),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_credentials' });
    }
  });

  describe('GET /v1/devices', () => {
    it('lists both devices with their creation times and the sign-up list at version 1', async () => {
      const { app, signedUpAt, loggedInAt, t1, t2 } = await aliceWithTwoDevices();
      for (const token of [t1, t2]) {
        const res = await http(app).get('/v1/devices', undefined, token);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          devices: [
            { id: 1, createdAt: signedUpAt },
            { id: 2, createdAt: loggedInAt },
          ],
          deviceList: signedListWire(alice, 1, [1]),
          deviceListVersion: 1,
        });
      }
    });

    it('answers deviceList null with version 0 when no list was ever stored', async () => {
      const { app, clock } = await make();
      const { token } = await signUp(app, clock, alice);
      await db.pool.query(
        `UPDATE accounts SET device_list_version = 0, device_list_ids = '{}', device_list_signature = NULL`,
      );
      const res = await http(app).get('/v1/devices', undefined, token);
      expect(res.status).toBe(200);
      expect(res.body.deviceList).toBeNull();
      expect(res.body.deviceListVersion).toBe(0);
      expect(res.body.devices).toEqual([{ id: 1, createdAt: clock.now() }]);
    });
  });

  describe('PUT /v1/device-list', () => {
    it('stores version 2 and serves it back', async () => {
      const { app, t1, t2 } = await aliceWithTwoDevices();
      const list = signedListWire(alice, 2, [1, 2]);
      const res = await http(app).put('/v1/device-list', list, t1);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ version: 2 });
      const got = await http(app).get('/v1/devices', undefined, t2);
      expect(got.body.deviceList).toEqual(list);
      expect(got.body.deviceListVersion).toBe(2);
    });

    it('accepts ids in any order and stores them ascending', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const sorted = signedListWire(alice, 2, [1, 2]);
      const res = await http(app).put('/v1/device-list', { ...sorted, deviceIds: [2, 1] }, t1);
      expect(res.status).toBe(200);
      expect((await listRow('alice_12')).device_list_ids).toEqual([1, 2]);
    });

    it('rejects a replayed version, a skipped version and an old version with 409', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const c = http(app);
      expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), t1)).status).toBe(200);
      for (const version of [2, 4, 1, 0]) {
        const res = await c.put('/v1/device-list', signedListWire(alice, version, [1, 2]), t1);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ error: 'stale_device_list' });
      }
      expect((await listRow('alice_12')).device_list_version).toBe(2);
    });

    it('rejects a list signed by another identity or for another username with 422 bad_signature', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const before = await listRow('alice_12');
      const c = http(app);
      // Bob's key, Alice's name.
      const byBob = await c.put('/v1/device-list', signedListWire({ ...bob, username: alice.username }, 2, [1, 2]), t1);
      // Alice's key, someone else's name.
      const forOther = await c.put('/v1/device-list', signedListWire({ ...alice, username: 'carol_99' }, 2, [1, 2]), t1);
      // Bob's own list, with Bob's name and key.
      const bobsOwn = await c.put('/v1/device-list', signedListWire(bob, 2, [1]), t1);
      for (const res of [byBob, forOther, bobsOwn]) {
        expect(res.status).toBe(422);
        expect(res.body).toEqual({ error: 'bad_signature' });
      }
      expect(await listRow('alice_12')).toEqual(before);
    });

    it('lets the server add no device: an unsigned or altered list is rejected and nothing is stored', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const before = await listRow('alice_12');
      const c = http(app);
      const forged = { ...signedListWire(alice, 2, [1, 2]), signature: toBase64Url(new Uint8Array(64).fill(9)) };
      // A valid signature over [1], replayed with device 2 added.
      const altered = { ...signedListWire(alice, 2, [1]), deviceIds: [1, 2] };
      // A valid signature for version 2, replayed as version 3.
      const bumped = { ...signedListWire(alice, 2, [1, 2]), version: 3 };
      for (const body of [forged, altered, bumped]) {
        const res = await c.put('/v1/device-list', body, t1);
        expect(res.status).toBe(422);
        expect(res.body).toEqual({ error: 'bad_signature' });
      }
      expect(await listRow('alice_12')).toEqual(before);
    });

    it('rejects a validly signed list naming a device that is not a row with 422 unknown_device', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const before = await listRow('alice_12');
      const c = http(app);
      for (const ids of [[1, 9], [1, 2, 3], [1, 2147483648], [1, 4294967295]]) {
        const res = await c.put('/v1/device-list', signedListWire(alice, 2, ids), t1);
        expect(res.status).toBe(422);
        expect(res.body).toEqual({ error: 'unknown_device' });
      }
      expect(await listRow('alice_12')).toEqual(before);
      // The version was not burnt by the failures.
      expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), t1)).status).toBe(200);
    });

    it('answers 400 for structurally bad lists, never 500', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const c = http(app);
      const good = signedListWire(alice, 2, [1, 2]);
      const bodies: unknown[] = [
        {},
        { ...good, deviceIds: [] },
        { ...good, deviceIds: [1, 1] },
        { ...good, deviceIds: [1, -1] },
        { ...good, deviceIds: [1, 4294967296] },
        { ...good, deviceIds: Array.from({ length: 65 }, (_v, i) => i) },
        { ...good, version: -1 },
        { ...good, version: 1.5 },
        { ...good, version: 1e300 },
        { ...good, version: '2' },
        { ...good, signature: good.signature.slice(1) },
        { ...good, signature: `${good.signature.slice(0, -1)}=` },
        { ...good, extra: 1 },
        { ...good, username: 7 },
      ];
      for (const body of bodies) {
        const res = await c.put('/v1/device-list', body, t1);
        expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect((await listRow('alice_12')).device_list_version).toBe(1);
    });

    it('lets exactly one of two parallel version 2 writers win', async () => {
      const { app, t1, t2 } = await aliceWithTwoDevices();
      const c = http(app);
      const list = signedListWire(alice, 2, [1, 2]);
      const results = await Promise.all([c.put('/v1/device-list', list, t1), c.put('/v1/device-list', list, t2)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)?.body).toEqual({ error: 'stale_device_list' });
      expect((await listRow('alice_12')).device_list_version).toBe(2);
    });

    it('never stores a list naming a device whose deletion committed first', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const c = http(app);
      expect((await c.del('/v1/devices/2', undefined, t1)).status).toBe(204);
      const res = await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), t1);
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unknown_device' });
    });
  });

  describe('DELETE /v1/devices/:id', () => {
    it('removes the device, its prekeys and its token, and leaves the signed list alone', async () => {
      const { app, t1, t2 } = await aliceWithTwoDevices();
      const c = http(app);
      expect((await c.put('/v1/keys', { oneTimePreKeys: oneTimePreKeysWire(1, 5) }, t2)).status).toBe(200);
      expect((await c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), t1)).status).toBe(200);
      const countFor = async (device: number) =>
        (
          await db.pool.query(
            `SELECT count(*)::int AS n FROM one_time_prekeys p JOIN accounts a ON a.id = p.account_id
              WHERE a.username = 'alice_12' AND p.device_id = $1`,
            [device],
          )
        ).rows[0].n;
      expect(await countFor(2)).toBe(5);
      const before = await listRow('alice_12');

      const res = await c.del('/v1/devices/2', undefined, t1);
      expect(res.status).toBe(204);
      expect(res.body).toBeUndefined();
      expect((await c.del('/v1/devices/2', undefined, t1)).status).toBe(204);

      expect((await c.get('/v1/devices', undefined, t2)).status).toBe(401);
      expect((await c.put('/v1/keys', {}, t2)).status).toBe(401);
      expect(await countFor(2)).toBe(0);
      expect(await countFor(1)).toBe(20);
      expect(await listRow('alice_12')).toEqual(before);
      const devices = await c.get('/v1/devices', undefined, t1);
      expect(devices.body.devices.map((d: { id: number }) => d.id)).toEqual([1]);
      expect(devices.body.deviceList.deviceIds).toEqual([1, 2]);
    });

    it('lets a device delete itself, and answers 204 for an id that never existed', async () => {
      const { app, t1, t2 } = await aliceWithTwoDevices();
      const c = http(app);
      expect((await c.del('/v1/devices/2', undefined, t2)).status).toBe(204);
      expect((await c.get('/v1/devices', undefined, t2)).status).toBe(401);
      for (const id of ['77', '2147483647', '2147483648', '4294967295']) {
        expect((await c.del(`/v1/devices/${id}`, undefined, t1)).status, id).toBe(204);
      }
      expect((await c.get('/v1/devices', undefined, t1)).status).toBe(200);
    });

    it('answers 400 for an id that is not a decimal integer in 0..2^32-1', async () => {
      const { app, t1 } = await aliceWithTwoDevices();
      const c = http(app);
      for (const id of ['abc', '-1', '+1', '%201', '1%20', '1.5', '1e3', '0x1', '01', '4294967296', '99999999999999999999', '%EF%BC%91', '%00', '1abc', '%E0%A4%A']) {
        const res = await c.del(`/v1/devices/${id}`, undefined, t1);
        expect(res.status, id).toBe(400);
        expect(res.body).toEqual({ error: 'invalid_request' });
      }
      expect((await c.get('/v1/devices', undefined, t1)).body.devices).toHaveLength(2);
    });
  });

  describe('device ids repeat across accounts', () => {
    async function aliceAndBob() {
      const { app, clock } = await make();
      const a = await signUp(app, clock, alice);
      const b = await signUp(app, clock, bob);
      expect(a.deviceId).toBe(1);
      expect(b.deviceId).toBe(1);
      return { app, clock, ta: a.token, tb: b.token };
    }

    it("Bob deleting device 1 removes only Bob's row", async () => {
      const { app, ta, tb } = await aliceAndBob();
      const c = http(app);
      expect((await c.del('/v1/devices/1', undefined, tb)).status).toBe(204);
      expect((await c.get('/v1/devices', undefined, tb)).status).toBe(401);
      const res = await c.get('/v1/devices', undefined, ta);
      expect(res.status).toBe(200);
      expect(res.body.devices.map((d: { id: number }) => d.id)).toEqual([1]);
      expect(
        (await db.pool.query(`SELECT count(*)::int AS n FROM one_time_prekeys p JOIN accounts a ON a.id = p.account_id WHERE a.username = 'alice_12'`)).rows[0].n,
      ).toBe(20);
    });

    it("Bob's own list for [1] succeeds without touching Alice's list", async () => {
      const { app, ta, tb } = await aliceAndBob();
      const c = http(app);
      const aliceBefore = await listRow('alice_12');
      const res = await c.put('/v1/device-list', signedListWire(bob, 2, [1]), tb);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ version: 2 });
      expect(await listRow('alice_12')).toEqual(aliceBefore);
      expect((await c.get('/v1/devices', undefined, ta)).body.deviceListVersion).toBe(1);
      expect((await c.get('/v1/devices', undefined, tb)).body.deviceListVersion).toBe(2);
    });

    it('Bob cannot list a device id that exists only for Alice', async () => {
      const { app, clock } = await make();
      const a = await signUp(app, clock, alice);
      const b = await signUp(app, clock, bob);
      clock.advance(STEP_MS);
      const second = await login(app, alice, a.totpSecret, clock);
      expect(second.body.deviceId).toBe(2);
      const res = await http(app).put('/v1/device-list', signedListWire(bob, 2, [1, 2]), b.token);
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: 'unknown_device' });
      expect((await listRow('bob_12')).device_list_version).toBe(1);
    });
  });
});
