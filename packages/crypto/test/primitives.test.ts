import { describe, expect, it } from 'vitest';
import { concat, fromHex, toHex, utf8 } from '../src/bytes';
import { sodium } from '../src/sodium';
import {
  aeadDecrypt,
  aeadEncrypt,
  argon2id,
  ed25519KeyPairFromSeed,
  hkdf,
  hmacSha256,
  randomBytes,
  sha256,
  sign,
  verify,
  x25519,
  x25519KeyPair,
  x25519PublicFromPrivate,
} from '../src/primitives';

const h = fromHex;

describe('primitives', () => {
  it('SHA-256 "abc"', () =>
    expect(toHex(sha256(utf8('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
  it('HMAC-SHA-256 RFC 4231 case 2', () =>
    expect(toHex(hmacSha256(utf8('Jefe'), utf8('what do ya want for nothing?')))).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    ));
  it('HKDF RFC 5869 case 1', () =>
    expect(
      toHex(hkdf(new Uint8Array(22).fill(0x0b), h('000102030405060708090a0b0c'), h('f0f1f2f3f4f5f6f7f8f9'), 42)),
    ).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'));
  it('X25519 RFC 7748 §6.1', () => {
    const a = h('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    expect(toHex(x25519PublicFromPrivate(a))).toBe('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
    expect(toHex(x25519(a, h('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f')))).toBe(
      '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
    );
  });
  it('X25519 rejects the all-zero (low-order) point', () =>
    expect(() => x25519(x25519KeyPair().privateKey, new Uint8Array(32))).toThrowError(
      expect.objectContaining({ code: 'weak_key' }),
    ));
  it('Ed25519 RFC 8032 test 1', () => {
    const kp = ed25519KeyPairFromSeed(h('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'));
    expect(toHex(kp.publicKey)).toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
    const sig = sign(kp.privateKey, new Uint8Array(0));
    expect(toHex(sig)).toBe(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
    expect(verify(kp.publicKey, new Uint8Array(0), sig)).toBe(true);
    expect(verify(kp.publicKey, utf8('x'), sig)).toBe(false);
  });
  it('verify never throws on malformed input', () => {
    const kp = ed25519KeyPairFromSeed(new Uint8Array(32));
    expect(verify(new Uint8Array(5), utf8('x'), new Uint8Array(64))).toBe(false);
    expect(verify(kp.publicKey, utf8('x'), new Uint8Array(3))).toBe(false);
  });
  it('XChaCha20-Poly1305 draft-irtf-cfrg-xchacha A.3.1', () => {
    // call sodium() directly with the fixed nonce; aeadEncrypt itself always uses a random nonce
    const key = new Uint8Array(32).map((_, i) => 0x80 + i),
      nonce = new Uint8Array(24).map((_, i) => 0x40 + i);
    const pt = utf8(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const ct = sodium().crypto_aead_xchacha20poly1305_ietf_encrypt(pt, h('50515253c0c1c2c3c4c5c6c7'), null, nonce, key);
    expect(toHex(ct.slice(0, 32))).toBe('bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb');
    expect(toHex(ct.slice(-16))).toBe('c0875924c1c7987947deafd8780acf49');
    // and our wrapper opens the same box when given nonce||ct
    expect(aeadDecrypt(key, concat(nonce, ct), h('50515253c0c1c2c3c4c5c6c7'))).toEqual(pt);
  });
  it('aead round-trips', () => {
    const k = randomBytes(32);
    expect(aeadDecrypt(k, aeadEncrypt(k, utf8('hi'), utf8('ad')), utf8('ad'))).toEqual(utf8('hi'));
  });
  it('aeadDecrypt rejects wrong AD, flipped bit, and short input', () => {
    const k = randomBytes(32),
      box = aeadEncrypt(k, utf8('hi'), utf8('ad'));
    const flipped = box.slice();
    flipped[30]! ^= 1;
    for (const [b, ad] of [
      [box, utf8('AD')],
      [flipped, utf8('ad')],
      [box.slice(0, 39), utf8('ad')],
    ] as const)
      expect(() => aeadDecrypt(k, b, ad)).toThrowError(expect.objectContaining({ code: 'decrypt_failed' }));
  });
  it('argon2id is deterministic and salt-sensitive', () => {
    const a = argon2id(utf8('pw'), new Uint8Array(16), 3, 8 * 1024 * 1024, 32);
    expect(argon2id(utf8('pw'), new Uint8Array(16), 3, 8 * 1024 * 1024, 32)).toEqual(a);
    expect(argon2id(utf8('pw'), new Uint8Array(16).fill(1), 3, 8 * 1024 * 1024, 32)).not.toEqual(a);
  });
});
