import { concat, u32be, utf8, type Bytes } from './bytes';
import { CryptoError } from './errors';
import { aeadDecrypt, aeadEncrypt, randomBytes, sha256 } from './primitives';
import { sodium } from './sodium';

export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

const VERSION = 0x01;
const MIN_PADDED = 541;
const BUCKET_RATIO = 1.05;
const AD = utf8('Orbit_Attachment_v1');

/** Signal-style bucket size: smallest floor(1.05^k) >= n, with a floor of 541. */
export function paddedSize(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new CryptoError('bad_length', 'size must be a non-negative integer');
  if (n <= MIN_PADDED) return MIN_PADDED;
  let k = Math.ceil(Math.log(n) / Math.log(BUCKET_RATIO));
  // Guard against floating-point error in the log/pow round trip.
  while (Math.floor(BUCKET_RATIO ** k) < n) k++;
  return Math.max(MIN_PADDED, Math.floor(BUCKET_RATIO ** k));
}

export function encryptAttachment(plaintext: Bytes): { ciphertext: Bytes; key: Bytes; digest: Bytes } {
  if (plaintext.length > MAX_ATTACHMENT_BYTES) throw new CryptoError('too_large', 'attachment exceeds size limit');
  const padded = new Uint8Array(paddedSize(plaintext.length + 4));
  padded.set(u32be(plaintext.length), 0);
  padded.set(plaintext, 4);
  const key = randomBytes(32);
  const ciphertext = concat(Uint8Array.of(VERSION), aeadEncrypt(key, padded, AD));
  return { ciphertext, key, digest: sha256(ciphertext) };
}

export function decryptAttachment(ciphertext: Bytes, key: Bytes, digest: Bytes): Bytes {
  if (key.length !== 32) throw new CryptoError('bad_length', 'key must be 32 bytes');
  const actual = sha256(ciphertext);
  if (digest.length !== actual.length || !sodium().memcmp(actual, digest)) throw new CryptoError('digest_mismatch');
  if (ciphertext.length === 0) throw new CryptoError('decrypt_failed');
  if (ciphertext[0] !== VERSION) throw new CryptoError('bad_version');
  const padded = aeadDecrypt(key, ciphertext.subarray(1), AD);
  if (padded.length < 4) throw new CryptoError('bad_length', 'padded body too short');
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (len > padded.length - 4) throw new CryptoError('bad_length', 'length prefix exceeds body');
  return padded.slice(4, 4 + len);
}
