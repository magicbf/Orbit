import { Writable } from 'node:stream';
import { createClient, createFetchTransport, loadAccount, MemoryStore } from '@orbit/client-core';
import {
  createInitiatorSession,
  fromBase64Url,
  generateIdentityKeyPair,
  initCrypto,
  sealSender,
  sessionEncrypt,
  toBase64Url,
  type PreKeyBundle,
} from '@orbit/crypto';
import { encodeContent } from '@orbit/protocol';
import { buildApp } from '@orbit/server/app';
import { createInlineHasher } from '@orbit/server/hasher';
import { FakeClock } from '@orbit/server/testing/clock';
import { testConfig } from '@orbit/server/testing/config';
import { createTestDatabase } from '@orbit/server/testing/testdb';
import { totpCode } from './totp';

type Config = ReturnType<typeof testConfig>;
type App = Awaited<ReturnType<typeof buildApp>>;

export interface World {
  /** The API base, e.g. `http://127.0.0.1:8787`. */
  url: string;
  /** The server clock (fake: moves only through `advance` and `nextTotp`). */
  serverNow(): number;
  advance(ms: number): void;
  /** Advances the server clock by 30 s, then returns the code for that instant. */
  nextTotp(secretBase32: string): string;
  /** Number of WebSocket connections the server holds open right now. */
  openSockets(): number;
  /**
   * The most WebSocket connections open at once since the last `resetPeakSockets()`, counted exactly from the server's
   * connection and close events (not sampled). Connections of all accounts are counted: use it with one account.
   */
  peakOpenSockets(): number;
  /** Starts a new peak from the connections open now. */
  resetPeakSockets(): void;
  /**
   * Delivers `text` to `to` as a message that claims to come from `claim` but is sealed under a brand-new identity key:
   * what a contact whose key changed (or anyone claiming the name) looks like to `to`'s client. A throw-away account
   * lends its token (sealed sender: the server does not tie the claimed name to the sender). `to` must have exactly
   * one deliverable device.
   */
  deliverFromImpostor(opts: { claim: string; to: string; text: string }): Promise<void>;
  /** One line (as written by the server's logger) per entry. */
  serverLog: string[];
  /** Closes the app and drops the database. Idempotent. */
  close(): Promise<void>;
}

/**
 * A real Orbit server for the browser tests: its own test database, a controllable server clock, an inline password
 * hasher and a captured log, listening on `127.0.0.1:port` and answering CORS requests from `corsOrigin`.
 */
export async function startWorld(opts: { corsOrigin: string | string[]; port: number }): Promise<World> {
  const base = testConfig();
  const config: Config = {
    ...base,
    corsOrigins: typeof opts.corsOrigin === 'string' ? [opts.corsOrigin] : [...opts.corsOrigin],
    // A browser test signs up many accounts from one address.
    limits: { ...base.limits, signupPerHour: 1_000_000 },
    // Real browsers on real timers: the unit-test timings (300 ms auth, 200 ms stall) are too tight here.
    ws: { ...base.ws, authTimeoutMs: 5_000, pingIntervalMs: 30_000, closeTimeoutMs: 1_000 },
  };

  await initCrypto(); // the server derives its keys with libsodium while it builds
  const db = await createTestDatabase();
  const clock = new FakeClock();
  const serverLog: string[] = [];
  let app: App | undefined;
  try {
    app = await buildApp({
      config,
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({
        write(chunk, _encoding, cb) {
          serverLog.push(String(chunk).trimEnd());
          cb();
        },
      }),
    });
    await app.listen({ port: opts.port, host: '127.0.0.1' });
  } catch (err) {
    await app?.close().catch(() => {});
    await db.drop().catch(() => {});
    throw err;
  }
  const running = app;
  let peakSockets = 0;
  const wss = running.websocketServer;
  /** Connections that are open (a socket being closed by the server no longer counts). */
  const open = (): number => [...wss.clients].filter((c) => c.readyState === c.OPEN).length;
  wss.on('connection', () => {
    peakSockets = Math.max(peakSockets, open());
  });

  let closing: Promise<void> | undefined;
  const impostors = new Map<string, ReturnType<typeof generateIdentityKeyPair>>();
  const world: World = {
    url: `http://127.0.0.1:${opts.port}`,
    serverNow: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    nextTotp(secretBase32) {
      clock.advance(30_000);
      return totpCode(secretBase32, clock.now());
    },
    openSockets: open,
    peakOpenSockets: () => peakSockets,
    resetPeakSockets: () => {
      peakSockets = open();
    },
    async deliverFromImpostor({ claim, to, text }) {
      // Sign up a throw-away account over the real API (the same client the app uses) for its token.
      const store = new MemoryStore();
      const lender = createClient({ store, transport: createFetchTransport(`http://127.0.0.1:${opts.port}`) });
      const username = `lend${Date.now().toString(36)}${impostors.size}`;
      const password = `pw ${username} correct horse`;
      const begun = await lender.account.signUpBegin({ username, password });
      await lender.account.signUpConfirm({ password, code: world.nextTotp(begun.totp.secret) });
      const token = (await loadAccount(store))?.token;
      if (typeof token !== 'string') throw new Error('the lender has no token');
      const transport = createFetchTransport(`http://127.0.0.1:${opts.port}`);
      const res = await transport.request({ method: 'GET', path: `/v1/bundles/${to}`, token });
      if (res.status !== 200) throw new Error(`bundle fetch answered ${res.status}`);
      const b = res.body as {
        identityKey: string;
        deviceList: { version: number };
        devices: { deviceId: number; signedPreKey: { id: number; publicKey: string; signature: string }; oneTimePreKey?: { id: number; publicKey: string } }[];
      };
      const [device, ...more] = b.devices;
      if (device === undefined || more.length > 0) throw new Error('needs exactly one deliverable device');
      const bundle: PreKeyBundle = {
        identityKey: fromBase64Url(b.identityKey),
        signedPreKeyId: device.signedPreKey.id,
        signedPreKey: fromBase64Url(device.signedPreKey.publicKey),
        signedPreKeySignature: fromBase64Url(device.signedPreKey.signature),
        ...(device.oneTimePreKey === undefined
          ? {}
          : { oneTimePreKeyId: device.oneTimePreKey.id, oneTimePreKey: fromBase64Url(device.oneTimePreKey.publicKey) }),
      };
      // One impostor identity per claimed name, so a second message is still "the same new key".
      let identity = impostors.get(claim);
      if (identity === undefined) {
        identity = generateIdentityKeyPair();
        impostors.set(claim, identity);
      }
      const id = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const plaintext = encodeContent({ id, t: 1, kind: 'text', body: text });
      const { type, body } = sessionEncrypt(createInitiatorSession(identity, bundle), plaintext);
      const envelope = sealSender(bundle.identityKey, { senderUsername: claim, senderDeviceId: 1, type, body });
      const sent = await transport.request({
        method: 'POST',
        path: `/v1/messages/${to}`,
        token,
        body: { deviceListVersion: b.deviceList.version, messages: [{ deviceId: device.deviceId, envelope: toBase64Url(envelope) }] },
      });
      if (sent.status !== 204) throw new Error(`send answered ${sent.status}`);
    },
    serverLog,
    close() {
      closing ??= (async () => {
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
