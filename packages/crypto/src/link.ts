import { concat, equal, u32be, u8, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { aeadDecrypt, aeadEncrypt, hkdf, hmacSha256, randomBytes, x25519, x25519KeyPair, type KeyPair } from './primitives';
import { RECOVERY_ALPHABET, normalizeCode } from './secrets';

export const LINK_CODE_LENGTH = 12;
const VERSION = 0x01;
const KEY_LEN = 32;
const BOX_MIN = 24 + 16; // nonce + tag
const MAX_USERNAME_BYTES = 255;
const EMPTY: Bytes = new Uint8Array(0);
const REQUEST_PREFIX = utf8('Orbit_LinkRequest_v1');

/** 12 characters of the recovery alphabet (60 bits). 256 is a multiple of 32, so `byte & 31` is unbiased. */
export function generateLinkCode(): string {
  const rnd = randomBytes(LINK_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < LINK_CODE_LENGTH; i++) out += RECOVERY_ALPHABET[rnd[i]! & 31]!;
  return out;
}

/** `XXXX-XXXX-XXXX` for display. */
export function formatLinkCode(code: string): string {
  const n = normalizeLinkCode(code);
  return `${n.slice(0, 4)}-${n.slice(4, 8)}-${n.slice(8)}`;
}

export function normalizeLinkCode(input: string): string {
  return normalizeCode(input, LINK_CODE_LENGTH, 'invalid_link_code');
}

function codeKey(code: string): Bytes {
  return hkdf(utf8(normalizeLinkCode(code)), EMPTY, 'Orbit_LinkCode_v1', 32);
}

function macInput(username: string, deviceId: number, publicKey: Bytes): Bytes {
  if (publicKey.length !== KEY_LEN) throw new CryptoError('bad_length', 'publicKey must be 32 bytes');
  const name = utf8(username);
  if (name.length < 1 || name.length > MAX_USERNAME_BYTES) throw new CryptoError('bad_length');
  return concat(REQUEST_PREFIX, u8(name.length), name, u32be(deviceId), publicKey);
}

export function linkRequestMac(code: string, username: string, deviceId: number, publicKey: Bytes): Bytes {
  return hmacSha256(codeKey(code), macInput(username, deviceId, publicKey));
}

/** Constant-time. A wrong-length mac is `false`, never a throw. */
export function verifyLinkRequestMac(
  code: string,
  username: string,
  deviceId: number,
  publicKey: Bytes,
  mac: Bytes,
): boolean {
  return equal(linkRequestMac(code, username, deviceId, publicKey), mac);
}

function bundleKey(shared: Bytes, ck: Bytes, ephPub: Bytes, recipientPub: Bytes): Bytes {
  return hkdf(concat(shared, ck), concat(ephPub, recipientPub), 'Orbit_LinkBundle_v1', 32);
}

/** 0x01 || E.pub || AEAD box, bound to both the recipient key and the link code. */
export function sealLinkBundle(recipientPublic: Bytes, code: string, plaintext: Bytes): Bytes {
  if (recipientPublic.length !== KEY_LEN) throw new CryptoError('bad_length');
  const ck = codeKey(code);
  const eph = x25519KeyPair();
  const shared = x25519(eph.privateKey, recipientPublic);
  const key = bundleKey(shared, ck, eph.publicKey, recipientPublic);
  const box = aeadEncrypt(key, plaintext, concat(eph.publicKey, recipientPublic));
  return concat(Uint8Array.of(VERSION), eph.publicKey, box);
}

export function openLinkBundle(recipient: KeyPair, code: string, box: Bytes): Bytes {
  if (recipient.privateKey.length !== KEY_LEN || recipient.publicKey.length !== KEY_LEN) {
    throw new CryptoError('bad_length');
  }
  if (box.length < 1 + KEY_LEN + BOX_MIN) throw new CryptoError('decrypt_failed');
  if (box[0] !== VERSION) throw new CryptoError('bad_version');
  const ck = codeKey(code);
  const ephPub = box.subarray(1, 1 + KEY_LEN);
  let shared: Bytes;
  try {
    shared = x25519(recipient.privateKey, ephPub);
  } catch {
    throw new CryptoError('decrypt_failed');
  }
  const key = bundleKey(shared, ck, ephPub, recipient.publicKey);
  return aeadDecrypt(key, box.subarray(1 + KEY_LEN), concat(ephPub, recipient.publicKey));
}
