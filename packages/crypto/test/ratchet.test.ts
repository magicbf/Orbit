import { describe, expect, it } from 'vitest';
import {
  aeadDecrypt,
  concat,
  CryptoError,
  equal,
  fromUtf8,
  hkdf,
  hmacSha256,
  initRatchetAsInitiator,
  initRatchetAsResponder,
  kdfChain,
  MAX_SKIP,
  MAX_STORED_SKIPPED,
  randomBytes,
  ratchetDecrypt,
  ratchetEncrypt,
  toHex,
  u32be,
  utf8,
  x25519,
  x25519KeyPair,
  type Bytes,
  type CryptoErrorCode,
  type RatchetState,
} from '../src/index';

const HEADER_LEN = 41;

function pair() {
  const secret = randomBytes(32);
  const bobSpk = x25519KeyPair();
  const ad = randomBytes(64);
  return {
    alice: initRatchetAsInitiator(secret, bobSpk.publicKey, ad),
    bob: initRatchetAsResponder(secret, bobSpk, ad),
    secret,
    bobSpk,
    ad,
  };
}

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

/** Encrypts `count` messages, returning the advanced state and the messages in order. */
function sendMany(state: RatchetState, count: number, prefix: string): { state: RatchetState; messages: Bytes[] } {
  const messages: Bytes[] = [];
  let s = state;
  for (let i = 0; i < count; i++) {
    const r = ratchetEncrypt(s, utf8(`${prefix}${i}`));
    s = r.state;
    messages.push(r.message);
  }
  return { state: s, messages };
}

function open(state: RatchetState, message: Bytes): { state: RatchetState; text: string } {
  const r = ratchetDecrypt(state, message);
  return { state: r.state, text: fromUtf8(r.plaintext) };
}

function headerDh(message: Bytes): Bytes {
  return message.slice(1, 33);
}

describe('ratchet', () => {
  it('ping-pong 20 rounds with fresh DH each turn', () => {
    let { alice, bob } = pair();
    const seenDh = new Set<string>();
    for (let round = 0; round < 20; round++) {
      const aliceSends = round % 2 === 0;
      let sender = aliceSends ? alice : bob;
      let receiver = aliceSends ? bob : alice;
      const turnDh: string[] = [];
      for (let k = 0; k < 2; k++) {
        const text = `round ${round} msg ${k}`;
        const enc = ratchetEncrypt(sender, utf8(text));
        sender = enc.state;
        expect(enc.message[0]).toBe(0x01);
        turnDh.push(toHex(headerDh(enc.message)));
        const dec = open(receiver, enc.message);
        receiver = dec.state;
        expect(dec.text).toBe(text);
      }
      // Both messages of one turn share the sender's ratchet key, and that key is new this turn.
      expect(turnDh[0]).toBe(turnDh[1]);
      expect(seenDh.has(turnDh[0]!)).toBe(false);
      seenDh.add(turnDh[0]!);
      if (aliceSends) {
        alice = sender;
        bob = receiver;
      } else {
        bob = sender;
        alice = receiver;
      }
    }
    expect(seenDh.size).toBe(20);
  });

  it('out-of-order within a chain and across a DH step', () => {
    let { alice, bob } = pair();
    const a = sendMany(alice, 3, 'a');
    alice = a.state;
    const [a1, a2, a3] = a.messages as [Bytes, Bytes, Bytes];

    let r = open(bob, a3);
    bob = r.state;
    expect(r.text).toBe('a2');
    expect(bob.skipped).toHaveLength(2);

    const b1 = ratchetEncrypt(bob, utf8('b1'));
    bob = b1.state;
    r = open(alice, b1.message);
    alice = r.state;
    expect(r.text).toBe('b1');

    const a4 = ratchetEncrypt(alice, utf8('a4'));
    alice = a4.state;
    expect(equal(headerDh(a4.message), headerDh(a1))).toBe(false);

    r = open(bob, a1);
    bob = r.state;
    expect(r.text).toBe('a0');
    r = open(bob, a4.message);
    bob = r.state;
    expect(r.text).toBe('a4');
    r = open(bob, a2);
    bob = r.state;
    expect(r.text).toBe('a1');
    expect(bob.skipped).toHaveLength(0);
  });

  it('skips keys of the old chain up to header.pn during a DH step', () => {
    let { alice, bob } = pair();
    // Alice's first chain: c0..c2; Bob only gets c0 before Alice moves to a new chain.
    const c = sendMany(alice, 3, 'c');
    alice = c.state;
    bob = open(bob, c.messages[0]!).state;
    const reply = ratchetEncrypt(bob, utf8('y'));
    bob = reply.state;
    alice = open(alice, reply.message).state;
    const d = ratchetEncrypt(alice, utf8('d'));
    expect(equal(headerDh(d.message), headerDh(c.messages[0]!))).toBe(false);
    const r = open(bob, d.message);
    bob = r.state;
    expect(r.text).toBe('d');
    // c1 and c2 were skipped via header.pn = 3.
    expect(bob.skipped).toHaveLength(2);
    for (const i of [2, 1]) {
      const rr = open(bob, c.messages[i]!);
      bob = rr.state;
      expect(rr.text).toBe(`c${i}`);
    }
    expect(bob.skipped).toHaveLength(0);
  });

  it('rejects a gap larger than MAX_SKIP', () => {
    expect(MAX_SKIP).toBe(1000);
    const { alice, bob } = pair();
    const a = sendMany(alice, MAX_SKIP + 2, 'm');
    const last = a.messages[MAX_SKIP + 1]!;
    expectCode(() => ratchetDecrypt(bob, last), 'too_many_skipped');
    // Exactly MAX_SKIP skipped keys is allowed.
    const r = ratchetDecrypt(bob, a.messages[MAX_SKIP]!);
    expect(fromUtf8(r.plaintext)).toBe(`m${MAX_SKIP}`);
    expect(r.state.skipped).toHaveLength(MAX_SKIP);
    // The rejected attempt left bob untouched: message #1 still decrypts from the original state.
    expect(fromUtf8(ratchetDecrypt(bob, a.messages[1]!).plaintext)).toBe('m1');
  });

  it('rejects a too-large gap in the current chain and in the old chain via pn', () => {
    let { alice, bob } = pair();
    const a = sendMany(alice, MAX_SKIP + 3, 'm');
    alice = a.state;
    bob = open(bob, a.messages[0]!).state;
    // Current chain: nr = 1, n = MAX_SKIP + 2 → gap of MAX_SKIP + 1.
    expectCode(() => ratchetDecrypt(bob, a.messages[MAX_SKIP + 2]!), 'too_many_skipped');
    // Old chain via pn: Alice's next chain announces pn = MAX_SKIP + 3 while bob has nr = 1.
    const reply = ratchetEncrypt(bob, utf8('r'));
    bob = reply.state;
    alice = open(alice, reply.message).state;
    const next = ratchetEncrypt(alice, utf8('n'));
    expectCode(() => ratchetDecrypt(bob, next.message), 'too_many_skipped');
  });

  it('caps stored skipped keys at MAX_STORED_SKIPPED', () => {
    expect(MAX_STORED_SKIPPED).toBe(2000);
    let { alice, bob } = pair();
    const chains: Bytes[][] = [];
    for (let step = 0; step < 3; step++) {
      const a = sendMany(alice, 901, `s${step}-`);
      alice = a.state;
      chains.push(a.messages);
      const r = open(bob, a.messages[900]!);
      bob = r.state;
      expect(r.text).toBe(`s${step}-900`);
      expect(bob.skipped.length).toBeLessThanOrEqual(MAX_STORED_SKIPPED);
      const reply = ratchetEncrypt(bob, utf8('ack'));
      bob = reply.state;
      alice = open(alice, reply.message).state;
    }
    expect(bob.skipped).toHaveLength(MAX_STORED_SKIPPED);
    // The oldest 700 keys (from the first chain) were dropped; the newest are still usable.
    expectCode(() => ratchetDecrypt(bob, chains[0]![0]!), 'duplicate_message');
    expect(fromUtf8(ratchetDecrypt(bob, chains[0]![700]!).plaintext)).toBe('s0-700');
    expect(fromUtf8(ratchetDecrypt(bob, chains[2]![899]!).plaintext)).toBe('s2-899');
  });

  it('rejects a replayed message as duplicate', () => {
    let { alice, bob } = pair();
    const a = sendMany(alice, 2, 'm');
    alice = a.state;
    bob = open(bob, a.messages[0]!).state;
    expectCode(() => ratchetDecrypt(bob, a.messages[0]!), 'duplicate_message');
    // A replay of a used skipped key is also a duplicate.
    const later = ratchetEncrypt(alice, utf8('m2'));
    alice = later.state;
    bob = open(bob, later.message).state;
    bob = open(bob, a.messages[1]!).state;
    expectCode(() => ratchetDecrypt(bob, a.messages[1]!), 'duplicate_message');
  });

  it('rejects a replay from a previous chain as duplicate', () => {
    let { alice, bob } = pair();
    const m = ratchetEncrypt(alice, utf8('old'));
    alice = m.state;
    bob = open(bob, m.message).state;
    const reply = ratchetEncrypt(bob, utf8('r'));
    bob = reply.state;
    alice = open(alice, reply.message).state;
    const n = ratchetEncrypt(alice, utf8('new'));
    bob = open(bob, n.message).state;
    expect(bob.previousRemoteDh).toHaveLength(1);
    expectCode(() => ratchetDecrypt(bob, m.message), 'duplicate_message');
    expectCode(() => ratchetDecrypt(alice, reply.message), 'duplicate_message');
  });

  it('tamper leaves state unchanged', () => {
    let { alice, bob } = pair();
    const m1 = ratchetEncrypt(alice, utf8('m1'));
    alice = m1.state;
    bob = open(bob, m1.message).state;
    const reply = ratchetEncrypt(bob, utf8('r'));
    bob = reply.state;
    alice = open(alice, reply.message).state;
    // m2 starts a new chain, so decrypting it performs a DH ratchet step.
    const m2 = ratchetEncrypt(alice, utf8('m2')).message;

    const body = m2.slice();
    body[HEADER_LEN + 30]! ^= 0x01;
    expectCode(() => ratchetDecrypt(bob, body), 'decrypt_failed');

    const header = m2.slice();
    header[HEADER_LEN - 1]! ^= 0x01; // n: 0 → 1, still authenticated as AD
    expectCode(() => ratchetDecrypt(bob, header), 'decrypt_failed');

    const dh = m2.slice();
    dh[5]! ^= 0x01; // a different (unknown) ratchet key
    expectCode(() => ratchetDecrypt(bob, dh), 'decrypt_failed');

    const weak = m2.slice();
    weak.fill(0, 1, 33); // all-zero (low-order) ratchet key
    expectCode(() => ratchetDecrypt(bob, weak), 'weak_key');

    expect(fromUtf8(ratchetDecrypt(bob, m2).plaintext)).toBe('m2');
  });

  it('rejects unknown version byte', () => {
    const { alice, bob } = pair();
    const m = ratchetEncrypt(alice, utf8('hi')).message;
    const bad = m.slice();
    bad[0] = 0x02;
    expectCode(() => ratchetDecrypt(bob, bad), 'bad_version');
    expectCode(() => ratchetDecrypt(bob, Uint8Array.of(0x02)), 'bad_version');
    expect(fromUtf8(ratchetDecrypt(bob, m).plaintext)).toBe('hi');
  });

  it('rejects messages shorter than a header', () => {
    const { alice, bob } = pair();
    const m = ratchetEncrypt(alice, utf8('hi')).message;
    expectCode(() => ratchetDecrypt(bob, new Uint8Array(0)), 'bad_length');
    expectCode(() => ratchetDecrypt(bob, m.slice(0, HEADER_LEN - 1)), 'bad_length');
    expectCode(() => ratchetDecrypt(bob, m.slice(0, HEADER_LEN)), 'decrypt_failed');
  });

  it('initiator rejects a header claiming the signed prekey before any reply', () => {
    const { alice, bob, bobSpk } = pair();
    const first = ratchetEncrypt(alice, utf8('hi'));
    const reply = ratchetEncrypt(ratchetDecrypt(bob, first.message).state, utf8('r')).message;
    const forged = reply.slice();
    forged.set(bobSpk.publicKey, 1);
    expectCode(() => ratchetDecrypt(first.state, forged), 'decrypt_failed');
    expect(fromUtf8(ratchetDecrypt(first.state, reply).plaintext)).toBe('r');
  });

  it('responder cannot send before receiving', () => {
    const { bob } = pair();
    expectCode(() => ratchetEncrypt(bob, utf8('too early')), 'not_initialized');
  });

  it('rejects wrong-length init inputs', () => {
    const secret = randomBytes(32);
    const spk = x25519KeyPair();
    const ad = randomBytes(64);
    expectCode(() => initRatchetAsInitiator(secret.slice(0, 31), spk.publicKey, ad), 'bad_length');
    expectCode(() => initRatchetAsInitiator(secret, spk.publicKey.slice(0, 31), ad), 'bad_length');
    expectCode(() => initRatchetAsResponder(secret.slice(0, 31), spk, ad), 'bad_length');
    expectCode(
      () => initRatchetAsResponder(secret, { publicKey: spk.publicKey, privateKey: spk.privateKey.slice(1) }, ad),
      'bad_length',
    );
  });

  it('does not mutate the input state', () => {
    let { alice, bob } = pair();
    const a = sendMany(alice, 3, 'm');
    alice = a.state;
    bob = open(bob, a.messages[2]!).state; // stores two skipped keys

    const aliceSnap = structuredClone(alice);
    ratchetEncrypt(alice, utf8('x'));
    expect(alice).toEqual(aliceSnap);

    const bobSnap = structuredClone(bob);
    ratchetDecrypt(bob, a.messages[0]!); // consumes a skipped key in the clone
    const reply = ratchetEncrypt(bob, utf8('r')); // advances the send chain in the clone
    expect(bob).toEqual(bobSnap);

    const aliceSnap2 = structuredClone(alice);
    ratchetDecrypt(alice, reply.message); // DH ratchet step in the clone
    expect(alice).toEqual(aliceSnap2);
    expect(ratchetDecrypt(alice, reply.message).state.dhSelf.publicKey).not.toEqual(alice.dhSelf.publicKey);
  });

  it('follows the specified KDFs, header layout and AD', () => {
    const { alice, secret, bobSpk, ad } = pair();
    const dh = x25519(alice.dhSelf.privateKey, bobSpk.publicKey);
    const rk = hkdf(dh, secret, 'Orbit_Ratchet_v1', 64);
    expect(equal(alice.rootKey, rk.slice(0, 32))).toBe(true);
    expect(equal(alice.sendChainKey!, rk.slice(32))).toBe(true);
    expect(alice.recvChainKey).toBeNull();
    expect([alice.ns, alice.nr, alice.pn]).toEqual([0, 0, 0]);

    const ck = alice.sendChainKey!;
    const { mk, nextCk } = kdfChain(ck);
    expect(equal(mk, hmacSha256(ck, Uint8Array.of(0x01)))).toBe(true);
    expect(equal(nextCk, hmacSha256(ck, Uint8Array.of(0x02)))).toBe(true);

    const { message, state } = ratchetEncrypt(alice, utf8('kat'));
    const header = message.slice(0, HEADER_LEN);
    expect(equal(header, concat(Uint8Array.of(0x01), alice.dhSelf.publicKey, u32be(0), u32be(0)))).toBe(true);
    const key = hkdf(mk, new Uint8Array(0), 'Orbit_MessageKeys_v1', 32);
    expect(fromUtf8(aeadDecrypt(key, message.slice(HEADER_LEN), concat(ad, header)))).toBe('kat');
    expect(equal(state.sendChainKey!, nextCk)).toBe(true);
    expect(state.ns).toBe(1);
  });

  it('initialises the responder as specified', () => {
    const { bob, secret, bobSpk } = pair();
    expect(equal(bob.rootKey, secret)).toBe(true);
    expect(bob.sendChainKey).toBeNull();
    expect(bob.recvChainKey).toBeNull();
    expect(bob.dhRemote).toBeNull();
    expect(equal(bob.dhSelf.publicKey, bobSpk.publicKey)).toBe(true);
    expect(bob.skipped).toEqual([]);
    expect(bob.previousRemoteDh).toEqual([]);
  });
});
