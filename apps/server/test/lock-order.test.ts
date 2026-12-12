import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { toBase64Url } from '@orbit/crypto';
import { buildApp } from '../src/app';
import { sweepExpiredLinkRequests } from '../src/accounts';
import type { Pool } from '../src/db';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import { recoverAccount } from './helpers/flows';
import { login, makeFixture, signUp, signedListWire, totpCode, type Fixture } from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const STEP_MS = 30_000;
const b = toBase64Url;

/**
 * Sends lock a device's rows `FOR UPDATE ORDER BY id`. Every other writer that locks several
 * device rows must take them in id order too, or the two can deadlock (each holds a row the other
 * wants next). A real cross-writer deadlock needs a cycle of at least three waiting sessions to
 * reproduce reliably, so these tests check the statements each writer issues instead: the
 * multi-row device lock is an `ORDER BY id` select, and it comes before the statement that would
 * otherwise lock the rows in physical order.
 */
describe('multi-row device locks are taken in id order', () => {
  let db: TestDatabase;
  let alice: Fixture;
  const apps: FastifyInstance[] = [];
  let statements: string[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    alice = { ...(await makeFixture()), username: 'Alice_72' };
  });
  beforeEach(async () => {
    statements = [];
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  /** A pool whose transaction clients record the text of every statement. */
  function recording(pool: Pool): Pool {
    return new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'connect') {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(c, p, r) {
                if (p === 'query') {
                  return (text: unknown, ...rest: unknown[]) => {
                    if (typeof text === 'string') statements.push(text.replace(/\s+/g, ' '));
                    return (c.query as (...a: unknown[]) => unknown)(text, ...rest);
                  };
                }
                const v = Reflect.get(c, p, r);
                return typeof v === 'function' ? v.bind(c) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  async function twoDevices() {
    const clock = new FakeClock();
    const app = await buildApp({
      config: testConfig(),
      pool: recording(db.pool),
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    const first = await signUp(app, clock, alice);
    clock.advance(STEP_MS);
    const second = await login(app, alice, first.totpSecret, clock);
    expect(second.status).toBe(200);
    clock.advance(STEP_MS);
    statements = [];
    return { app, clock, first, second };
  }

  const ordered = (s: string) => /FROM devices WHERE account_id = \$1 .*ORDER BY id FOR (UPDATE|SHARE)/.test(s);

  it('the device-list update share-locks the listed devices in id order', async () => {
    const { app, first } = await twoDevices();
    const res = await http(app).put('/v1/device-list', signedListWire(alice, 2, [1, 2]), first.token);
    expect(res.status).toBe(200);
    const locking = statements.filter((s) => s.includes('FROM devices') && s.includes('FOR SHARE'));
    expect(locking).toHaveLength(1);
    expect(ordered(locking[0] as string)).toBe(true);
  });

  it('account deletion locks the devices in id order before the cascading delete', async () => {
    const { app, clock, first } = await twoDevices();
    const res = await http(app).del(
      '/v1/account',
      { authKey: b(alice.authKey), code: totpCode(first.totpSecret, clock.now()) },
      first.token,
    );
    expect(res.status).toBe(204);
    const lock = statements.findIndex(ordered);
    const del = statements.findIndex((s) => s.startsWith('DELETE FROM accounts'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(lock);
  });

  it('the recovery reset locks the devices in id order before deleting them', async () => {
    const { app, clock } = await twoDevices();
    await recoverAccount(app, clock, alice, { salt: alice.salt, authKey: alice.authKey });
    const lock = statements.findIndex(ordered);
    const del = statements.findIndex((s) => s.startsWith('DELETE FROM devices'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(lock);
  });

  it('the expired link request sweep locks its rows in (account, device) order before deleting', async () => {
    const { clock } = await twoDevices();
    await sweepExpiredLinkRequests(recording(db.pool), clock.now());
    const lock = statements.findIndex((s) => /FROM link_requests WHERE expires_at <= \$1 ORDER BY account_id, device_id FOR UPDATE/.test(s));
    const del = statements.findIndex((s) => s.startsWith('DELETE FROM link_requests'));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(lock);
  });
});
