import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CryptoError,
  createInitiatorSession,
  decryptPreKeyMessage,
  fromBase64Url,
  generateOneTimePreKeys,
  generateSignedPreKey,
  MessageType,
  openSealedSender,
  sealSender,
  sessionDecrypt,
  sessionEncrypt,
  toBase64Url,
  verifyDeviceList,
  verifyPreKeyBundle,
  type Bytes,
  type KeyPair,
  type OneTimePreKey,
  type PreKeyLookup,
  type Session,
  type SignedPreKey,
} from '@orbit/crypto';
import type { BundleDeviceWire, BundleResponse } from '@orbit/protocol';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { queueDepth } from '../src/queue';
import { FakeClock } from './helpers/clock';
import { testConfig } from './helpers/config';
import {
  beginSignup,
  confirmBody,
  login,
  makeFixture,
  signedListWire,
  totpCode,
  type Fixture,
} from './helpers/fixture';
import { http } from './helpers/http';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';
import { closeAllSockets, openSocket, waitFor, type TestSocket } from './helpers/ws';

const STEP_MS = 30_000;
const b = toBase64Url;
const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
const text = (bytes: Bytes): string => new TextDecoder().decode(bytes);

/** One device's private prekeys, kept by the test as a client would, with its upload and its lookup. */
class DeviceKeys {
  readonly signedPreKey: SignedPreKey;
  private readonly oneTime = new Map<number, KeyPair>();
  readonly uploadedIds: number[];
  private readonly otps: OneTimePreKey[];

  constructor(identity: Fixture['identity'], signedPreKeyId: number, oneTimeCount: number) {
    this.signedPreKey = generateSignedPreKey(identity, signedPreKeyId);
    this.otps = generateOneTimePreKeys(1, oneTimeCount);
    for (const k of this.otps) this.oneTime.set(k.id, k.keyPair);
    this.uploadedIds = this.otps.map((k) => k.id);
  }

  /** The body of `PUT /v1/keys` (and the key part of a confirm request). */
  wire() {
    return {
      signedPreKey: {
        id: this.signedPreKey.id,
        publicKey: b(this.signedPreKey.keyPair.publicKey),
        signature: b(this.signedPreKey.signature),
      },
      oneTimePreKeys: this.otps.map((k) => ({ id: k.id, publicKey: b(k.keyPair.publicKey) })),
    };
  }

  readonly lookup: PreKeyLookup = {
    signedPreKey: (id) => (id === this.signedPreKey.id ? this.signedPreKey.keyPair : undefined),
    oneTimePreKey: (id) => this.oneTime.get(id),
  };

  /** Called by the client only after a successful decrypt. */
  consume(id: number): void {
    this.oneTime.delete(id);
  }

  get remaining(): number {
    return this.oneTime.size;
  }
}

/** The library's verifiers applied to what a bundle response says. */
function verifiedBundle(
  response: BundleResponse,
  expectedIdentity: Bytes,
  username: string,
  minVersion: number,
  device: BundleDeviceWire,
) {
  expect(fromBase64Url(response.identityKey)).toEqual(expectedIdentity);
  const list = verifyDeviceList(
    expectedIdentity,
    {
      list: { username: response.deviceList.username, version: response.deviceList.version, deviceIds: response.deviceList.deviceIds },
      signature: fromBase64Url(response.deviceList.signature),
    },
    minVersion,
  );
  expect(list.username).toBe(username);
  expect(list.deviceIds).toContain(device.deviceId);
  const bundle = {
    identityKey: expectedIdentity,
    signedPreKeyId: device.signedPreKey.id,
    signedPreKey: fromBase64Url(device.signedPreKey.publicKey),
    signedPreKeySignature: fromBase64Url(device.signedPreKey.signature),
    ...(device.oneTimePreKey === undefined
      ? {}
      : { oneTimePreKeyId: device.oneTimePreKey.id, oneTimePreKey: fromBase64Url(device.oneTimePreKey.publicKey) }),
  };
  verifyPreKeyBundle(bundle);
  return { list, bundle };
}

describe('relay end to end', () => {
  let db: TestDatabase;
  let alice: Fixture;
  let bob: Fixture;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    // Separate identities: this is the point of the exercise.
    alice = { ...(await makeFixture()), username: 'Alice_E2E' };
    bob = { ...(await makeFixture()), username: 'Bob_E2E' };
  });
  beforeEach(async () => {
    await db.pool.query('DELETE FROM accounts');
    await db.pool.query('DELETE FROM retired_usernames');
  });
  afterEach(async () => {
    await closeAllSockets();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
  });

  async function start() {
    const clock = new FakeClock();
    const base = testConfig();
    const app = await buildApp({
      config: { ...base, limits: { ...base.limits, signupPerHour: 1_000_000 } },
      pool: db.pool,
      hasher: createInlineHasher(),
      now: () => clock.now(),
      logStream: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    apps.push(app);
    return { app, clock, c: http(app) };
  }
  type Env = Awaited<ReturnType<typeof start>>;

  /** Sign-up with prekeys the test holds the private halves of. */
  async function register(e: Env, f: Fixture, keys: DeviceKeys) {
    const begun = await beginSignup(e.app, e.clock, f);
    expect(begun.status).toBe(200);
    const secret: string = begun.body.totp.secret;
    const res = await e.c.post('/v1/accounts/confirm', {
      ...confirmBody(f, totpCode(secret, e.clock.now())),
      ...keys.wire(),
    });
    expect(res.status).toBe(200);
    return { token: res.body.token as string, deviceId: res.body.deviceId as number, secret };
  }

  /** A second device for `f`: login, then the owner's key upload for it. */
  async function addDevice(e: Env, f: Fixture, secret: string, keys: DeviceKeys) {
    e.clock.advance(STEP_MS);
    const res = await login(e.app, f, secret, e.clock);
    expect(res.status).toBe(200);
    const token: string = res.body.token;
    const uploaded = await e.c.put('/v1/keys', keys.wire(), token);
    expect(uploaded.body).toEqual({ oneTimePreKeys: keys.uploadedIds.length });
    return { token, deviceId: res.body.deviceId as number };
  }

  const accountId = async (f: Fixture): Promise<string> =>
    (await db.pool.query('SELECT id FROM accounts WHERE username = $1', [f.username.toLowerCase()])).rows[0].id;

  async function listen(e: Env, token: string): Promise<TestSocket> {
    const s = await openSocket(e.app, { token });
    await s.waitFor((x) => x.frames.some((f) => f.type === 'queue_empty'));
    return s;
  }

  /** Acknowledges everything the socket has received and waits until the queue is really empty. */
  async function ackAll(s: TestSocket, f: Fixture, deviceId: number): Promise<void> {
    s.send(JSON.stringify({ type: 'ack', ids: s.envelopes().map((x) => x.id) }));
    const id = await accountId(f);
    await waitFor(async () => Number(await queueDepth(db.pool, id, deviceId)) === 0, 5000, 'queue to drain');
  }

  /** Waits for the socket's `count`-th envelope and returns its decoded bytes. */
  async function nextEnvelope(s: TestSocket, count: number): Promise<Bytes> {
    await s.waitFor((x) => x.envelopes().length >= count);
    return fromBase64Url(s.envelopes()[count - 1]!.envelope);
  }

  const sendOne = (e: Env, token: string, to: string, version: number, deviceId: number, envelope: Bytes) =>
    e.c.post(`/v1/messages/${to}`, { deviceListVersion: version, messages: [{ deviceId, envelope: b(envelope) }] }, token);

  it('carries a conversation: bundle, first message, replies, replay and prekey use', async () => {
    const e = await start();
    const bobKeys = new DeviceKeys(bob.identity, 1, 20);
    const aliceKeys = new DeviceKeys(alice.identity, 1, 20);
    const bo = await register(e, bob, bobKeys);
    const al = await register(e, alice, aliceKeys);
    const bobSocket = await listen(e, bo.token);
    const aliceSocket = await listen(e, al.token);
    const bobKey = bob.identity.signing.publicKey;
    const aliceKey = alice.identity.signing.publicKey;

    // Alice fetches Bob's bundle (a different spelling of his name) and checks everything with the library.
    const first = await e.c.get('/v1/bundles/BOB_e2e', undefined, al.token);
    expect(first.status).toBe(200);
    const fetched: BundleResponse = first.body;
    expect(fetched.devices.map((d) => d.deviceId)).toEqual([1]);
    const device = fetched.devices[0]!;
    const { list, bundle } = verifiedBundle(fetched, bobKey, 'bob_e2e', 1, device);
    expect(list.deviceIds).toEqual([1]);
    const usedOtp = device.oneTimePreKey!;
    expect(bobKeys.uploadedIds).toContain(usedOtp.id);
    expect(bundle.oneTimePreKeyId).toBe(usedOtp.id);

    // The same prekey is never handed out twice: further fetches get other keys.
    const handedOut = [usedOtp.id];
    for (let i = 0; i < 2; i += 1) {
      const again: BundleResponse = (await e.c.get('/v1/bundles/bob_e2e', undefined, al.token)).body;
      handedOut.push(again.devices[0]!.oneTimePreKey!.id);
    }
    expect(new Set(handedOut).size).toBe(3);
    expect((await e.c.get('/v1/keys/count', undefined, bo.token)).body).toEqual({ oneTimePreKeys: 17 });

    // Alice's first message: a PreKey (type 2) message from a new initiator session.
    let aliceSession: Session = createInitiatorSession(alice.identity, bundle);
    const sealFor = (recipient: Bytes, from: string, type: 1 | 2, body: Bytes) =>
      sealSender(recipient, { senderUsername: from, senderDeviceId: 1, type, body });
    const encryptFromAlice = (message: string) => {
      const out = sessionEncrypt(aliceSession, utf8(message));
      aliceSession = out.session;
      return out;
    };
    const m1 = encryptFromAlice('hello bob');
    expect(m1.type).toBe(MessageType.PreKey);
    const envelope1 = sealFor(bobKey, 'alice_e2e', m1.type, m1.body);
    expect((await sendOne(e, al.token, 'bob_e2e', 1, 1, envelope1)).status).toBe(204);

    // Bob receives it over his socket and opens it. The server saw only opaque bytes.
    const got1 = await nextEnvelope(bobSocket, 1);
    expect(got1).toEqual(envelope1);
    const opened1 = openSealedSender(bob.identity, got1);
    expect(opened1).toMatchObject({ senderUsername: 'alice_e2e', senderDeviceId: 1, type: MessageType.PreKey });
    const received1 = decryptPreKeyMessage(bob.identity, bobKeys.lookup, opened1.body);
    expect(text(received1.plaintext)).toBe('hello bob');
    expect(received1.remoteIdentityKey).toEqual(aliceKey);
    expect(received1.usedOneTimePreKeyId).toBe(usedOtp.id);
    bobKeys.consume(received1.usedOneTimePreKeyId);
    let bobSession: Session = received1.session;
    await ackAll(bobSocket, bob, 1);

    // Until Alice has heard back, everything she sends is type 2 and Bob opens it with his session.
    const m2 = encryptFromAlice('are you there?');
    expect(m2.type).toBe(MessageType.PreKey);
    expect((await sendOne(e, al.token, 'bob_e2e', 1, 1, sealFor(bobKey, 'alice_e2e', m2.type, m2.body))).status).toBe(204);
    const opened2 = openSealedSender(bob.identity, await nextEnvelope(bobSocket, 2));
    expect(opened2.type).toBe(MessageType.PreKey);
    const received2 = decryptPreKeyMessage(bob.identity, bobKeys.lookup, opened2.body, bobSession);
    expect(text(received2.plaintext)).toBe('are you there?');
    expect(received2.usedOneTimePreKeyId).toBe(0);
    bobSession = received2.session;

    // A replay of Alice's first envelope over HTTP is stored like any envelope; Bob's ratchet refuses it.
    expect((await sendOne(e, al.token, 'bob_e2e', 1, 1, envelope1)).status).toBe(204);
    const replayed = openSealedSender(bob.identity, await nextEnvelope(bobSocket, 3));
    expect(replayed.body).toEqual(opened1.body);
    let refusal: unknown;
    try {
      decryptPreKeyMessage(bob.identity, bobKeys.lookup, replayed.body, bobSession);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(CryptoError);
    expect((refusal as CryptoError).code).toBe('duplicate_message');
    // The refusal is Bob's alone: the socket stays open and the queue entry is acknowledged as usual.
    expect(bobSocket.closed).toBeNull();
    await ackAll(bobSocket, bob, 1);
    expect(bobSocket.closed).toBeNull();

    // Bob replies on the same session. He never had a pending PreKey header, so this is type 1.
    const reply = sessionEncrypt(bobSession, utf8('hi alice'));
    bobSession = reply.session;
    expect(reply.type).toBe(MessageType.Normal);
    const aliceBundle: BundleResponse = (await e.c.get('/v1/bundles/alice_e2e', undefined, bo.token)).body;
    expect(aliceBundle.devices.map((d) => d.deviceId)).toEqual([1]);
    verifiedBundle(aliceBundle, aliceKey, 'alice_e2e', 1, aliceBundle.devices[0]!);
    expect(
      (await sendOne(e, bo.token, 'alice_e2e', 1, 1, sealFor(aliceKey, 'bob_e2e', reply.type, reply.body))).status,
    ).toBe(204);

    // Alice receives it over her own socket; receiving clears her pending PreKey header.
    const openedReply = openSealedSender(alice.identity, await nextEnvelope(aliceSocket, 1));
    expect(openedReply).toMatchObject({ senderUsername: 'bob_e2e', senderDeviceId: 1, type: MessageType.Normal });
    const heard = sessionDecrypt(aliceSession, openedReply.body);
    expect(text(heard.plaintext)).toBe('hi alice');
    expect(aliceSession.pending).not.toBeNull();
    aliceSession = heard.session;
    expect(aliceSession.pending).toBeNull();
    await ackAll(aliceSocket, alice, 1);

    // From now on Alice sends type 1, and Bob's session decrypts it without any prekey.
    const m3 = encryptFromAlice('great');
    expect(m3.type).toBe(MessageType.Normal);
    expect((await sendOne(e, al.token, 'bob_e2e', 1, 1, sealFor(bobKey, 'alice_e2e', m3.type, m3.body))).status).toBe(204);
    const opened3 = openSealedSender(bob.identity, await nextEnvelope(bobSocket, 4));
    expect(opened3.type).toBe(MessageType.Normal);
    expect(text(sessionDecrypt(bobSession, opened3.body).plaintext)).toBe('great');
    await ackAll(bobSocket, bob, 1);

    // Three of Bob's 20 one-time prekeys were handed out (17 left on the server); the client dropped only the one it used.
    expect((await e.c.get('/v1/keys/count', undefined, bo.token)).body).toEqual({ oneTimePreKeys: 17 });
    expect(bobKeys.remaining).toBe(19);
    expect(bobSocket.closed).toBeNull();
    expect((await e.c.get('/v1/health')).body).toEqual({ ok: true });
  });

  it('delivers one envelope per device after a 409, and syncs to the sender\'s own other device', async () => {
    const e = await start();
    const bobKeys1 = new DeviceKeys(bob.identity, 1, 20);
    const aliceKeys1 = new DeviceKeys(alice.identity, 1, 20);
    const bo = await register(e, bob, bobKeys1);
    const al = await register(e, alice, aliceKeys1);
    const bobKey = bob.identity.signing.publicKey;
    const aliceKey = alice.identity.signing.publicKey;

    // Alice looks Bob up while he has one device.
    const before: BundleResponse = (await e.c.get('/v1/bundles/bob_e2e', undefined, al.token)).body;
    expect(before.deviceList.version).toBe(1);
    expect(before.devices.map((d) => d.deviceId)).toEqual([1]);

    // Bob links a second device: login, a new signed list [1, 2], keys for device 2.
    const bobKeys2 = new DeviceKeys(bob.identity, 2, 10);
    const bob2 = await addDevice(e, bob, bo.secret, bobKeys2);
    expect(bob2.deviceId).toBe(2);
    expect((await e.c.put('/v1/device-list', signedListWire(bob, 2, [1, 2]), bo.token)).status).toBe(200);
    const bobSocket1 = await listen(e, bo.token);
    const bobSocket2 = await listen(e, bob2.token);

    // Alice sends with the version she knows: 409, and nothing is stored.
    const stale = await sendOne(e, al.token, 'bob_e2e', 1, 1, sealSender(bobKey, { senderUsername: 'alice_e2e', senderDeviceId: 1, type: 2, body: new Uint8Array(100) }));
    expect([stale.status, stale.body]).toEqual([409, { error: 'stale_device_list' }]);
    expect(Number(await queueDepth(db.pool, await accountId(bob), 1))).toBe(0);

    // She re-fetches, verifies the new list (at least version 2), builds one session per device.
    const after: BundleResponse = (await e.c.get('/v1/bundles/bob_e2e', undefined, al.token)).body;
    expect(after.deviceList.version).toBe(2);
    expect(after.devices.map((d) => d.deviceId)).toEqual([1, 2]);
    const messages: { deviceId: number; envelope: string }[] = [];
    const sessions = new Map<number, Session>();
    for (const device of after.devices) {
      const { bundle } = verifiedBundle(after, bobKey, 'bob_e2e', 2, device);
      const out = sessionEncrypt(createInitiatorSession(alice.identity, bundle), utf8(`hello device ${device.deviceId}`));
      sessions.set(device.deviceId, out.session);
      expect(out.type).toBe(MessageType.PreKey);
      messages.push({
        deviceId: device.deviceId,
        envelope: b(sealSender(bobKey, { senderUsername: 'alice_e2e', senderDeviceId: 1, type: out.type, body: out.body })),
      });
    }
    const sent = await e.c.post('/v1/messages/bob_e2e', { deviceListVersion: 2, messages }, al.token);
    expect(sent.status).toBe(204);

    // Each Bob device gets exactly its own envelope and decrypts it with its own prekeys.
    for (const [socket, keys, deviceId] of [[bobSocket1, bobKeys1, 1], [bobSocket2, bobKeys2, 2]] as const) {
      const raw = await nextEnvelope(socket, 1);
      expect(socket.envelopes()).toHaveLength(1);
      expect(b(raw)).toBe(messages.find((m) => m.deviceId === deviceId)!.envelope);
      const opened = openSealedSender(bob.identity, raw);
      const got = decryptPreKeyMessage(bob.identity, keys.lookup, opened.body);
      expect(text(got.plaintext)).toBe(`hello device ${deviceId}`);
      keys.consume(got.usedOneTimePreKeyId);
    }
    // The envelope for one device is no use to the other: its prekeys are its own.
    const foreign = openSealedSender(bob.identity, await nextEnvelope(bobSocket1, 1));
    expect(() => decryptPreKeyMessage(bob.identity, bobKeys2.lookup, foreign.body)).toThrow(CryptoError);

    // Alice adds her own second device and lists it.
    const aliceKeys2 = new DeviceKeys(alice.identity, 2, 10);
    const alice2 = await addDevice(e, alice, al.secret, aliceKeys2);
    expect(alice2.deviceId).toBe(2);
    expect((await e.c.put('/v1/device-list', signedListWire(alice, 2, [1, 2]), al.token)).status).toBe(200);
    const aliceSocket1 = await listen(e, al.token);
    const aliceSocket2 = await listen(e, alice2.token);

    // Device 1 sends a sync copy to her own username: the bundle leaves out the sending device itself.
    const own: BundleResponse = (await e.c.get('/v1/bundles/alice_e2e', undefined, al.token)).body;
    expect(own.deviceList.version).toBe(2);
    expect(own.devices.map((d) => d.deviceId)).toEqual([2]);
    const { bundle: ownBundle } = verifiedBundle(own, aliceKey, 'alice_e2e', 2, own.devices[0]!);
    const sync = sessionEncrypt(createInitiatorSession(alice.identity, ownBundle), utf8('sync: sent hello to bob'));
    expect(sync.type).toBe(MessageType.PreKey);
    const syncEnvelope = sealSender(aliceKey, { senderUsername: 'alice_e2e', senderDeviceId: 1, type: sync.type, body: sync.body });
    expect((await sendOne(e, al.token, 'alice_e2e', 2, 2, syncEnvelope)).status).toBe(204);

    const syncGot = openSealedSender(alice.identity, await nextEnvelope(aliceSocket2, 1));
    expect(syncGot).toMatchObject({ senderUsername: 'alice_e2e', senderDeviceId: 1, type: MessageType.PreKey });
    const decrypted = decryptPreKeyMessage(alice.identity, aliceKeys2.lookup, syncGot.body);
    expect(text(decrypted.plaintext)).toBe('sync: sent hello to bob');
    expect(decrypted.remoteIdentityKey).toEqual(aliceKey);
    // The sending device got nothing back, and nothing is left stored for it.
    expect(aliceSocket1.envelopes()).toHaveLength(0);
    expect(Number(await queueDepth(db.pool, await accountId(alice), 1))).toBe(0);
    await ackAll(aliceSocket2, alice, 2);
  });
});
