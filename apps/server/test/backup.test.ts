import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { decryptBackup, encryptBackup, fromBase64Url, toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { backupWire, makeFixture, signUp, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const MIB = 1024 * 1024;

describe('key backup', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];
  let logs: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_13' };
    bob = { ...(await makeFixture()), username: 'Bob_13' };
  });
  beforeEach(async () => {
    logs = [];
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
      logStream: new Writable({
        write: (chunk, _e, cb) => {
          logs.push(String(chunk));
          cb();
        },
      }),
    });
    apps.push(app);
    return { app, clock };
  }

  /** A box of exactly `total` bytes that starts with `first`. */
  const boxOf = (total: number, first = 0x01): string => {
    const box = new Uint8Array(total).fill(0xab);
    box[0] = first;
    return toBase64Url(box);
  };

  const stored = async (username: string) =>
    (await db.pool.query('SELECT backup, backup_version FROM accounts WHERE username = $1', [username.toLowerCase()]))
      .rows[0];

  it('rejects every route without a valid token', async () => {
    const { app } = await make();
    const c = http(app);
    for (const res of [
      await c.get('/v1/backup'),
      await c.put('/v1/backup', { backup: boxOf(41), baseVersion: 1 }),
      await c.get('/v1/backup', undefined, 'A'.repeat(43)),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: 'invalid_credentials' });
    }
  });

  it('serves the sign-up backup at version 1', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const res = await http(app).get('/v1/backup', undefined, token);
    expect(res.status).toBe(200);
    expect(res.body.version).toBe(1);
    const row = await stored(alice.username);
    expect(row.backup_version).toBe(1);
    expect(res.body.backup).toBe(toBase64Url(new Uint8Array(row.backup)));
  });

  it('stores a new backup at baseVersion 1 as version 2, byte-identical and decryptable', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const payload = new TextEncoder().encode('the key material');
    const wire = toBase64Url(encryptBackup(alice.backupKey, payload));
    const put = await http(app).put('/v1/backup', { backup: wire, baseVersion: 1 }, token);
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ version: 2 });
    const got = await http(app).get('/v1/backup', undefined, token);
    expect(got.status).toBe(200);
    expect(got.body).toEqual({ backup: wire, version: 2 });
    expect(decryptBackup(alice.backupKey, fromBase64Url(got.body.backup))).toEqual(payload);
  });

  it('answers 409 version_conflict for a stale baseVersion and changes nothing', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const c = http(app);
    const first = backupWire(alice);
    expect((await c.put('/v1/backup', { backup: first, baseVersion: 1 }, token)).status).toBe(200);
    for (const baseVersion of [1, 0, 3, Number.MAX_SAFE_INTEGER]) {
      const stale = await c.put('/v1/backup', { backup: backupWire(alice), baseVersion }, token);
      expect(stale.status).toBe(409);
      expect(stale.body).toEqual({ error: 'version_conflict' });
    }
    expect(await c.get('/v1/backup', undefined, token)).toMatchObject({ body: { backup: first, version: 2 } });
  });

  it('lets exactly one of two parallel writes with the same baseVersion win', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const c = http(app);
    expect((await c.put('/v1/backup', { backup: backupWire(alice), baseVersion: 1 }, token)).status).toBe(200);
    const a = backupWire(alice);
    const b = backupWire(alice);
    const results = await Promise.all([
      c.put('/v1/backup', { backup: a, baseVersion: 2 }, token),
      c.put('/v1/backup', { backup: b, baseVersion: 2 }, token),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.findIndex((r) => r.status === 200) === 0 ? a : b;
    expect(await c.get('/v1/backup', undefined, token)).toMatchObject({ body: { backup: winner, version: 3 } });
  });

  it('rejects boxes that do not start 0x01, are 40 bytes long or exceed 4 MiB with 400', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const c = http(app);
    const before = await c.get('/v1/backup', undefined, token);
    for (const backup of [boxOf(64, 0x00), boxOf(64, 0x02), boxOf(40), boxOf(1), boxOf(4 * MIB + 1), '']) {
      const res = await c.put('/v1/backup', { backup, baseVersion: 1 }, token);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }
    expect((await c.get('/v1/backup', undefined, token)).body).toEqual(before.body);
  });

  it('rejects malformed fields with 400, never 500', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const c = http(app);
    const ok = boxOf(41);
    for (const body of [
      {},
      { backup: ok },
      { baseVersion: 1 },
      { backup: ok, baseVersion: -1 },
      { backup: ok, baseVersion: 1.5 },
      { backup: ok, baseVersion: '1' },
      { backup: ok, baseVersion: 1e30 },
      { backup: `${ok}=`, baseVersion: 1 },
      { backup: ok.replace(/.$/, '+'), baseVersion: 1 },
      // Non-canonical: the last character carries bits that decode to nothing.
      { backup: `${boxOf(41).slice(0, -1)}B`, baseVersion: 1 },
      { backup: ok, baseVersion: 1, extra: true },
    ]) {
      const res = await c.put('/v1/backup', body, token);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }
    expect((await stored(alice.username)).backup_version).toBe(1);
  });

  it('accepts a 4 MiB box and gives 413 with the standard body for a 7 MiB request', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const c = http(app);
    const big = boxOf(4 * MIB);
    const ok = await c.put('/v1/backup', { backup: big, baseVersion: 1 }, token);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ version: 2 });
    expect((await c.get('/v1/backup', undefined, token)).body.backup).toBe(big);

    const huge = await c.put('/v1/backup', { backup: 'A'.repeat(7 * MIB), baseVersion: 2 }, token);
    expect(huge.status).toBe(413);
    expect(huge.body).toEqual({ error: 'too_large' });
    expect((await stored(alice.username)).backup_version).toBe(2);
  });

  it('keeps the 64 KiB limit on routes that do not carry a backup', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const res = await http(app).put('/v1/device-list', { junk: 'A'.repeat(70_000) }, token);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'too_large' });
  });

  it('only ever reads and writes the caller account', async () => {
    const { app, clock } = await make();
    const a = await signUp(app, clock, alice);
    const b = await signUp(app, clock, bob);
    const c = http(app);
    const mine = backupWire(alice);
    expect((await c.put('/v1/backup', { backup: mine, baseVersion: 1 }, a.token)).status).toBe(200);
    expect((await c.get('/v1/backup', undefined, b.token)).body.version).toBe(1);
    expect((await c.get('/v1/backup', undefined, b.token)).body.backup).not.toBe(mine);
    expect((await stored(bob.username)).backup_version).toBe(1);
  });

  it('never logs the backup or the token', async () => {
    const { app, clock } = await make();
    const { token } = await signUp(app, clock, alice);
    const wire = backupWire(alice);
    await http(app).put('/v1/backup', { backup: wire, baseVersion: 1 }, token);
    await http(app).put('/v1/backup', { backup: boxOf(40), baseVersion: 2 }, token);
    await http(app).put('/v1/backup', { backup: 'A'.repeat(7 * MIB), baseVersion: 2 }, token);
    const text = logs.join('');
    expect(text).not.toContain(wire);
    expect(text).not.toContain(token);
    expect(text).not.toContain(boxOf(40));
  });
});
