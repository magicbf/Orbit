/**
 * End-to-end scenario across the whole public surface. Imports only from ../src/index, which proves the
 * exports are complete. A minimal in-memory "client" (directory, prekey server, session store) is built
 * here; plans 02–03 implement the real one.
 */
import { describe, expect, it } from 'vitest';
import {
  concat,
  createInitiatorSession,
  createSenderKey,
  CryptoError,
  decryptBackup,
  decryptPreKeyMessage,
  deriveRecoveryKeys,
  deserializeSession,
  encodeSenderKeyDistribution,
  encryptBackup,
  equal,
  formatSafetyNumber,
  fromUtf8,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateRecoveryCode,
  generateSignedPreKey,
  identityFromPrivateKey,
  importSenderKeyDistribution,
  MessageType,
  openSealedSender,
  randomBytes,
  safetyNumber,
  safetyQrPayload,
  sealSender,
  senderKeyDecrypt,
  senderKeyEncrypt,
  serializeSession,
  sessionDecrypt,
  sessionEncrypt,
  signDeviceList,
  toHex,
  utf8,
  verifyDeviceList,
  verifySafetyQr,
  type Bytes,
  type CryptoErrorCode,
  type IdentityKeyPair,
  type KeyPair,
  type PreKeyBundle,
  type PreKeyLookup,
  type SenderKeyState,
  type Session,
  type SignedPreKey,
} from '../src/index';

function expectCode(fn: () => unknown, code: CryptoErrorCode): void {
  let thrown: unknown;
  try {
    fn();
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(CryptoError);
  expect((thrown as CryptoError).code).toBe(code);
}

// ---- A minimal in-memory client ----

interface User {
  name: string;
  identity: IdentityKeyPair;
}

interface Device {
  user: User;
  id: number;
  signedPreKey: SignedPreKey;
  /** Private halves the device still holds. */
  oneTimePreKeys: Map<number, KeyPair>;
  /** Ids still published on the "server"; each bundle fetch hands one out. */
  published: number[];
  /** Pairwise sessions, stored serialized as a client would persist them. */
  sessions: Map<string, string>;
  /** Our own sender key per group (hex groupId). */
  ownSenderKeys: Map<string, SenderKeyState>;
  /** Received sender keys per `groupHex/address`, newest first (old ones kept for in-flight messages). */
  senderKeys: Map<string, SenderKeyState[]>;
}

/** The server's username → identity key directory; trust in it is what safety numbers check. */
const directory = new Map<string, Bytes>();

function makeUser(name: string): User {
  const identity = generateIdentityKeyPair();
  directory.set(name, identity.signing.publicKey);
  return { name, identity };
}

function makeDevice(user: User, id: number): Device {
  const oneTimePreKeys = new Map<number, KeyPair>();
  for (const k of generateOneTimePreKeys(1, 5)) oneTimePreKeys.set(k.id, k.keyPair);
  return {
    user,
    id,
    signedPreKey: generateSignedPreKey(user.identity, 1),
    oneTimePreKeys,
    published: [...oneTimePreKeys.keys()],
    sessions: new Map(),
    ownSenderKeys: new Map(),
    senderKeys: new Map(),
  };
}

function address(d: Device): string {
  return `${d.user.name}.${d.id}`;
}

function fetchBundle(d: Device): PreKeyBundle {
  const otpkId = d.published.shift();
  const bundle: PreKeyBundle = {
    identityKey: d.user.identity.signing.publicKey,
    signedPreKeyId: d.signedPreKey.id,
    signedPreKey: d.signedPreKey.keyPair.publicKey,
    signedPreKeySignature: d.signedPreKey.signature,
  };
  if (otpkId !== undefined) {
    bundle.oneTimePreKeyId = otpkId;
    bundle.oneTimePreKey = d.oneTimePreKeys.get(otpkId)!.publicKey;
  }
  return bundle;
}

/** Pure getters, as PreKeyLookup requires; consuming a one-time prekey happens after a successful decrypt. */
function lookupFor(d: Device): PreKeyLookup {
  return {
    signedPreKey: (id) => (id === d.signedPreKey.id ? d.signedPreKey.keyPair : undefined),
    oneTimePreKey: (id) => d.oneTimePreKeys.get(id),
  };
}

function recipientKey(d: Device): Bytes {
  return directory.get(d.user.name)!;
}

/** Encrypts over the pairwise session (creating it from a fetched bundle if needed) and seals the result. */
function sendPairwise(from: Device, to: Device, plaintext: Bytes): { envelope: Bytes; type: 1 | 2 } {
  const stored = from.sessions.get(address(to));
  const session =
    stored !== undefined ? deserializeSession(stored) : createInitiatorSession(from.user.identity, fetchBundle(to));
  const out = sessionEncrypt(session, plaintext);
  from.sessions.set(address(to), serializeSession(out.session));
  const envelope = sealSender(recipientKey(to), {
    senderUsername: from.user.name,
    senderDeviceId: from.id,
    type: out.type,
    body: out.body,
  });
  return { envelope, type: out.type };
}

/** Opens a sealed pairwise message; the claimed sender is trusted only once the session decrypt succeeds for it. */
function receivePairwise(to: Device, envelope: Bytes): { from: string; type: number; plaintext: Bytes } {
  const c = openSealedSender(to.user.identity, envelope);
  const from = `${c.senderUsername}.${c.senderDeviceId}`;
  const stored = to.sessions.get(from);
  const existing = stored !== undefined ? deserializeSession(stored) : undefined;
  let session: Session;
  let plaintext: Bytes;
  let usedOneTimePreKeyId = 0;
  if (c.type === MessageType.PreKey) {
    const r = decryptPreKeyMessage(to.user.identity, lookupFor(to), c.body, existing);
    ({ session, plaintext, usedOneTimePreKeyId } = r);
  } else if (c.type === MessageType.Normal) {
    if (existing === undefined) throw new Error(`no session with ${from}`);
    ({ session, plaintext } = sessionDecrypt(existing, c.body));
  } else {
    throw new Error('not a pairwise message');
  }
  const expected = directory.get(c.senderUsername);
  if (expected === undefined || !equal(session.remoteIdentityKey, expected)) {
    throw new Error('sealed sender does not match the session identity');
  }
  if (usedOneTimePreKeyId !== 0) to.oneTimePreKeys.delete(usedOneTimePreKeyId);
  to.sessions.set(from, serializeSession(session));
  return { from, type: c.type, plaintext };
}

function sessionOf(d: Device, peer: Device): Session {
  return deserializeSession(d.sessions.get(address(peer))!);
}

// ---- Groups ----

/** Pairwise payload carrying a sender-key distribution: groupId(16) ‖ distribution. */
function distributeSenderKey(from: Device, groupId: Bytes, to: Device[]): void {
  const dist = encodeSenderKeyDistribution(from.ownSenderKeys.get(toHex(groupId))!);
  for (const r of to) {
    const received = receivePairwise(r, sendPairwise(from, r, concat(groupId, dist)).envelope);
    expect(received.from).toBe(address(from));
    const gid = received.plaintext.slice(0, 16);
    const state = importSenderKeyDistribution(received.plaintext.slice(16));
    const slot = `${toHex(gid)}/${received.from}`;
    r.senderKeys.set(slot, [state, ...(r.senderKeys.get(slot) ?? [])]);
  }
}

function groupEncrypt(from: Device, groupId: Bytes, text: string): Bytes {
  const gid = toHex(groupId);
  const { state, message } = senderKeyEncrypt(from.ownSenderKeys.get(gid)!, groupId, utf8(text));
  from.ownSenderKeys.set(gid, state);
  return message;
}

function sealGroupMessage(from: Device, to: Device, message: Bytes): Bytes {
  return sealSender(recipientKey(to), {
    senderUsername: from.user.name,
    senderDeviceId: from.id,
    type: MessageType.SenderKey,
    body: message,
  });
}

/** Tries each retained sender key for the claimed sender, newest first; the signature authenticates the sender. */
function receiveGroup(to: Device, groupId: Bytes, envelope: Bytes): { from: string; text: string } {
  const c = openSealedSender(to.user.identity, envelope);
  expect(c.type).toBe(MessageType.SenderKey);
  const from = `${c.senderUsername}.${c.senderDeviceId}`;
  const slot = `${toHex(groupId)}/${from}`;
  const states = to.senderKeys.get(slot) ?? [];
  for (let i = 0; i < states.length; i++) {
    try {
      const { state, plaintext } = senderKeyDecrypt(states[i]!, groupId, c.body);
      to.senderKeys.set(slot, states.map((s, j) => (j === i ? state : s)));
      return { from, text: fromUtf8(plaintext) };
    } catch (e) {
      if (!(e instanceof CryptoError && e.code === 'wrong_sender_key')) throw e;
    }
  }
  throw new CryptoError('wrong_sender_key');
}

// ---- The scenario ----

describe('end-to-end scenario', () => {
  const alice = makeUser('alice');
  const bob = makeUser('bob');
  const carol = makeUser('carol');
  const a1 = makeDevice(alice, 1);
  const a2 = makeDevice(alice, 2);
  const b1 = makeDevice(bob, 1);
  const c1 = makeDevice(carol, 1);
  const devicesOf = new Map<string, Device[]>([
    ['alice', [a1, a2]],
    ['bob', [b1]],
    ['carol', [c1]],
  ]);
  const groupId = randomBytes(16);
  let aliceDevicesSeenByBob: number[] = [];

  it('1. Alice signs a device list [1, 2] and Bob verifies it', () => {
    const signed = signDeviceList(alice.identity, { username: 'alice', version: 1, deviceIds: [2, 1] });
    const verified = verifyDeviceList(directory.get('alice')!, signed, 0);
    expect(verified).toEqual({ username: 'alice', version: 1, deviceIds: [1, 2] });
    aliceDevicesSeenByBob = verified.deviceIds;
    expectCode(() => verifyDeviceList(directory.get('alice')!, signed, 2), 'stale_device_list');
    expectCode(() => verifyDeviceList(directory.get('bob')!, signed, 0), 'bad_signature');
  });

  it('2. A1 opens sealed-sender sessions with B1 and with A2', () => {
    for (const to of [b1, a2]) {
      const published = to.published.length;
      const sent = sendPairwise(a1, to, utf8(`hello ${address(to)}`));
      expect(sent.type).toBe(MessageType.PreKey);
      expect(to.published.length).toBe(published - 1);

      const got = receivePairwise(to, sent.envelope);
      expect(got).toEqual({ from: 'alice.1', type: MessageType.PreKey, plaintext: utf8(`hello ${address(to)}`) });
      // The used one-time prekey is consumed only after the successful decrypt.
      expect(to.oneTimePreKeys.size).toBe(4);

      // Until A1 hears back, its messages stay PreKey messages; the receiver reuses the session (same base key).
      const again = sendPairwise(a1, to, utf8('still there?'));
      expect(again.type).toBe(MessageType.PreKey);
      expect(fromUtf8(receivePairwise(to, again.envelope).plaintext)).toBe('still there?');
      expect(equal(sessionOf(to, a1).baseKey, sessionOf(a1, to).baseKey)).toBe(true);

      // A replayed envelope is rejected by the existing session.
      expectCode(() => receivePairwise(to, again.envelope), 'duplicate_message');
    }
  });

  it("3. B1 replies to both of Alice's devices and every plaintext matches", () => {
    for (const id of aliceDevicesSeenByBob) {
      const to = devicesOf.get('alice')!.find((d) => d.id === id)!;
      const text = `hi ${address(to)}, bob here`;
      const sent = sendPairwise(b1, to, utf8(text));
      // B1 already has a session with A1 (Normal); it opens a new one with A2 (PreKey).
      expect(sent.type).toBe(id === 1 ? MessageType.Normal : MessageType.PreKey);
      expect(receivePairwise(to, sent.envelope)).toEqual({ from: 'bob.1', type: sent.type, plaintext: utf8(text) });
    }
    // A1 has now received from B1, so its next message is a Normal message.
    const next = sendPairwise(a1, b1, utf8('got it'));
    expect(next.type).toBe(MessageType.Normal);
    expect(fromUtf8(receivePairwise(b1, next.envelope).plaintext)).toBe('got it');
    // Several ratchet turns back and forth.
    for (let i = 0; i < 3; i++) {
      for (const [from, to] of [
        [b1, a1],
        [a1, b1],
        [a2, a1],
        [a1, a2],
      ] as const) {
        const text = `turn ${i} ${address(from)}->${address(to)}`;
        expect(fromUtf8(receivePairwise(to, sendPairwise(from, to, utf8(text)).envelope).plaintext)).toBe(text);
      }
    }
  });

  const groupDevices = [a1, a2, b1, c1];
  const others = (d: Device, among: Device[]): Device[] => among.filter((x) => x !== d);

  it('4. a group of Alice, Bob and Carol: sender keys over pairwise sessions, everyone decrypts everything', () => {
    for (const d of groupDevices) d.ownSenderKeys.set(toHex(groupId), createSenderKey());
    for (const d of groupDevices) distributeSenderKey(d, groupId, others(d, groupDevices));

    for (let round = 0; round < 2; round++) {
      for (const from of groupDevices) {
        const text = `round ${round} from ${address(from)}`;
        const message = groupEncrypt(from, groupId, text);
        for (const to of others(from, groupDevices)) {
          expect(receiveGroup(to, groupId, sealGroupMessage(from, to, message))).toEqual({ from: address(from), text });
        }
      }
    }
  });

  it("5. Carol is removed; Alice rotates and Carol's old state throws wrong_sender_key", () => {
    const remaining = [a1, a2, b1];
    const gid = toHex(groupId);
    // Sent before the rotation, delivered to Bob after it.
    const inFlight = groupEncrypt(a1, groupId, 'sent before the rotation');

    const old = a1.ownSenderKeys.get(gid)!;
    let next = createSenderKey();
    while (next.keyId === old.keyId) next = createSenderKey();
    a1.ownSenderKeys.set(gid, next);
    distributeSenderKey(a1, groupId, others(a1, remaining));

    const message = groupEncrypt(a1, groupId, 'carol is gone');
    for (const to of others(a1, remaining)) {
      const got = receiveGroup(to, groupId, sealGroupMessage(a1, to, message));
      expect(got).toEqual({ from: 'alice.1', text: 'carol is gone' });
    }
    const carolsState = c1.senderKeys.get(`${gid}/alice.1`)!;
    expect(carolsState).toHaveLength(1);
    expectCode(() => senderKeyDecrypt(carolsState[0]!, groupId, message), 'wrong_sender_key');
    expectCode(() => receiveGroup(c1, groupId, sealGroupMessage(a1, c1, message)), 'wrong_sender_key');

    // Bob kept the old state, so the in-flight message still decrypts.
    expect(receiveGroup(b1, groupId, sealGroupMessage(a1, b1, inFlight)).text).toBe('sent before the rotation');
  });

  let aliceSafetyNumber = '';

  it("6. Bob's and Alice's safety numbers match", () => {
    // Each side uses the identity key its session authenticated.
    const bobAsSeenByAlice = sessionOf(a1, b1).remoteIdentityKey;
    const aliceAsSeenByBob = sessionOf(b1, a1).remoteIdentityKey;
    aliceSafetyNumber = safetyNumber('alice', alice.identity.signing.publicKey, 'bob', bobAsSeenByAlice);
    const bobSafetyNumber = safetyNumber('bob', bob.identity.signing.publicKey, 'alice', aliceAsSeenByBob);
    expect(aliceSafetyNumber).toMatch(/^\d{60}$/);
    expect(bobSafetyNumber).toBe(aliceSafetyNumber);
    expect(formatSafetyNumber(bobSafetyNumber)).toBe(formatSafetyNumber(aliceSafetyNumber));

    const bobsQr = safetyQrPayload('bob', bob.identity.signing.publicKey, 'alice', aliceAsSeenByBob);
    expect(verifySafetyQr(bobsQr, 'alice', alice.identity.signing.publicKey, 'bob', bobAsSeenByAlice)).toBe(true);
    const carolKey = carol.identity.signing.publicKey;
    expect(verifySafetyQr(bobsQr, 'alice', alice.identity.signing.publicKey, 'carol', carolKey)).toBe(false);
  });

  it('7. Alice backs up her identity with her recovery code and restores the same safety number', () => {
    const code = generateRecoveryCode();
    const backup = encryptBackup(deriveRecoveryKeys(code).backupKey, alice.identity.signing.privateKey);

    // Later, on a new device, she types the code in lowercase with spaces.
    const typed = code.toLowerCase().replaceAll('-', ' ');
    const restored = identityFromPrivateKey(decryptBackup(deriveRecoveryKeys(typed).backupKey, backup));
    expect(equal(restored.signing.publicKey, alice.identity.signing.publicKey)).toBe(true);
    expect(equal(restored.dh.privateKey, alice.identity.dh.privateKey)).toBe(true);
    const bobKey = directory.get('bob')!;
    expect(safetyNumber('alice', restored.signing.publicKey, 'bob', bobKey)).toBe(aliceSafetyNumber);

    // The restored identity opens envelopes sealed to Alice.
    const envelope = sealSender(directory.get('alice')!, {
      senderUsername: 'bob',
      senderDeviceId: 1,
      type: MessageType.Normal,
      body: utf8('welcome back'),
    });
    expect(fromUtf8(openSealedSender(restored, envelope).body)).toBe('welcome back');

    // A different recovery code cannot open the backup.
    expectCode(() => decryptBackup(deriveRecoveryKeys(generateRecoveryCode()).backupKey, backup), 'decrypt_failed');
  });
});
