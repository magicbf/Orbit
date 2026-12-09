import { Writable } from 'node:stream';
import { buildApp } from '@orbit/server/app';
import { createInlineHasher } from '@orbit/server/hasher';
import { FakeClock as ServerClock } from '@orbit/server/testing/clock';
import { testConfig } from '@orbit/server/testing/config';
import { createTestDatabase, type TestDatabase } from '@orbit/server/testing/testdb';
import { createFetchTransport } from '../../src/fetch-transport';
import { ControlledTransport } from './controlled-transport';
import { CrashStore } from './crash-store';
import { FakeClock } from './fake-clock';
import { totpCode } from './totp';

type Config = ReturnType<typeof testConfig>;
type App = Awaited<ReturnType<typeof buildApp>>;

/** `client` and `core` join in Task 6. */
export interface TestClient {
  store: CrashStore;
  transport: ControlledTransport;
  clock: FakeClock;
  username: string;
  password: string;
  totpSecret: string | null;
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
  return {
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
}
