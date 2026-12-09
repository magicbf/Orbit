import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { buildApp } from '@orbit/server/app';
import { createInlineHasher } from '@orbit/server/hasher';
import { FakeClock as ServerClock } from '@orbit/server/testing/clock';
import { testConfig } from '@orbit/server/testing/config';
import { createTestDatabase, type TestDatabase } from '@orbit/server/testing/testdb';
import { createClientInternals, type OrbitClient } from '../../src/client';
import type { Core } from '../../src/core';
import { createFetchTransport } from '../../src/fetch-transport';
import { MemoryStore } from '../../src/memory-store';
import { processEnvelope, type ReceiveOutcome } from '../../src/receive';
import { keys, loadAccount, put, type AccountRecord } from '../../src/state';
import { ControlledTransport } from './controlled-transport';
import { CrashStore } from './crash-store';
import { FakeClock } from './fake-clock';
import { totpCode } from './totp';

type Config = ReturnType<typeof testConfig>;
type App = Awaited<ReturnType<typeof buildApp>>;

export interface TestClient {
  store: CrashStore;
  transport: ControlledTransport;
  clock: FakeClock;
  /** As generated (lowercase), so it equals the stored form. */
  username: string;
  password: string;
  /** Set by `world.signUp`; copied by `world.addDevice`. */
  totpSecret: string | null;
  client: OrbitClient;
  core: Core;
}

export interface World {
  url: string;
  app: App;
  db: TestDatabase;
  serverClock: ServerClock;
  /** One line (as written by the server's logger) per entry. */
  serverLog: string[];
  makeTransport(): ControlledTransport;
  /** Advances the server clock by 30 s, then returns the code for that instant. */
  nextTotp(secret: string): string;
  /** A client with a fresh store, transport and clock, and a generated username and password. Not signed up. */
  newClient(name?: string): TestClient;
  /** `signUpBegin`, a fresh code, `signUpConfirm`; records `totpSecret`. */
  signUp(c: TestClient): Promise<{ recoveryCode: string }>;
  /**
   * A new device of `base`'s account: `base`'s identity copied into a fresh store (token and device id null), then
   * `login` with a fresh code for `base.totpSecret`.
   */
  addDevice(base: TestClient): Promise<TestClient>;
  /** Closes the sockets opened through the world, the app and the database. Idempotent. */
  close(): Promise<void>;
}

/** A fresh server (own database, fake clock, captured log) listening on a free port. */
export async function createWorld(overrides: Partial<Config> = {}): Promise<World> {
  const base = testConfig(overrides);
  // Sign-ups are plentiful in client tests; the sign-up limit is only the default's to lose.
  const config: Config = { ...base, limits: { ...base.limits, signupPerHour: 1_000_000, ...overrides.limits } };

  const db = await createTestDatabase();
  const serverClock = new ServerClock();
  const serverLog: string[] = [];
  const transports: ControlledTransport[] = [];
  let app: App | undefined;
  try {
    app = await buildApp({
      config,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => serverClock.now(),
      logStream: new Writable({
        write(chunk, _encoding, cb) {
          serverLog.push(String(chunk).trimEnd());
          cb();
        },
      }),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
  } catch (err) {
    await app?.close().catch(() => {});
    await db.drop().catch(() => {});
    throw err;
  }
  const running = app;
  const addr = running.server.address();
  if (addr === null || typeof addr === 'string') throw new Error('server has no TCP address');
  const url = `http://127.0.0.1:${addr.port}`;

  let closing: Promise<void> | undefined;
  const world: World = {
    url,
    app: running,
    db,
    serverClock,
    serverLog,
    makeTransport() {
      const t = new ControlledTransport(createFetchTransport(url));
      transports.push(t);
      return t;
    },
    nextTotp(secret) {
      serverClock.advance(30_000);
      return totpCode(secret, serverClock.now());
    },
    newClient(name = 'user') {
      const store = new CrashStore(new MemoryStore());
      const transport = world.makeTransport();
      const clock = new FakeClock();
      const { client, core } = createClientInternals({ store, transport, clock });
      return {
        store,
        transport,
        clock,
        username: `${name.toLowerCase()}_${randomBytes(6).toString('hex')}`,
        password: `pw-${randomBytes(12).toString('hex')}`,
        totpSecret: null,
        client,
        core,
      };
    },
    async signUp(c) {
      const { recoveryCode, totp } = await c.client.account.signUpBegin({ username: c.username, password: c.password });
      c.totpSecret = totp.secret;
      await c.client.account.signUpConfirm({ password: c.password, code: world.nextTotp(totp.secret) });
      return { recoveryCode };
    },
    async addDevice(base) {
      const account = await loadAccount(base.store);
      if (account === undefined || base.totpSecret === null) throw new Error('base has no account');
      const c = world.newClient();
      c.username = base.username;
      c.password = base.password;
      c.totpSecret = base.totpSecret;
      const copy: AccountRecord = { ...account, deviceId: null, token: null, setup: 'complete', leftoverDeviceId: null };
      await c.store.batch([put(keys.account, copy)]);
      await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(base.totpSecret) });
      return c;
    },
    close() {
      closing ??= (async () => {
        for (const t of transports) t.closeSockets();
        try {
          await running.close();
        } finally {
          await db.drop();
        }
      })();
      return closing;
    },
  };
  return world;
}

/** Runs `processEnvelope` for `c` inside its queue, as the connection manager does. */
export function receive(c: TestClient, envelope: Uint8Array, opts?: { heldKey?: string }): Promise<ReceiveOutcome> {
  return c.core.queue.run(() => processEnvelope(c.core, envelope, opts));
}
