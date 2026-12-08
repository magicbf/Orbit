import { describe, expect, it } from 'vitest';
import {
  CryptoError,
  ed25519KeyPair,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  identityDhPublic,
  identityFromPrivateKey,
  verifyPreKeyBundle,
  x25519KeyPair,
  type PreKeyBundle,
} from '../src/index';

function bundleFor(identity = generateIdentityKeyPair(), id = 7): PreKeyBundle {
  const spk = generateSignedPreKey(identity, id);
  return {
    identityKey: identity.signing.publicKey,
    signedPreKeyId: spk.id,
    signedPreKey: spk.keyPair.publicKey,
    signedPreKeySignature: spk.signature,
  };
}

function codeOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof CryptoError ? e.code : 'non-CryptoError';
  }
  return undefined;
}

describe('identity keys', () => {
  it('has 32-byte public and 64-byte private signing key', () => {
    const id = generateIdentityKeyPair();
    expect(id.signing.publicKey.length).toBe(32);
    expect(id.signing.privateKey.length).toBe(64);
    expect(id.dh.publicKey.length).toBe(32);
    expect(id.dh.privateKey.length).toBe(32);
  });

  it('identityFromPrivateKey reproduces both key pairs', () => {
    const id = generateIdentityKeyPair();
    const again = identityFromPrivateKey(id.signing.privateKey);
    expect(again).toEqual(id);
  });

  it('identityFromPrivateKey rejects bad length and mismatched halves', () => {
    const id = generateIdentityKeyPair();
    expect(codeOf(() => identityFromPrivateKey(new Uint8Array(32)))).toBe('bad_length');
    const bad = id.signing.privateKey.slice();
    bad[63] = (bad[63] ?? 0) ^ 1;
    expect(codeOf(() => identityFromPrivateKey(bad))).toBe('weak_key');
  });

  it('identityDhPublic matches dh public key', () => {
    const id = generateIdentityKeyPair();
    expect(identityDhPublic(id.signing.publicKey)).toEqual(id.dh.publicKey);
  });

  it('identityDhPublic rejects bad input with CryptoError', () => {
    expect(codeOf(() => identityDhPublic(new Uint8Array(31)))).toBe('bad_length');
    expect(codeOf(() => identityDhPublic(new Uint8Array(32).fill(0xff)))).toBe('weak_key');
  });
});

describe('prekeys and bundles', () => {
  it('a valid bundle verifies', () => {
    expect(() => verifyPreKeyBundle(bundleFor())).not.toThrow();
  });

  it('a bundle with a one-time prekey verifies', () => {
    const otk = generateOneTimePreKeys(1, 1)[0]!;
    const b = { ...bundleFor(), oneTimePreKeyId: otk.id, oneTimePreKey: otk.keyPair.publicKey };
    expect(() => verifyPreKeyBundle(b)).not.toThrow();
  });

  it('fails with bad_signature when signedPreKey is swapped', () => {
    const b = { ...bundleFor(), signedPreKey: x25519KeyPair().publicKey };
    expect(codeOf(() => verifyPreKeyBundle(b))).toBe('bad_signature');
  });

  it('fails with bad_signature when signedPreKeyId changes', () => {
    const b = bundleFor();
    expect(codeOf(() => verifyPreKeyBundle({ ...b, signedPreKeyId: b.signedPreKeyId + 1 }))).toBe('bad_signature');
  });

  it('fails with bad_signature when signed by a different identity', () => {
    const b = { ...bundleFor(), identityKey: ed25519KeyPair().publicKey };
    expect(codeOf(() => verifyPreKeyBundle(b))).toBe('bad_signature');
  });

  it('fails with bad_length on wrong key sizes and inconsistent one-time fields', () => {
    const b = bundleFor();
    expect(codeOf(() => verifyPreKeyBundle({ ...b, identityKey: new Uint8Array(31) }))).toBe('bad_length');
    expect(codeOf(() => verifyPreKeyBundle({ ...b, signedPreKey: new Uint8Array(33) }))).toBe('bad_length');
    expect(codeOf(() => verifyPreKeyBundle({ ...b, signedPreKeySignature: new Uint8Array(63) }))).toBe('bad_length');
    expect(codeOf(() => verifyPreKeyBundle({ ...b, oneTimePreKeyId: 1 }))).toBe('bad_length');
    expect(codeOf(() => verifyPreKeyBundle({ ...b, oneTimePreKey: new Uint8Array(32) }))).toBe('bad_length');
    expect(codeOf(() => verifyPreKeyBundle({ ...b, oneTimePreKeyId: 1, oneTimePreKey: new Uint8Array(31) }))).toBe('bad_length');
  });

  it('signed prekey records id and createdAt', () => {
    const spk = generateSignedPreKey(generateIdentityKeyPair(), 3, 1234);
    expect(spk.id).toBe(3);
    expect(spk.createdAt).toBe(1234);
    expect(spk.signature.length).toBe(64);
  });

  it('generateOneTimePreKeys produces sequential ids', () => {
    expect(generateOneTimePreKeys(5, 3).map((k) => k.id)).toEqual([5, 6, 7]);
  });

  it('generateOneTimePreKeys rejects ids below 1 and bad counts', () => {
    expect(() => generateOneTimePreKeys(0, 1)).toThrow();
    expect(codeOf(() => generateOneTimePreKeys(0, 1))).toBe('bad_length');
    expect(codeOf(() => generateOneTimePreKeys(1, -1))).toBe('bad_length');
  });
});
