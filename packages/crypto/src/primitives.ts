import { concat, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { sodium } from './sodium';

export interface KeyPair {
  publicKey: Bytes;
  privateKey: Bytes;
}

const NONCE_LEN = 24;
const TAG_LEN = 16;
const HASH_LEN = 32;

function isAllZero(b: Bytes): boolean {
  let acc = 0;
  for (const x of b) acc |= x;
  return acc === 0;
}

export function randomBytes(n: number): Bytes {
  return sodium().randombytes_buf(n);
}

export function sha256(data: Bytes): Bytes {
  return sodium().crypto_hash_sha256(data);
}

export function sha512(data: Bytes): Bytes {
  return sodium().crypto_hash_sha512(data);
}

/** HMAC-SHA-256 with a key of any length. */
export function hmacSha256(key: Bytes, data: Bytes): Bytes {
  const s = sodium();
  const state = s.crypto_auth_hmacsha256_init(key);
  s.crypto_auth_hmacsha256_update(state, data);
  return s.crypto_auth_hmacsha256_final(state);
}

/** RFC 5869 HKDF over HMAC-SHA-256. An empty salt means 32 zero bytes. */
export function hkdf(ikm: Bytes, salt: Bytes, info: string | Bytes, length: number): Bytes {
  if (!Number.isInteger(length) || length < 0 || length > 255 * HASH_LEN) throw new CryptoError('bad_length');
  const infoBytes = typeof info === 'string' ? utf8(info) : info;
  const prk = hmacSha256(salt.length === 0 ? new Uint8Array(HASH_LEN) : salt, ikm);
  const out = new Uint8Array(length);
  let prev: Bytes = new Uint8Array(0);
  for (let i = 0, off = 0; off < length; i++, off += HASH_LEN) {
    prev = hmacSha256(prk, concat(prev, infoBytes, Uint8Array.of(i + 1)));
    out.set(prev.subarray(0, Math.min(HASH_LEN, length - off)), off);
  }
  return out;
}

export function x25519KeyPair(): KeyPair {
  const kp = sodium().crypto_box_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export function x25519PublicFromPrivate(priv: Bytes): Bytes {
  return sodium().crypto_scalarmult_base(priv);
}

/** X25519 Diffie-Hellman. Throws `weak_key` when the shared secret is all zeros. */
export function x25519(priv: Bytes, pub: Bytes): Bytes {
  let out: Bytes;
  try {
    out = sodium().crypto_scalarmult(priv, pub);
  } catch {
    throw new CryptoError('weak_key');
  }
  if (isAllZero(out)) throw new CryptoError('weak_key');
  return out;
}

export function ed25519KeyPair(): KeyPair {
  const kp = sodium().crypto_sign_keypair();
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

export function ed25519KeyPairFromSeed(seed32: Bytes): KeyPair {
  const kp = sodium().crypto_sign_seed_keypair(seed32);
  return { publicKey: kp.publicKey, privateKey: kp.privateKey };
}

/** Detached Ed25519 signature (64 bytes); `privateKey64` is the libsodium secret key. */
export function sign(privateKey64: Bytes, message: Bytes): Bytes {
  return sodium().crypto_sign_detached(message, privateKey64);
}

/** Never throws; any malformed input yields false. */
export function verify(publicKey: Bytes, message: Bytes, signature: Bytes): boolean {
  try {
    return sodium().crypto_sign_verify_detached(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Returns random 24-byte nonce || XChaCha20-Poly1305 ciphertext || tag. */
export function aeadEncrypt(key32: Bytes, plaintext: Bytes, ad: Bytes): Bytes {
  const s = sodium();
  const nonce = s.randombytes_buf(NONCE_LEN);
  const ct = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, ad, null, nonce, key32);
  return concat(nonce, ct);
}

/** Throws `decrypt_failed` on any failure. */
export function aeadDecrypt(key32: Bytes, box: Bytes, ad: Bytes): Bytes {
  if (box.length < NONCE_LEN + TAG_LEN) throw new CryptoError('decrypt_failed');
  try {
    return sodium().crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      box.subarray(NONCE_LEN),
      ad,
      box.subarray(0, NONCE_LEN),
      key32,
    );
  } catch {
    throw new CryptoError('decrypt_failed');
  }
}

export function argon2id(
  password: Bytes,
  salt16: Bytes,
  opsLimit: number,
  memLimitBytes: number,
  length: number,
): Bytes {
  const s = sodium();
  return s.crypto_pwhash(length, password, salt16, opsLimit, memLimitBytes, s.crypto_pwhash_ALG_ARGON2ID13);
}
