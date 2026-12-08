import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { generateIdentityKeyPair, randomBytes, sha256, toBase64Url } from '@orbit/crypto';
import { validateDeviceKeys } from '../src/accounts';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import {
  beginSignup,
  confirmBody,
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

const quiet = (): Writable => new Writable({ write: (_c, _e, cb) => cb() });
const STEP_MS = 30_000;
const INVALID = { error: 'invalid_credentials' };

describe('POST /v1/accounts/confirm', () => {
  let db: TestDatabase;
  let base: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    base = await makeFixture();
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

  const as = (username: string): Fixture => ({ ...base, username });

  /** Begins a sign-up and returns the TOTP secret. */
  async function begin(app: FastifyInstance, clock: FakeClock, f: Fixture): Promise<string> {
    const res = await beginSignup(app, clock, f);
    expect(res.status).toBe(200);
    return res.body.totp.secret;
  }

  const row = async (username: string) =>
    (await db.pool.query('SELECT * FROM accounts WHERE username = $1', [username.toLowerCase()])).rows[0];

  /** A six-digit code that is not valid for any accepted step. */
  function wrongCode(secret: string, nowMs: number): string {
    const valid = [-1, 0, 1].map((d) => totpCode(secret, nowMs + d * STEP_MS));
    for (let n = 0; n < 1000; n += 1) {
      const candidate = String(n).padStart(6, '0');
      if (!valid.includes(candidate)) return candidate;
    }
    throw new Error('unreachable');
  }

  it('activates the account, stores the first device and answers with a token', async () => {
    const { app, clock } = await make();
    const f = as('Alice_1');
    const secret = await begin(app, clock, f);
    const body = confirmBody(f, totpCode(secret, clock.now()));
    const res = await http(app).post('/v1/accounts/confirm', body);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['deviceId', 'token']);
    expect(res.body.deviceId).toBe(1);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const acct = await row('alice_1');
    expect(acct.state).toBe('active');
    expect(acct.pending_expires_at).toBeNull();
    expect(acct.device_list_version).toBe(1);
    expect(acct.device_list_ids).toEqual([1]);
    expect(acct.device_list_signature).toHaveLength(64);
    expect(acct.backup_version).toBe(1);
    expect(toBase64Url(acct.backup)).toBe(body.backup);
    expect(acct.next_device_id).toBe(2);
    expect(acct.last_totp_step).toBe(clock.now() / STEP_MS);

    const devices = (await db.pool.query('SELECT * FROM devices WHERE account_id = $1', [acct.id])).rows;
    expect(devices).toHaveLength(1);
    const device = devices[0];
    expect(device.id).toBe(1);
    expect(device.created_at).toBe(clock.now());
    expect(device.signed_prekey_id).toBe(1);
    expect(toBase64Url(device.signed_prekey)).toBe(body.signedPreKey.publicKey);
    expect(toBase64Url(device.signed_prekey_signature)).toBe(body.signedPreKey.signature);
    const otks = (await db.pool.query('SELECT id FROM one_time_prekeys WHERE account_id = $1 AND device_id = 1', [acct.id])).rows;
    expect(otks).toHaveLength(20);

    // Only the hash of the token is stored.
    const token = Buffer.from(res.body.token, 'base64url');
    expect(token).toHaveLength(32);
    expect(Buffer.compare(device.token_hash, Buffer.from(sha256(token)))).toBe(0);
    const dump = JSON.stringify([acct, device]);
    expect(dump).not.toContain(res.body.token);
    expect(dump).not.toContain(token.toString('hex'));
    expect(dump).not.toContain(token.toString('base64'));
    expect(acct.password_verifier.includes(token)).toBe(false);
  });

  it('issues a token that authenticates as device 1', async () => {
    const { app, clock } = await make();
    const f = as('bob_1');
    const { token } = await signUp(app, clock, f);
    // No route uses requireDevice yet; the stored hash must match the lookup it performs.
    const { rows } = await db.pool.query(
      `SELECT d.id, a.username FROM devices d JOIN accounts a ON a.id = d.account_id
        WHERE d.token_hash = $1 AND a.state = 'active'`,
      [Buffer.from(sha256(Buffer.from(token, 'base64url')))],
    );
    expect(rows).toEqual([{ id: 1, username: 'bob_1' }]);
  });

  it('accepts a code from the previous or the next step but remembers the matched step', async () => {
    for (const delta of [-1, 1]) {
      const { app, clock } = await make();
      const f = as(`step_${delta < 0 ? 'm' : 'p'}`);
      const secret = await begin(app, clock, f);
      const res = await http(app).post(
        '/v1/accounts/confirm',
        confirmBody(f, totpCode(secret, clock.now() + delta * STEP_MS)),
      );
      expect(res.status).toBe(200);
      expect((await row(f.username)).last_totp_step).toBe(clock.now() / STEP_MS + delta);
    }
  });

  it('answers every credential failure with the same 401 body and leaves the account untouched', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('carol_1');
    const secret = await begin(app, clock, f);
    const good = confirmBody(f, totpCode(secret, clock.now()));
    const before = await row('carol_1');

    const wrongKey = { ...good, authKey: toBase64Url(randomBytes(32)) };
    const staleCode = { ...good, code: totpCode(secret, clock.now() - 2 * STEP_MS) };
    const futureCode = { ...good, code: totpCode(secret, clock.now() + 2 * STEP_MS) };
    const badCode = { ...good, code: wrongCode(secret, clock.now()) };
    const unknown = { ...good, username: 'nobody_1' };
    const notAName = { ...good, username: 'no body!' };
    const results = [];
    for (const body of [wrongKey, staleCode, futureCode, badCode, unknown, notAName]) {
      results.push(await c.post('/v1/accounts/confirm', body));
    }
    for (const res of results) {
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
    }
    expect(await row('carol_1')).toEqual(before);

    // None of that consumed the code or the account.
    expect((await c.post('/v1/accounts/confirm', good)).status).toBe(200);
  });

  it('accepts a pending account until its expiry instant and answers 401 from then on', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const live = as('dave_1');
    const liveSecret = await begin(app, clock, live);
    const gone = as('dave_2');
    const goneSecret = await begin(app, clock, gone);

    clock.advance(3_600_000 - 1);
    expect((await c.post('/v1/accounts/confirm', confirmBody(live, totpCode(liveSecret, clock.now())))).status).toBe(200);

    clock.advance(1);
    const expired = await c.post('/v1/accounts/confirm', confirmBody(gone, totpCode(goneSecret, clock.now())));
    expect(expired.status).toBe(401);
    expect(JSON.stringify(expired.body)).toBe(JSON.stringify(INVALID));
    expect((await row('dave_2')).state).toBe('pending');
  });

  it('answers 401 for an account that is already active', async () => {
    const { app, clock } = await make();
    const f = as('dave_3');
    const { totpSecret } = await signUp(app, clock, f);
    clock.advance(STEP_MS);
    const res = await http(app).post('/v1/accounts/confirm', confirmBody(f, totpCode(totpSecret, clock.now())));
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).toBe(JSON.stringify(INVALID));
    expect((await db.pool.query('SELECT 1 FROM devices')).rowCount).toBe(1);
  });

  it('does not accept a confirmed code again and records the matched step', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('erin_1');
    const secret = await begin(app, clock, f);
    const code = totpCode(secret, clock.now());
    expect((await c.post('/v1/accounts/confirm', confirmBody(f, code))).status).toBe(200);
    expect((await row('erin_1')).last_totp_step).toBe(clock.now() / STEP_MS);
    // Back to pending, same code: a replay must fail even though the step is still in range.
    await db.pool.query(`UPDATE accounts SET state = 'pending', pending_expires_at = $1`, [clock.now() + 1000]);
    const replay = await c.post('/v1/accounts/confirm', confirmBody(f, code));
    expect(replay.status).toBe(401);
    expect(replay.body).toEqual(INVALID);
    // An earlier step than the recorded one is a replay too.
    const older = await c.post('/v1/accounts/confirm', confirmBody(f, totpCode(secret, clock.now() - STEP_MS)));
    expect(older.status).toBe(401);
  });

  it('throttles after ten failures for one username and counts unknown usernames too', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('frank_1');
    const secret = await begin(app, clock, f);
    const bad = confirmBody(f, wrongCode(secret, clock.now()));
    for (let i = 0; i < 10; i += 1) {
      expect((await c.post('/v1/accounts/confirm', bad, undefined, { ip: `203.0.${i}.1` })).status).toBe(401);
    }
    const limited = await c.post('/v1/accounts/confirm', confirmBody(f, totpCode(secret, clock.now())), undefined, {
      ip: '203.0.99.1',
    });
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'rate_limited' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect((await row('frank_1')).state).toBe('pending');

    const ghost = { ...bad, username: 'ghost_1' };
    for (let i = 0; i < 10; i += 1) {
      expect((await c.post('/v1/accounts/confirm', ghost, undefined, { ip: `198.51.${i}.1` })).status).toBe(401);
    }
    expect((await c.post('/v1/accounts/confirm', ghost, undefined, { ip: '198.51.99.1' })).status).toBe(429);

    clock.advance(3_600_000 + 1);
    expect((await c.post('/v1/accounts/confirm', ghost, undefined, { ip: '198.51.99.1' })).status).toBe(401);
  });

  it('counts an invalid username under its ASCII-lowercased spelling, as login does', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('ivan_1');
    const secret = await begin(app, clock, f);
    const bad = confirmBody(f, wrongCode(secret, clock.now()));
    for (let i = 0; i < 10; i += 1) {
      const username = i % 2 === 0 ? 'Bad!' : 'bad!';
      expect((await c.post('/v1/accounts/confirm', { ...bad, username }, undefined, { ip: `203.0.${i}.1` })).status).toBe(
        401,
      );
    }
    expect((await c.post('/v1/accounts/confirm', { ...bad, username: 'BAD!' }, undefined, { ip: '203.0.99.1' })).status).toBe(
      429,
    );
  });

  it('throttles an IP prefix after thirty failures across usernames', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('gina_1');
    const secret = await begin(app, clock, f);
    const ip = '192.0.2.10';
    for (let i = 0; i < 30; i += 1) {
      const res = await c.post('/v1/accounts/confirm', { ...confirmBody(f, '123456'), username: `ghost_${i}` }, undefined, { ip });
      expect(res.status).toBe(401);
    }
    const limited = await c.post('/v1/accounts/confirm', confirmBody(f, totpCode(secret, clock.now())), undefined, { ip });
    expect(limited.status).toBe(429);
  });

  describe('validation failures leave the account pending and unchanged', () => {
    const other = generateIdentityKeyPair();

    async function expectRejected(
      name: string,
      mutate: (f: Fixture, good: ReturnType<typeof confirmBody>) => unknown,
      status: number,
      error: string,
    ): Promise<void> {
      await db.pool.query('DELETE FROM accounts');
      const { app, clock } = await make();
      const c = http(app);
      const f = as(name);
      const secret = await begin(app, clock, f);
      const good = confirmBody(f, totpCode(secret, clock.now()));
      const before = await row(name);
      const res = await c.post('/v1/accounts/confirm', mutate(f, good));
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ error });
      expect(await row(name)).toEqual(before);
      expect((await db.pool.query('SELECT 1 FROM devices')).rowCount).toBe(0);
      expect((await db.pool.query('SELECT 1 FROM one_time_prekeys')).rowCount).toBe(0);
      expect(before.state).toBe('pending');
      expect(before.last_totp_step).toBe(0);
      // The code was not consumed: the same request, corrected, still works.
      expect((await c.post('/v1/accounts/confirm', good)).status).toBe(200);
    }

    it('signed prekey signed by another identity: 422 bad_signature', async () => {
      await expectRejected(
        'val_spk',
        (f, good) => {
          const spk = signedPreKeyWire({ ...f, identity: other }, 1);
          return { ...good, signedPreKey: spk };
        },
        422,
        'bad_signature',
      );
    });

    it('signed prekey whose id differs from the signed one: 422 bad_signature', async () => {
      await expectRejected(
        'val_spk_id',
        (_f, good) => ({ ...good, signedPreKey: { ...good.signedPreKey, id: 2 } }),
        422,
        'bad_signature',
      );
    });

    it('device list signed by another identity: 422 bad_signature', async () => {
      await expectRejected(
        'val_list_sig',
        (f, good) => ({ ...good, signedDeviceList: signedListWire({ ...f, identity: other }, 1, [1]) }),
        422,
        'bad_signature',
      );
    });

    it('device list version 2: 400', async () => {
      await expectRejected(
        'val_list_v2',
        (f, good) => ({ ...good, signedDeviceList: signedListWire(f, 2, [1]) }),
        400,
        'invalid_request',
      );
    });

    it('device list ids [1,2] and [2]: 400', async () => {
      await expectRejected(
        'val_list_ids',
        (f, good) => ({ ...good, signedDeviceList: signedListWire(f, 1, [1, 2]) }),
        400,
        'invalid_request',
      );
      await expectRejected(
        'val_list_ids2',
        (f, good) => ({ ...good, signedDeviceList: signedListWire(f, 1, [2]) }),
        400,
        'invalid_request',
      );
    });

    it('device list for another username: 400', async () => {
      await expectRejected(
        'val_list_name',
        (f, good) => ({
          ...good,
          signedDeviceList: signedListWire({ ...f, username: 'someone_else' }, 1, [1]),
        }),
        400,
        'invalid_request',
      );
    });

    it('device list with the username in another case is not the stored form: 400', async () => {
      await expectRejected(
        'val_list_case',
        (f, good) => {
          const upper = f.username.toUpperCase();
          return {
            ...good,
            signedDeviceList: { ...signedListWire({ ...f, username: upper }, 1, [1]), username: upper },
          };
        },
        400,
        'invalid_request',
      );
    });

    it('backup not starting with 0x01, or shorter than 41 bytes: 400', async () => {
      const box = (first: number, len: number): string => {
        const b = randomBytes(len);
        b[0] = first;
        return toBase64Url(b);
      };
      await expectRejected('val_bk_ver', (_f, good) => ({ ...good, backup: box(2, 73) }), 400, 'invalid_request');
      await expectRejected('val_bk_short', (_f, good) => ({ ...good, backup: box(1, 40) }), 400, 'invalid_request');
      await expectRejected('val_bk_empty', (_f, good) => ({ ...good, backup: '' }), 400, 'invalid_request');
    });

    it('malformed or duplicated key material (repeated one-time id included): 400, step not consumed', async () => {
      const [first] = oneTimePreKeysWire(1, 1);
      await expectRejected(
        'val_otk_dup',
        (_f, good) => ({ ...good, oneTimePreKeys: [...good.oneTimePreKeys, first] }),
        400,
        'invalid_request',
      );
      await expectRejected(
        'val_otk_short',
        (_f, good) => ({
          ...good,
          oneTimePreKeys: [{ id: 99, publicKey: toBase64Url(randomBytes(31)) }],
        }),
        400,
        'invalid_request',
      );
      await expectRejected(
        'val_otk_pad',
        (_f, good) => ({ ...good, signedPreKey: { ...good.signedPreKey, publicKey: good.signedPreKey.publicKey + '=' } }),
        400,
        'invalid_request',
      );
    });
  });

  it('accepts signed prekey ids up to 2^32-1 and stores them exactly', async () => {
    for (const id of [0, 2147483647, 2147483648, 4294967295]) {
      await db.pool.query('DELETE FROM accounts');
      const { app, clock } = await make();
      const f = as(`big_${id}`);
      const secret = await begin(app, clock, f);
      const res = await http(app).post('/v1/accounts/confirm', {
        ...confirmBody(f, totpCode(secret, clock.now())),
        signedPreKey: signedPreKeyWire(f, id),
      });
      expect(res.status).toBe(200);
      const { rows } = await db.pool.query('SELECT signed_prekey_id FROM devices');
      expect(rows).toEqual([{ signed_prekey_id: id }]);
    }
  });

  it('accepts a first device with no one-time prekeys', async () => {
    const { app, clock } = await make();
    const f = as('hank_1');
    const secret = await begin(app, clock, f);
    const res = await http(app).post('/v1/accounts/confirm', {
      ...confirmBody(f, totpCode(secret, clock.now())),
      oneTimePreKeys: [],
    });
    expect(res.status).toBe(200);
    expect((await db.pool.query('SELECT 1 FROM one_time_prekeys')).rowCount).toBe(0);
  });

  it('gives exactly one 200 for two parallel confirms with the same valid code', async () => {
    const { app, clock } = await make();
    const f = as('ivy_1');
    const secret = await begin(app, clock, f);
    const body = confirmBody(f, totpCode(secret, clock.now()));
    const results = await Promise.all([1, 2, 3, 4].map(() => http(app).post('/v1/accounts/confirm', body)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401]);
    for (const r of results.filter((x) => x.status === 401)) expect(r.body).toEqual(INVALID);
    expect((await db.pool.query('SELECT 1 FROM devices')).rowCount).toBe(1);
    expect((await db.pool.query('SELECT 1 FROM one_time_prekeys')).rowCount).toBe(20);
    expect((await row('ivy_1')).next_device_id).toBe(2);
  });

  it('rejects malformed request shapes with 400 and never a 500', async () => {
    const { app, clock } = await make();
    const c = http(app);
    const f = as('jane_1');
    const secret = await begin(app, clock, f);
    const good = confirmBody(f, totpCode(secret, clock.now()));
    for (const body of [
      {},
      { ...good, code: ' 123456' },
      { ...good, code: '12345' },
      { ...good, code: 123456 },
      { ...good, authKey: toBase64Url(randomBytes(31)) },
      { ...good, extra: true },
    ]) {
      const res = await c.post('/v1/accounts/confirm', body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'invalid_request' });
    }
  });
});

describe('validateDeviceKeys', () => {
  const key = (): string => toBase64Url(randomBytes(32));
  const sig = (): string => toBase64Url(randomBytes(64));
  const spk = (id = 1) => ({ id, publicKey: key(), signature: sig() });
  const otk = (id: number) => ({ id, publicKey: key() });
  const rejects = (keys: Parameters<typeof validateDeviceKeys>[0]) =>
    expect(() => validateDeviceKeys(keys)).toThrowError(expect.objectContaining({ code: 'invalid_request' }));

  it('decodes valid keys and treats no keys as empty', () => {
    expect(validateDeviceKeys()).toEqual({ oneTimePreKeys: [] });
    const s = spk(7);
    const out = validateDeviceKeys({ signedPreKey: s, oneTimePreKeys: [otk(1), otk(2)] });
    expect(out.signedPreKey?.id).toBe(7);
    expect(toBase64Url(out.signedPreKey!.publicKey)).toBe(s.publicKey);
    expect(toBase64Url(out.signedPreKey!.signature)).toBe(s.signature);
    expect(out.oneTimePreKeys.map((k) => k.id)).toEqual([1, 2]);
    expect(validateDeviceKeys({ oneTimePreKeys: [otk(1)] }).signedPreKey).toBeUndefined();
  });

  it('accepts the id boundaries and exactly 100 one-time prekeys', () => {
    expect(validateDeviceKeys({ signedPreKey: spk(0) }).signedPreKey?.id).toBe(0);
    expect(validateDeviceKeys({ signedPreKey: spk(4294967295) }).signedPreKey?.id).toBe(4294967295);
    expect(validateDeviceKeys({ oneTimePreKeys: [otk(1), otk(4294967295)] }).oneTimePreKeys).toHaveLength(2);
    const hundred = Array.from({ length: 100 }, (_, i) => otk(i + 1));
    expect(validateDeviceKeys({ oneTimePreKeys: hundred }).oneTimePreKeys).toHaveLength(100);
  });

  it('rejects ids out of range', () => {
    rejects({ signedPreKey: spk(-1) });
    rejects({ signedPreKey: spk(4294967296) });
    rejects({ signedPreKey: spk(1.5) });
    rejects({ oneTimePreKeys: [otk(0)] });
    rejects({ oneTimePreKeys: [otk(4294967296)] });
    rejects({ oneTimePreKeys: [otk(-1)] });
  });

  it('rejects repeated one-time ids and more than 100 prekeys', () => {
    rejects({ oneTimePreKeys: [otk(5), otk(6), otk(5)] });
    rejects({ oneTimePreKeys: Array.from({ length: 101 }, (_, i) => otk(i + 1)) });
  });

  it('rejects keys and signatures that do not decode to the right length', () => {
    rejects({ signedPreKey: { ...spk(), publicKey: toBase64Url(randomBytes(31)) } });
    rejects({ signedPreKey: { ...spk(), publicKey: toBase64Url(randomBytes(33)) } });
    rejects({ signedPreKey: { ...spk(), signature: toBase64Url(randomBytes(63)) } });
    rejects({ signedPreKey: { ...spk(), publicKey: key() + '=' } });
    rejects({ signedPreKey: { ...spk(), signature: 'not*base64' } });
    rejects({ oneTimePreKeys: [{ id: 1, publicKey: toBase64Url(randomBytes(31)) }] });
    rejects({ oneTimePreKeys: [{ id: 1, publicKey: key() + '=' }] });
  });
});
