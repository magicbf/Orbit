import { randomBytes } from 'node:crypto';
import { fromBase64Url, openSealedSender, toBase64Url, type PreKeyBundle } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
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
import { validateSend, type Outbox } from '../../src/outbox';
import { processEnvelope, type ReceiveOutcome } from '../../src/receive';
import { keys, loadAccount, newContact, put, readJson, type AccountRecord, type ContactRecord } from '../../src/state';
import { ControlledTransport } from './controlled-transport';
import { CrashStore } from './crash-store';
import { FakeClock } from './fake-clock';
import { storedIdentity } from '../../src/prekeys';
import { senderKeyOf, type RawPeer, type SendOptions } from './raw-peer';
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
  outbox: Outbox;
  /** `client.send` queues the profile key first (the real behaviour); off by default so that older tests count only texts. */
  shareProfileKey: boolean;
}

export interface World {
  url: string;
  app: App;
  db: TestDatabase;
  serverClock: ServerClock;
  /** One line (as written by the server's logger) per entry. */
  serverLog: string[];
  /** The server's blob store (a temp-dir disk store): tests read and tamper with stored bytes through it. */
  blobs: App['ctx']['blobs'];
  makeTransport(): ControlledTransport;
  /** Advances the server clock by 30 s, then returns the code for that instant. */
  nextTotp(secret: string): string;
  /** A client with a fresh store, transport and clock, and a generated username and password. Not signed up. */
  newClient(name?: string, o?: { shareProfileKey?: boolean }): TestClient;
  /** `signUpBegin`, a fresh code, `signUpConfirm`; records `totpSecret`. */
  signUp(c: TestClient): Promise<{ recoveryCode: string }>;
  /**
   * A new device of `base`'s account: `base`'s identity copied into a fresh store (token and device id null), then
   * `login` with a fresh code for `base.totpSecret`.
   */
  addDevice(base: TestClient): Promise<TestClient>;
  /**
   * A second client over `store` (the same object, not a copy) with a fresh transport and clock, named like `base`.
   * Models a restart of the app over the same persistent store.
   */
  reopen(base: TestClient, store?: CrashStore): TestClient;
  /**
   * `peer` sends `text` to `to` through the real server: with `from`'s stored token (it only lends its account and
   * need not be started) it fetches `to`'s bundle, builds the envelope with `peer.first` (when the peer has no
   * session yet, or `o.fresh`) or `peer.next`, and posts it at the bundle's list version. `to` must have exactly one
   * deliverable device. The bundle (and its version) is fetched for every send unless `o.reuseBundle`, which reuses the
   * version of the last fetch for this peer (bundle fetches are rate limited and consume one-time prekeys).
   */
  rawSend(from: TestClient, peer: RawPeer, to: TestClient, text: string, o?: SendOptions & { fresh?: boolean; reuseBundle?: boolean }): Promise<{ id: string }>;
  /** The queue ids the server still holds for `c`'s account (every device), ascending. */
  queued(c: TestClient): Promise<number[]>;
  /** Closes the sockets opened through the world, the app and the database. Idempotent. */
  close(): Promise<void>;
}

/**
 * `send` that first records that the recipient holds our profile key, so that the send queues the text alone: most
 * tests are about the text path and count its requests (test/profile.test.ts covers the key).
 */
function withoutProfileKey(client: OrbitClient, store: CrashStore): OrbitClient {
  // Written under the crash store, so that the seed is neither a batch of the test's log nor a crash point.
  return {
    ...client,
    send: async (username, text) => {
      let to: string | null = null;
      try {
        to = validateSend(username, text).to;
      } catch {
        // invalid: the real send rejects it
      }
      const own = (await loadAccount(store))?.username;
      if (to !== null && to !== own) {
        const stored = await readJson<ContactRecord>(store, keys.contact(to));
        if (stored?.profileKeySent !== true) {
          await store.seed(keys.contact(to), JSON.stringify({ ...(stored ?? newContact(to)), profileKeySent: true }));
        }
      }
      return client.send(username, text);
    },
  };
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
  const lastVersion = new WeakMap<RawPeer, number>();
  const lastDevice = new WeakMap<RawPeer, number>();
  const world: World = {
    url,
    app: running,
    db,
    serverClock,
    serverLog,
    blobs: running.ctx.blobs,
    makeTransport() {
      const t = new ControlledTransport(createFetchTransport(url));
      transports.push(t);
      return t;
    },
    nextTotp(secret) {
      serverClock.advance(30_000);
      return totpCode(secret, serverClock.now());
    },
    newClient(name = 'user', o = {}) {
      const store = new CrashStore(new MemoryStore());
      const transport = world.makeTransport();
      const clock = new FakeClock();
      const { client, core, outbox } = createClientInternals({ store, transport, clock });
      return {
        store,
        transport,
        clock,
        username: `${name.toLowerCase()}_${randomBytes(6).toString('hex')}`,
        password: `pw-${randomBytes(12).toString('hex')}`,
        totpSecret: null,
        client: o.shareProfileKey === true ? client : withoutProfileKey(client, store),
        core,
        outbox,
        shareProfileKey: o.shareProfileKey === true,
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
    reopen(base, store = base.store) {
      const transport = world.makeTransport();
      const clock = new FakeClock();
      const { client, core, outbox } = createClientInternals({ store, transport, clock });
      return { ...base, store, transport, clock, client: base.shareProfileKey ? client : withoutProfileKey(client, store), core, outbox };
    },
    async rawSend(from, peer, to, text, o = {}) {
      const token = (await loadAccount(from.store))?.token;
      if (typeof token !== 'string') throw new Error('sender has no token');
      let version = lastVersion.get(peer);
      const needsSession = peer.sessions.length === 0 || o.fresh === true;
      let bundle: PreKeyBundle | undefined;
      let deviceId = lastDevice.get(peer);
      if (needsSession || o.reuseBundle !== true || version === undefined || deviceId === undefined) {
        const res = await from.transport.request({ method: 'GET', path: `/v1/bundles/${to.username}`, token });
        if (res.status !== 200) throw new Error(`bundle fetch answered ${res.status}`);
        const b = res.body as {
          identityKey: string;
          deviceList: { version: number };
          devices: { deviceId: number; signedPreKey: { id: number; publicKey: string; signature: string }; oneTimePreKey?: { id: number; publicKey: string } }[];
        };
        const [device, ...more] = b.devices;
        if (device === undefined || more.length > 0) throw new Error('rawSend needs exactly one deliverable device');
        version = b.deviceList.version;
        deviceId = device.deviceId;
        lastVersion.set(peer, version);
        lastDevice.set(peer, deviceId);
        bundle = {
          identityKey: fromBase64Url(b.identityKey),
          signedPreKeyId: device.signedPreKey.id,
          signedPreKey: fromBase64Url(device.signedPreKey.publicKey),
          signedPreKeySignature: fromBase64Url(device.signedPreKey.signature),
          ...(device.oneTimePreKey === undefined
            ? {}
            : { oneTimePreKeyId: device.oneTimePreKey.id, oneTimePreKey: fromBase64Url(device.oneTimePreKey.publicKey) }),
        };
      }
      await knowName(to, peer.username, peer.stranger, peer.identity.signing.publicKey);
      const built = needsSession ? peer.first(bundle!, text, o) : peer.next(text, o);
      const res = await from.transport.request({
        method: 'POST',
        path: `/v1/messages/${to.username}`,
        token,
        body: { deviceListVersion: version, messages: [{ deviceId, envelope: toBase64Url(built.envelope) }] },
      });
      if (res.status !== 204) throw new Error(`send answered ${res.status}`);
      return { id: built.id };
    },
    async queued(c) {
      const r = await db.pool.query<{ id: string }>(
        'SELECT e.id FROM envelopes e JOIN accounts a ON a.id = e.account_id WHERE a.username = $1 ORDER BY e.id',
        [c.username],
      );
      return r.rows.map((row) => Number(row.id));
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

/**
 * Records `name` as a known (trusted) contact of `c` unless it has a record or is a real stranger. With `key` the
 * contact is pinned to it, as a contact that was heard from before is; without, it has no pin (and the request check
 * applies to its first envelope, as to any name with no pin).
 */
export async function knowName(c: TestClient, name: string, stranger: boolean, key?: Uint8Array): Promise<void> {
  if (stranger || name === c.username) return;
  if ((await readJson<ContactRecord>(c.store, keys.contact(name))) !== undefined) return;
  const record = newContact(name);
  await c.store.seed(keys.contact(name), JSON.stringify(key === undefined ? record : { ...record, identityKey: toBase64Url(key) }));
}

/**
 * Runs `processEnvelope` for `c` inside its queue, as the connection manager does. A hand-driven `RawPeer` that is not
 * `stranger` is a known contact: its name is recorded first, so that the request check does not apply to it.
 */
export async function receive(c: TestClient, envelope: Uint8Array, opts?: { heldKey?: string; stranger?: boolean }): Promise<ReceiveOutcome> {
  const { stranger = false, ...rest } = opts ?? {};
  const account = await loadAccount(c.store);
  if (account !== undefined && !stranger) {
    try {
      const name = normalizeUsername(openSealedSender(storedIdentity(account.identityPrivateKey), envelope).senderUsername);
      if (name !== null) await knowName(c, name, false, senderKeyOf(envelope));
    } catch {
      // unreadable: the receive path drops it
    }
  }
  return c.core.queue.run(() => processEnvelope(c.core, envelope, rest));
}
