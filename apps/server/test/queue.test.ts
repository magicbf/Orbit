import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { ackEnvelopes, fetchEnvelopes, insertEnvelope, queueDepth, sweepExpiredEnvelopes } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { makeFixture, signUp, type Fixture } from './helpers/fixture';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });
const NOW = 1_000_000;
const LATER = NOW + 10_000;

describe('envelope queue storage', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  let aliceId: string;
  let bobId: string;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_12' };
    bob = { ...(await makeFixture()), username: 'Bob_12' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: quiet(),
    });
    apps.push(app);
    const a = await signUp(app, clock, alice);
    clock.advance(30_000);
    const b = await signUp(app, clock, bob);
    expect([a.deviceId, b.deviceId]).toEqual([1, 1]);
    aliceId = await accountId(alice);
    bobId = await accountId(bob);
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function accountId(f: Fixture): Promise<string> {
    const { rows } = await db.pool.query('SELECT id FROM accounts WHERE username = $1', [
      f.username.toLowerCase(),
    ]);
    return rows[0].id as string;
  }

  const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);

  it('fetches only the caller device envelopes, ascending, byte-identical', async () => {
    const bodies = [bytes(0, 1, 2, 255), bytes(9, 8, 7), bytes(128, 0, 64)];
    const ids: number[] = [];
    for (const body of bodies) ids.push(await insertEnvelope(db.pool, aliceId, 1, body, LATER));
    const bobEnv = await insertEnvelope(db.pool, bobId, 1, bytes(5), LATER);
    expect(ids.every((id) => typeof id === 'number')).toBe(true);
    expect([...ids].sort((x, y) => x - y)).toEqual(ids);
    expect(ids).not.toContain(bobEnv);

    const got = await fetchEnvelopes(db.pool, aliceId, 1, 0, 10, NOW);
    expect(got.map((e) => e.id)).toEqual(ids);
    got.forEach((e, i) => {
      expect(e.body).toBeInstanceOf(Uint8Array);
      expect(Array.from(e.body)).toEqual(Array.from(bodies[i] as Uint8Array));
    });
    expect(await queueDepth(db.pool, aliceId, 1)).toBe(3);
    expect(await queueDepth(db.pool, bobId, 1)).toBe(1);
  });

  it('honours afterId and limit', async () => {
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) ids.push(await insertEnvelope(db.pool, aliceId, 1, bytes(i), LATER));
    const after = await fetchEnvelopes(db.pool, aliceId, 1, ids[1] as number, 10, NOW);
    expect(after.map((e) => e.id)).toEqual([ids[2], ids[3]]);
    const limited = await fetchEnvelopes(db.pool, aliceId, 1, 0, 2, NOW);
    expect(limited.map((e) => e.id)).toEqual([ids[0], ids[1]]);
  });

  it('does not return an envelope whose expires_at is not after now', async () => {
    const live = await insertEnvelope(db.pool, aliceId, 1, bytes(1), NOW + 1);
    await insertEnvelope(db.pool, aliceId, 1, bytes(2), NOW);
    await insertEnvelope(db.pool, aliceId, 1, bytes(3), NOW - 1);
    const got = await fetchEnvelopes(db.pool, aliceId, 1, 0, 10, NOW);
    expect(got.map((e) => e.id)).toEqual([live]);
  });

  it('ack deletes only this device rows and ignores foreign, unknown and repeated ids', async () => {
    const a1 = await insertEnvelope(db.pool, aliceId, 1, bytes(1), LATER);
    const a2 = await insertEnvelope(db.pool, aliceId, 1, bytes(2), LATER);
    const b1 = await insertEnvelope(db.pool, bobId, 1, bytes(3), LATER);
    expect(await queueDepth(db.pool, aliceId, 1)).toBe(2);
    expect(await queueDepth(db.pool, bobId, 1)).toBe(1);

    expect(await ackEnvelopes(db.pool, aliceId, 1, [b1, 999999, a1, a1])).toBe(1);

    expect(await queueDepth(db.pool, aliceId, 1)).toBe(1);
    expect(await queueDepth(db.pool, bobId, 1)).toBe(1);
    expect((await fetchEnvelopes(db.pool, aliceId, 1, 0, 10, NOW)).map((e) => e.id)).toEqual([a2]);
    expect((await fetchEnvelopes(db.pool, bobId, 1, 0, 10, NOW)).map((e) => e.id)).toEqual([b1]);
  });

  it('ack with no ids deletes nothing and sends no query', async () => {
    await insertEnvelope(db.pool, aliceId, 1, bytes(1), LATER);
    let calls = 0;
    const spy = {
      query: (text: string, values?: unknown[]) => {
        calls += 1;
        return db.pool.query(text, values);
      },
    };
    expect(await ackEnvelopes(spy, aliceId, 1, [])).toBe(0);
    expect(calls).toBe(0);
    expect(await queueDepth(db.pool, aliceId, 1)).toBe(1);
  });

  it('sweeps only expired rows and returns the count', async () => {
    await insertEnvelope(db.pool, aliceId, 1, bytes(1), NOW - 5);
    await insertEnvelope(db.pool, bobId, 1, bytes(2), NOW);
    const keep = await insertEnvelope(db.pool, aliceId, 1, bytes(3), NOW + 1);
    expect(await sweepExpiredEnvelopes(db.pool, NOW)).toBe(2);
    const { rows } = await db.pool.query('SELECT id FROM envelopes');
    expect(rows.map((r) => r.id)).toEqual([keep]);
    expect(await sweepExpiredEnvelopes(db.pool, NOW)).toBe(0);
  });

  it('removing a device removes its envelopes, removing the account removes all', async () => {
    await insertEnvelope(db.pool, aliceId, 1, bytes(1), LATER);
    await insertEnvelope(db.pool, bobId, 1, bytes(2), LATER);
    await db.pool.query('DELETE FROM devices WHERE account_id = $1 AND id = 1', [aliceId]);
    expect(await queueDepth(db.pool, aliceId, 1)).toBe(0);
    expect(await queueDepth(db.pool, bobId, 1)).toBe(1);
    await db.pool.query('DELETE FROM accounts WHERE id = $1', [bobId]);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM envelopes');
    expect(rows[0].n).toBe(0);
  });

  it('rejects an insert for a missing device or account with 23503', async () => {
    await expect(insertEnvelope(db.pool, aliceId, 7, bytes(1), LATER)).rejects.toMatchObject({
      code: '23503',
    });
    await expect(
      insertEnvelope(db.pool, '00000000-0000-4000-8000-000000000000', 1, bytes(1), LATER),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
