import { concat, equal, u32be, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { ed25519KeyPairFromSeed, sign, verify, x25519KeyPair, type KeyPair } from './primitives';
import { sodium } from './sodium';

const KEY_LEN = 32;
const SIGNING_PRIVATE_LEN = 64;
const SIGNATURE_LEN = 64;
const SIGNED_PREKEY_PREFIX = utf8('Orbit_SignedPreKey_v1');

export interface IdentityKeyPair {
  signing: KeyPair;
  dh: KeyPair;
}

export interface SignedPreKey {
  id: number;
  keyPair: KeyPair;
  signature: Bytes;
  createdAt: number;
}

export interface OneTimePreKey {
  id: number;
  keyPair: KeyPair;
}

export interface PreKeyBundle {
  identityKey: Bytes;
  signedPreKeyId: number;
  signedPreKey: Bytes;
  signedPreKeySignature: Bytes;
  oneTimePreKeyId?: number;
  oneTimePreKey?: Bytes;
}

function deriveDh(signing: KeyPair): KeyPair {
  try {
    const s = sodium();
    return {
      publicKey: s.crypto_sign_ed25519_pk_to_curve25519(signing.publicKey),
      privateKey: s.crypto_sign_ed25519_sk_to_curve25519(signing.privateKey),
    };
  } catch {
    throw new CryptoError('weak_key');
  }
}

export function generateIdentityKeyPair(): IdentityKeyPair {
  const seed = sodium().randombytes_buf(KEY_LEN);
  const signing = ed25519KeyPairFromSeed(seed);
  return { signing, dh: deriveDh(signing) };
}

/** Restores an identity from the 64-byte Ed25519 private key (seed || public). */
export function identityFromPrivateKey(signingPrivate64: Bytes): IdentityKeyPair {
  if (signingPrivate64.length !== SIGNING_PRIVATE_LEN) throw new CryptoError('bad_length');
  const signing = ed25519KeyPairFromSeed(signingPrivate64.slice(0, KEY_LEN));
  if (!equal(signing.privateKey, signingPrivate64)) throw new CryptoError('weak_key');
  return { signing, dh: deriveDh(signing) };
}

/** Converts an Ed25519 identity public key to its X25519 public key. */
export function identityDhPublic(identityKey: Bytes): Bytes {
  if (identityKey.length !== KEY_LEN) throw new CryptoError('bad_length');
  try {
    return sodium().crypto_sign_ed25519_pk_to_curve25519(identityKey);
  } catch {
    throw new CryptoError('weak_key');
  }
}

function signedPreKeyMessage(id: number, publicKey: Bytes): Bytes {
  return concat(SIGNED_PREKEY_PREFIX, u32be(id), publicKey);
}

export function generateSignedPreKey(identity: IdentityKeyPair, id: number, now: number = Date.now()): SignedPreKey {
  const keyPair = x25519KeyPair();
  const signature = sign(identity.signing.privateKey, signedPreKeyMessage(id, keyPair.publicKey));
  return { id, keyPair, signature, createdAt: now };
}

/** IDs run startId .. startId+count-1 and must be >= 1 (0 means "none" on the wire). */
export function generateOneTimePreKeys(startId: number, count: number): OneTimePreKey[] {
  if (!Number.isInteger(startId) || startId < 1 || !Number.isInteger(count) || count < 0) {
    throw new CryptoError('bad_length', 'invalid one-time prekey range');
  }
  u32be(startId + count - 1);
  const out: OneTimePreKey[] = [];
  for (let i = 0; i < count; i++) out.push({ id: startId + i, keyPair: x25519KeyPair() });
  return out;
}

export function verifyPreKeyBundle(bundle: PreKeyBundle): void {
  if (bundle.identityKey.length !== KEY_LEN || bundle.signedPreKey.length !== KEY_LEN) {
    throw new CryptoError('bad_length');
  }
  if (bundle.signedPreKeySignature.length !== SIGNATURE_LEN) throw new CryptoError('bad_length');
  const hasId = bundle.oneTimePreKeyId !== undefined;
  const hasKey = bundle.oneTimePreKey !== undefined;
  if (hasId !== hasKey) throw new CryptoError('bad_length');
  if (bundle.oneTimePreKey !== undefined && bundle.oneTimePreKey.length !== KEY_LEN) {
    throw new CryptoError('bad_length');
  }
  const message = signedPreKeyMessage(bundle.signedPreKeyId, bundle.signedPreKey);
  if (!verify(bundle.identityKey, message, bundle.signedPreKeySignature)) {
    throw new CryptoError('bad_signature');
  }
}
