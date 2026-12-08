import { describe, expect, it } from 'vitest';
import {
  concat,
  CryptoError,
  equal,
  generateIdentityKeyPair,
  identityDhPublic,
  openSeal,
  openSealedSender,
  randomBytes,
  seal,
  sealSender,
  utf8,
  x25519KeyPair,
  type SealedSenderContent,
} from '../src/index';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof CryptoError ? e.code : `non-CryptoError: ${String(e)}`;
  }
  return undefined;
}

function contains(hay: Uint8Array, needle: Uint8Array): boolean {
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (equal(hay.subarray(i, i + needle.length), needle)) return true;
  }
  return false;
}

const content: SealedSenderContent = {
  senderUsername: 'alice_wonderland',
  senderDeviceId: 7,
  type: 2,
  body: randomBytes(100),
};

describe('seal / openSeal', () => {
  it('round-trips', () => {
    const r = x25519KeyPair();
    const pt = randomBytes(50);
    const box = seal(r.publicKey, pt, 'device_link');
    expect(box[0]).toBe(1);
    expect(equal(openSeal(r, box, 'device_link'), pt)).toBe(true);
  });

  it('gives different bytes for the same key twice', () => {
    const r = x25519KeyPair();
    const pt = randomBytes(20);
    expect(equal(seal(r.publicKey, pt, 'c'), seal(r.publicKey, pt, 'c'))).toBe(false);
  });

  it('rejects a different context or recipient', () => {
    const r = x25519KeyPair();
    const box = seal(r.publicKey, randomBytes(20), 'a');
    expect(codeOf(() => openSeal(r, box, 'b'))).toBe('decrypt_failed');
    expect(codeOf(() => openSeal(x25519KeyPair(), box, 'a'))).toBe('decrypt_failed');
  });

  it('rejects tampering and truncation as decrypt_failed', () => {
    const r = x25519KeyPair();
    const box = seal(r.publicKey, randomBytes(20), 'a');
    const bad = box.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
    expect(codeOf(() => openSeal(r, bad, 'a'))).toBe('decrypt_failed');
    for (const n of [0, 1, 20, 33, 72]) {
      expect(codeOf(() => openSeal(r, box.slice(0, n), 'a'))).toBe('decrypt_failed');
    }
  });

  it('rejects a bad version', () => {
    const r = x25519KeyPair();
    const box = seal(r.publicKey, randomBytes(20), 'a');
    box[0] = 2;
    expect(codeOf(() => openSeal(r, box, 'a'))).toBe('bad_version');
  });

  it('surfaces a low-order ephemeral key as decrypt_failed', () => {
    const r = x25519KeyPair();
    const box = seal(r.publicKey, randomBytes(20), 'a');
    const weak = concat(Uint8Array.of(1), new Uint8Array(32), box.slice(33));
    expect(codeOf(() => openSeal(r, weak, 'a'))).toBe('decrypt_failed');
  });

  it('rejects wrong-length keys with bad_length', () => {
    expect(codeOf(() => seal(new Uint8Array(31), randomBytes(1), 'a'))).toBe('bad_length');
    const r = x25519KeyPair();
    const box = seal(r.publicKey, randomBytes(1), 'a');
    expect(
      codeOf(() => openSeal({ publicKey: r.publicKey, privateKey: new Uint8Array(5) }, box, 'a')),
    ).toBe('bad_length');
  });
});

describe('sealed sender', () => {
  it('round-trips all fields', () => {
    const bob = generateIdentityKeyPair();
    const env = sealSender(bob.signing.publicKey, content);
    const out = openSealedSender(bob, env);
    expect(out.senderUsername).toBe(content.senderUsername);
    expect(out.senderDeviceId).toBe(7);
    expect(out.type).toBe(2);
    expect(equal(out.body, content.body)).toBe(true);
  });

  it('round-trips non-ASCII usernames and empty body', () => {
    const bob = generateIdentityKeyPair();
    const c: SealedSenderContent = { senderUsername: 'zoë_日本', senderDeviceId: 0xffffffff, type: 3, body: new Uint8Array(0) };
    const out = openSealedSender(bob, sealSender(bob.signing.publicKey, c));
    expect(out.senderUsername).toBe('zoë_日本');
    expect(out.senderDeviceId).toBe(0xffffffff);
    expect(out.body.length).toBe(0);
  });

  it('does not contain the sender username in the envelope', () => {
    const bob = generateIdentityKeyPair();
    const env = sealSender(bob.signing.publicKey, content);
    expect(contains(env, utf8(content.senderUsername))).toBe(false);
  });

  it('fails to open with another identity', () => {
    const bob = generateIdentityKeyPair();
    const env = sealSender(bob.signing.publicKey, content);
    expect(codeOf(() => openSealedSender(generateIdentityKeyPair(), env))).toBe('decrypt_failed');
  });

  it('fails with a different context', () => {
    const bob = generateIdentityKeyPair();
    const env = seal(identityDhPublic(bob.signing.publicKey), randomBytes(60), 'other');
    expect(codeOf(() => openSealedSender(bob, env))).toBe('decrypt_failed');
  });

  it('rejects truncated envelopes', () => {
    const bob = generateIdentityKeyPair();
    const env = sealSender(bob.signing.publicKey, content);
    for (const n of [0, 10, 40, 72, env.length - 1]) {
      const code = codeOf(() => openSealedSender(bob, env.slice(0, n)));
      expect(['decrypt_failed', 'bad_length']).toContain(code);
    }
  });

  it('validates content on seal', () => {
    const bob = generateIdentityKeyPair();
    const pk = bob.signing.publicKey;
    const t = (c: Partial<SealedSenderContent>) => codeOf(() => sealSender(pk, { ...content, ...c }));
    expect(t({ senderUsername: '' })).toBe('bad_length');
    expect(t({ senderUsername: 'a'.repeat(256) })).toBe('bad_length');
    expect(t({ senderDeviceId: -1 })).toBe('bad_length');
    expect(t({ senderDeviceId: 2 ** 32 })).toBe('bad_length');
    expect(t({ type: 4 as never })).toBe('bad_length');
    expect(t({ type: 0 as never })).toBe('bad_length');
    expect(codeOf(() => sealSender(new Uint8Array(3), content))).toBe('bad_length');
    expect(t({ senderUsername: 'ab\ud800c' })).toBe('bad_length'); // lone surrogate
    expect(t({ senderUsername: 'a'.repeat(255) })).toBeUndefined();
  });

  it('strictly parses inner content after a valid AEAD', () => {
    const bob = generateIdentityKeyPair();
    const R = identityDhPublic(bob.signing.publicKey);
    const open = (inner: Uint8Array) => codeOf(() => openSealedSender(bob, seal(R, inner, 'sealed_sender')));
    const good = (type: number, ver = 1) =>
      concat(Uint8Array.of(ver, 1, 0x61, 0, 0, 0, 1, type), randomBytes(3));
    expect(open(good(1))).toBeUndefined();
    expect(open(good(0))).toBe('bad_version');
    expect(open(good(4))).toBe('bad_version');
    expect(open(good(1, 2))).toBe('bad_version');
    expect(open(Uint8Array.of(1, 0, 0, 0, 0, 1, 1))).toBe('bad_length'); // empty username
    expect(open(Uint8Array.of(1, 5, 0x61))).toBe('bad_length'); // short read
    expect(open(new Uint8Array(0))).toBe('bad_length');
    // invalid UTF-8 in the username (lone 0xFF) must not be rewritten to U+FFFD
    expect(open(concat(Uint8Array.of(1, 1, 0xff, 0, 0, 0, 1, 1), randomBytes(3)))).toBe('bad_length');
    expect(open(concat(Uint8Array.of(1, 2, 0xc3, 0x28, 0, 0, 0, 1, 1), randomBytes(3)))).toBe('bad_length');
  });
});
