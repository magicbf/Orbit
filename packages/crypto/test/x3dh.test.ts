import { describe, expect, it } from 'vitest';
import {
  concat,
  CryptoError,
  equal,
  generateIdentityKeyPair,
  generateOneTimePreKeys,
  generateSignedPreKey,
  hkdf,
  identityDhPublic,
  x25519,
  x3dhInitiate,
  x3dhRespond,
  type PreKeyBundle,
} from '../src/index';

function setup(withOtk: boolean) {
  const alice = generateIdentityKeyPair();
  const bob = generateIdentityKeyPair();
  const spk = generateSignedPreKey(bob, 3);
  const otk = generateOneTimePreKeys(9, 1)[0]!;
  const bundle: PreKeyBundle = {
    identityKey: bob.signing.publicKey,
    signedPreKeyId: spk.id,
    signedPreKey: spk.keyPair.publicKey,
    signedPreKeySignature: spk.signature,
    ...(withOtk ? { oneTimePreKeyId: otk.id, oneTimePreKey: otk.keyPair.publicKey } : {}),
  };
  return { alice, bob, spk, otk, bundle };
}

describe('x3dh', () => {
  for (const withOtk of [true, false]) {
    it(`initiator and responder agree (one-time prekey: ${withOtk})`, () => {
      const { alice, bob, spk, otk, bundle } = setup(withOtk);
      const init = x3dhInitiate(alice, bundle);
      expect(init.signedPreKeyId).toBe(3);
      expect(init.oneTimePreKeyId).toBe(withOtk ? 9 : undefined);
      expect(init.sharedSecret).toHaveLength(32);
      const resp = x3dhRespond(
        bob,
        spk.keyPair,
        withOtk ? otk.keyPair : undefined,
        alice.signing.publicKey,
        init.ephemeralPublic,
      );
      expect(equal(resp.sharedSecret, init.sharedSecret)).toBe(true);
      expect(equal(resp.associatedData, init.associatedData)).toBe(true);
      expect(equal(init.associatedData, concat(alice.signing.publicKey, bob.signing.publicKey))).toBe(true);
    });

    it(`matches an independent hand computation (one-time prekey: ${withOtk})`, () => {
      const { alice, bob, spk, otk, bundle } = setup(withOtk);
      const init = x3dhInitiate(alice, bundle);
      const dh1 = x25519(alice.dh.privateKey, spk.keyPair.publicKey);
      // EK_A's private key is discarded, so compute DH2..DH4 from the responder side (DH is symmetric).
      const dh2 = x25519(bob.dh.privateKey, init.ephemeralPublic);
      const dh3 = x25519(spk.keyPair.privateKey, init.ephemeralPublic);
      const parts = [new Uint8Array(32).fill(0xff), dh1, dh2, dh3];
      if (withOtk) parts.push(x25519(otk.keyPair.privateKey, init.ephemeralPublic));
      const expected = hkdf(concat(...parts), new Uint8Array(32), 'Orbit_X3DH_v1', 32);
      expect(equal(init.sharedSecret, expected)).toBe(true);
      expect(equal(identityDhPublic(bob.signing.publicKey), bob.dh.publicKey)).toBe(true);
    });
  }

  it('wrong one-time prekey yields a different secret', () => {
    const { alice, bob, spk, bundle } = setup(true);
    const init = x3dhInitiate(alice, bundle);
    const other = generateOneTimePreKeys(10, 1)[0]!;
    const resp = x3dhRespond(bob, spk.keyPair, other.keyPair, alice.signing.publicKey, init.ephemeralPublic);
    expect(equal(resp.sharedSecret, init.sharedSecret)).toBe(false);
  });

  it('wrong signed prekey yields a different secret', () => {
    const { alice, bob, otk, bundle } = setup(true);
    const init = x3dhInitiate(alice, bundle);
    const wrong = generateSignedPreKey(bob, 4);
    const resp = x3dhRespond(bob, wrong.keyPair, otk.keyPair, alice.signing.publicKey, init.ephemeralPublic);
    expect(equal(resp.sharedSecret, init.sharedSecret)).toBe(false);
  });

  it('rejects a bundle with a bad signature', () => {
    const { alice, bundle } = setup(false);
    const bad = { ...bundle, signedPreKeySignature: bundle.signedPreKeySignature.slice() };
    bad.signedPreKeySignature.set([bundle.signedPreKeySignature.at(0)! ^ 1], 0);
    expect(() => x3dhInitiate(alice, bad)).toThrow(CryptoError);
    try {
      x3dhInitiate(alice, bad);
    } catch (e) {
      expect((e as CryptoError).code).toBe('bad_signature');
    }
  });

  it('rejects wrong-length responder inputs with bad_length', () => {
    const { alice, bob, spk, bundle } = setup(false);
    const init = x3dhInitiate(alice, bundle);
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as CryptoError).code;
      }
      return undefined;
    };
    expect(code(() => x3dhRespond(bob, spk.keyPair, undefined, new Uint8Array(31), init.ephemeralPublic))).toBe('bad_length');
    expect(code(() => x3dhRespond(bob, spk.keyPair, undefined, alice.signing.publicKey, new Uint8Array(33)))).toBe('bad_length');
  });
});
