import { describe, expect, it } from 'vitest';
import {
  createInitiatorSession,
  CryptoError,
  decryptPreKeyMessage,
  deserializeSession,
  equal,
  fromUtf8,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  MessageType,
  serializeSession,
  sessionDecrypt,
  sessionEncrypt,
  toBase64Url,
  utf8,
  type Bytes,
  type CryptoErrorCode,
  type IdentityKeyPair,
  type KeyPair,
  type PreKeyBundle,
  type PreKeyLookup,
  type Session,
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

interface Bob {
  identity: IdentityKeyPair;
  signedPreKeys: Map<number, KeyPair>;
  oneTimePreKeys: Map<number, KeyPair>;
  lookup: PreKeyLookup;
  bundle: PreKeyBundle;
}

function makeBob(withOneTimePreKey = true): Bob {
  const identity = generateIdentityKeyPair();
  const spk = generateSignedPreKey(identity, 7);
  const opks = generateOneTimePreKeys(100, 3);
  const signedPreKeys = new Map([[spk.id, spk.keyPair]]);
  const oneTimePreKeys = new Map(opks.map((k) => [k.id, k.keyPair] as const));
  const bundle: PreKeyBundle = {
    identityKey: identity.signing.publicKey,
    signedPreKeyId: spk.id,
    signedPreKey: spk.keyPair.publicKey,
    signedPreKeySignature: spk.signature,
  };
  if (withOneTimePreKey) {
    bundle.oneTimePreKeyId = opks[1]!.id;
    bundle.oneTimePreKey = opks[1]!.keyPair.publicKey;
  }
  return {
    identity,
    signedPreKeys,
    oneTimePreKeys,
    bundle,
    lookup: {
      signedPreKey: (id) => signedPreKeys.get(id),
      oneTimePreKey: (id) => oneTimePreKeys.get(id),
    },
  };
}

function send(session: Session, text: string): { session: Session; type: 1 | 2; body: Bytes } {
  return sessionEncrypt(session, utf8(text));
}

function flip(b: Bytes, index: number): Bytes {
  const out = b.slice();
  out[index] = out[index]! ^ 0x01;
  return out;
}

function roundTrip(s: Session): Session {
  return deserializeSession(serializeSession(s));
}

/** Establishes a session where both sides have exchanged one message each; Alice is no longer pending. */
function established(): { alice: Session; bob: Session } {
  const aliceId = generateIdentityKeyPair();
  const b = makeBob();
  const m1 = send(createInitiatorSession(aliceId, b.bundle), 'hi');
  const r1 = decryptPreKeyMessage(b.identity, b.lookup, m1.body);
  const reply = send(r1.session, 'hello');
  const r2 = sessionDecrypt(m1.session, reply.body);
  return { alice: r2.session, bob: reply.session };
}

describe('MessageType', () => {
  it('has the wire values', () => {
    expect(MessageType).toEqual({ Normal: 1, PreKey: 2, SenderKey: 3 });
  });
});

describe('first message and reply', () => {
  it('runs the full prekey handshake', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    let alice = createInitiatorSession(aliceId, bob.bundle);
    expect(alice.version).toBe(1);
    expect(equal(alice.remoteIdentityKey, bob.identity.signing.publicKey)).toBe(true);
    expect(alice.pending).not.toBeNull();
    expect(equal(alice.baseKey, alice.pending!.ephemeralPublic)).toBe(true);
    expect(equal(alice.pending!.identityKey, aliceId.signing.publicKey)).toBe(true);
    expect(alice.pending!.signedPreKeyId).toBe(7);
    expect(alice.pending!.oneTimePreKeyId).toBe(101);

    const m1 = send(alice, 'first');
    alice = m1.session;
    const m2 = send(alice, 'second');
    alice = m2.session;
    expect(m1.type).toBe(MessageType.PreKey);
    expect(m2.type).toBe(MessageType.PreKey);

    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    expect(fromUtf8(r1.plaintext)).toBe('first');
    expect(r1.usedOneTimePreKeyId).toBe(101);
    expect(equal(r1.remoteIdentityKey, aliceId.signing.publicKey)).toBe(true);
    expect(equal(r1.session.remoteIdentityKey, aliceId.signing.publicKey)).toBe(true);
    expect(equal(r1.session.baseKey, alice.baseKey)).toBe(true);
    expect(r1.session.pending).toBeNull();
    bob.oneTimePreKeys.delete(r1.usedOneTimePreKeyId);

    const r2 = decryptPreKeyMessage(bob.identity, bob.lookup, m2.body, r1.session);
    expect(fromUtf8(r2.plaintext)).toBe('second');
    expect(r2.usedOneTimePreKeyId).toBe(0);
    let bobSession = r2.session;

    const reply = send(bobSession, 'reply');
    expect(reply.type).toBe(MessageType.Normal);
    bobSession = reply.session;

    const r3 = sessionDecrypt(alice, reply.body);
    expect(fromUtf8(r3.plaintext)).toBe('reply');
    expect(r3.session.pending).toBeNull();
    alice = r3.session;

    const m3 = send(alice, 'third');
    expect(m3.type).toBe(MessageType.Normal);
    expect(fromUtf8(sessionDecrypt(bobSession, m3.body).plaintext)).toBe('third');
  });

  it('encodes the prekey body as 0x01 || IK_A || EK_A || spkId || opkId || ratchet message', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const alice = createInitiatorSession(aliceId, bob.bundle);
    const { body } = send(alice, 'x');
    expect(body[0]).toBe(0x01);
    expect(equal(body.slice(1, 33), aliceId.signing.publicKey)).toBe(true);
    expect(equal(body.slice(33, 65), alice.baseKey)).toBe(true);
    expect(Array.from(body.slice(65, 69))).toEqual([0, 0, 0, 7]);
    expect(Array.from(body.slice(69, 73))).toEqual([0, 0, 0, 101]);
    expect(body[73]).toBe(0x01); // ratchet message version byte
  });

  it('works without a one-time prekey (opkId 0)', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob(false);
    const alice = createInitiatorSession(aliceId, bob.bundle);
    expect(alice.pending!.oneTimePreKeyId).toBe(0);
    const m = send(alice, 'no opk');
    expect(Array.from(m.body.slice(69, 73))).toEqual([0, 0, 0, 0]);
    let asked = false;
    const lookup: PreKeyLookup = {
      signedPreKey: (id) => bob.signedPreKeys.get(id),
      oneTimePreKey: () => {
        asked = true;
        return undefined;
      },
    };
    const r = decryptPreKeyMessage(bob.identity, lookup, m.body);
    expect(fromUtf8(r.plaintext)).toBe('no opk');
    expect(r.usedOneTimePreKeyId).toBe(0);
    expect(asked).toBe(false);
  });

  it('rejects a bundle whose one-time prekey id is 0 (reserved for "none")', () => {
    const bundle = { ...makeBob().bundle, oneTimePreKeyId: 0 };
    expectCode(() => createInitiatorSession(generateIdentityKeyPair(), bundle), 'bad_length');
  });

  it('does not keep the ephemeral private key or our identity private key in the session', () => {
    const aliceId = generateIdentityKeyPair();
    const alice = createInitiatorSession(aliceId, makeBob().bundle);
    const json = serializeSession(alice);
    expect(json).not.toContain(toBase64Url(aliceId.signing.privateKey));
    expect(json).not.toContain(toBase64Url(aliceId.dh.privateKey));
    expect(Object.keys(alice.pending!).sort()).toEqual(
      ['ephemeralPublic', 'identityKey', 'oneTimePreKeyId', 'signedPreKeyId'].sort(),
    );
  });
});

describe('replays of the first message', () => {
  it('throws duplicate_message when replayed against the existing session', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'first');
    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, m1.body, r1.session), 'duplicate_message');
  });

  it('throws unknown_prekey after the one-time prekey was deleted and there is no session', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'first');
    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    bob.oneTimePreKeys.delete(r1.usedOneTimePreKeyId);
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, m1.body), 'unknown_prekey');
  });

  it('throws unknown_prekey for an unknown signed prekey', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'first');
    bob.signedPreKeys.clear();
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, m1.body), 'unknown_prekey');
  });
});

describe('tampering', () => {
  it('rejects a flipped byte in the inner ratchet message, then accepts the genuine message', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'genuine');
    // Last byte (AEAD tag) and a byte of ciphertext just past the 73-byte prekey and 41-byte ratchet headers.
    for (const i of [m1.body.length - 1, 73 + 41 + 2]) {
      expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, flip(m1.body, i)), 'decrypt_failed');
    }
    const r = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    expect(fromUtf8(r.plaintext)).toBe('genuine');
  });

  it('rejects tampering on the existing-session path and leaves that session usable', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    let alice = createInitiatorSession(aliceId, bob.bundle);
    const m1 = send(alice, 'one');
    const m2 = send(m1.session, 'two');
    alice = m2.session;
    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    const before = serializeSession(r1.session);
    expectCode(
      () => decryptPreKeyMessage(bob.identity, bob.lookup, flip(m2.body, m2.body.length - 1), r1.session),
      'decrypt_failed',
    );
    expect(serializeSession(r1.session)).toBe(before);
    expect(fromUtf8(decryptPreKeyMessage(bob.identity, bob.lookup, m2.body, r1.session).plaintext)).toBe('two');
  });

  it('reports no one-time prekey on the existing-session path, even with a rewritten opkId', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'one');
    const m2 = send(m1.session, 'two');
    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    const rewritten = m2.body.slice();
    rewritten.set([0, 0, 0, 102], 69); // another of Bob's one-time prekey ids
    const r2 = decryptPreKeyMessage(bob.identity, bob.lookup, rewritten, r1.session);
    expect(fromUtf8(r2.plaintext)).toBe('two');
    expect(r2.usedOneTimePreKeyId).toBe(0);
  });

  it('rejects a prekey message whose identity key differs from the existing session with the same base key', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const m1 = send(createInitiatorSession(aliceId, bob.bundle), 'one');
    const m2 = send(m1.session, 'two');
    const r1 = decryptPreKeyMessage(bob.identity, bob.lookup, m1.body);
    const forged = m2.body.slice();
    forged.set(generateIdentityKeyPair().signing.publicKey, 1);
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, forged, r1.session), 'decrypt_failed');
  });

  it('builds a new session when the existing session has a different base key', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const first = send(createInitiatorSession(aliceId, bob.bundle), 'old');
    const old = decryptPreKeyMessage(bob.identity, bob.lookup, first.body).session;
    const second = send(createInitiatorSession(aliceId, bob.bundle), 'new');
    const r = decryptPreKeyMessage(bob.identity, bob.lookup, second.body, old);
    expect(fromUtf8(r.plaintext)).toBe('new');
    expect(equal(r.session.baseKey, old.baseKey)).toBe(false);
    expect(equal(r.session.baseKey, second.session.baseKey)).toBe(true);
  });

  it('rejects malformed prekey bodies with CryptoError', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const { body } = send(createInitiatorSession(aliceId, bob.bundle), 'x');
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, flip(body, 0)), 'bad_version');
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, new Uint8Array(0)), 'bad_length');
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, body.slice(0, 72)), 'bad_length');
    expectCode(() => decryptPreKeyMessage(bob.identity, bob.lookup, body.slice(0, 73)), 'bad_length');
  });
});

describe('immutability', () => {
  it('never mutates the input session and leaves it unchanged on failure', () => {
    const { alice, bob } = established();
    const aliceBefore = serializeSession(alice);
    const bobBefore = serializeSession(bob);
    const m = send(alice, 'm');
    expect(serializeSession(alice)).toBe(aliceBefore);
    expectCode(() => sessionDecrypt(bob, flip(m.body, m.body.length - 1)), 'decrypt_failed');
    expect(serializeSession(bob)).toBe(bobBefore);
    const r = sessionDecrypt(bob, m.body);
    expect(fromUtf8(r.plaintext)).toBe('m');
    expect(serializeSession(bob)).toBe(bobBefore);
  });
});

describe('restart mid-conversation', () => {
  it('survives serialization with skipped keys and keeps messaging', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    let alice = createInitiatorSession(aliceId, bob.bundle);
    const sent: Bytes[] = [];
    for (let i = 1; i <= 5; i++) {
      const m = send(alice, `msg${i}`);
      expect(m.type).toBe(MessageType.PreKey);
      alice = m.session;
      sent.push(m.body);
    }
    const r5 = decryptPreKeyMessage(bob.identity, bob.lookup, sent[4]!);
    expect(fromUtf8(r5.plaintext)).toBe('msg5');
    expect(r5.session.ratchet.skipped.length).toBe(4);
    bob.oneTimePreKeys.delete(r5.usedOneTimePreKeyId);

    for (const s of [alice, r5.session]) expect(roundTrip(s)).toEqual(s);
    alice = roundTrip(alice);
    let bobSession = roundTrip(r5.session);

    const r2 = decryptPreKeyMessage(bob.identity, bob.lookup, sent[1]!, bobSession);
    expect(fromUtf8(r2.plaintext)).toBe('msg2');
    bobSession = r2.session;
    expect(bobSession.ratchet.skipped.length).toBe(3);

    for (let round = 0; round < 3; round++) {
      const b = send(bobSession, `bob${round}`);
      expect(b.type).toBe(MessageType.Normal);
      bobSession = roundTrip(b.session);
      const ra = sessionDecrypt(alice, b.body);
      expect(fromUtf8(ra.plaintext)).toBe(`bob${round}`);
      alice = roundTrip(ra.session);
      expect(alice.pending).toBeNull();

      const a = send(alice, `alice${round}`);
      expect(a.type).toBe(MessageType.Normal);
      alice = roundTrip(a.session);
      const rb = sessionDecrypt(bobSession, a.body);
      expect(fromUtf8(rb.plaintext)).toBe(`alice${round}`);
      bobSession = roundTrip(rb.session);
      expect(roundTrip(alice)).toEqual(alice);
      expect(roundTrip(bobSession)).toEqual(bobSession);
    }
  });
});

describe('serialization', () => {
  it('round-trips pending, responder and established sessions', () => {
    const aliceId = generateIdentityKeyPair();
    const bob = makeBob();
    const alice = createInitiatorSession(aliceId, bob.bundle);
    expect(roundTrip(alice)).toEqual(alice);
    const r = decryptPreKeyMessage(bob.identity, bob.lookup, send(alice, 'x').body);
    expect(roundTrip(r.session)).toEqual(r.session);
    const { alice: a, bob: b } = established();
    expect(roundTrip(a)).toEqual(a);
    expect(roundTrip(b)).toEqual(b);
  });

  it('writes version 1 and Bytes as base64url strings', () => {
    const { alice } = established();
    const parsed = JSON.parse(serializeSession(alice)) as Record<string, unknown>;
    expect(parsed.version).toBe(1);
    expect(parsed.remoteIdentityKey).toBe(toBase64Url(alice.remoteIdentityKey));
    const ratchet = parsed.ratchet as Record<string, unknown>;
    expect(ratchet.rootKey).toBe(toBase64Url(alice.ratchet.rootKey));
    expect((ratchet.dhSelf as Record<string, unknown>).privateKey).toBe(toBase64Url(alice.ratchet.dhSelf.privateKey));
  });

  it('throws bad_version on an unknown version', () => {
    const { alice } = established();
    const parsed = JSON.parse(serializeSession(alice)) as Record<string, unknown>;
    for (const v of [2, 0, '1', null]) {
      expectCode(() => deserializeSession(JSON.stringify({ ...parsed, version: v })), 'bad_version');
    }
    const { version: _omit, ...noVersion } = parsed;
    expectCode(() => deserializeSession(JSON.stringify(noVersion)), 'bad_version');
  });

  it('throws bad_length on malformed JSON or wrong field types', () => {
    const aliceId = generateIdentityKeyPair();
    const pendingSession = createInitiatorSession(aliceId, makeBob().bundle);
    const json = serializeSession(pendingSession);
    const base = JSON.parse(json) as Record<string, any>;
    const variants: Array<(o: any) => void> = [
      (o) => (o.remoteIdentityKey = 5),
      (o) => (o.remoteIdentityKey = '!!not base64!!'),
      (o) => (o.baseKey = toBase64Url(new Uint8Array(31))),
      (o) => delete o.ratchet,
      (o) => (o.ratchet = 'x'),
      (o) => (o.ratchet.rootKey = null),
      (o) => (o.ratchet.sendChainKey = 1),
      (o) => (o.ratchet.dhSelf = null),
      (o) => (o.ratchet.dhSelf.privateKey = []),
      (o) => (o.ratchet.ns = -1),
      (o) => (o.ratchet.nr = 1.5),
      (o) => (o.ratchet.pn = '3'),
      (o) => (o.ratchet.skipped = {}),
      (o) => (o.ratchet.skipped = [{ dh: o.ratchet.rootKey, n: 0 }]),
      (o) => (o.ratchet.ad = 7),
      (o) => (o.ratchet.previousRemoteDh = [3]),
      (o) => (o.pending = 'yes'),
      (o) => (o.pending.signedPreKeyId = 2 ** 32),
      (o) => (o.pending.oneTimePreKeyId = undefined),
      (o) => (o.pending.ephemeralPublic = 'AA'),
      (o) => (o.pending.identityKey = {}),
    ];
    for (const mutate of variants) {
      const o = structuredClone(base);
      mutate(o);
      expectCode(() => deserializeSession(JSON.stringify(o)), 'bad_length');
    }
    for (const bad of ['', '{', 'null', '[]', '"session"', '42', json.slice(0, -1)]) {
      expectCode(() => deserializeSession(bad), 'bad_length');
    }
  });
});
