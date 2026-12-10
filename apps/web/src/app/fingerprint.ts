import { fromBase64Url, sha256 } from '@orbit/crypto';

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/**
 * The fingerprint of an identity key (`identity.status` gives it as unpadded base64url): SHA-256 of the key bytes,
 * the first 20 bytes as five groups of eight lowercase hex characters separated by single spaces. Plan 07 replaces it
 * with safety codes. Needs libsodium ready (`client.init()` has run; tests call `initCrypto()` in their setup).
 * Throws `RangeError` for anything that is not unpadded base64url of at least one byte.
 */
export function fingerprint(identityKey: string): string {
  if (!BASE64URL.test(identityKey)) throw new RangeError('not a base64url key');
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(identityKey);
  } catch {
    throw new RangeError('not a base64url key');
  }
  if (bytes.length === 0) throw new RangeError('not a base64url key');
  const hex = Array.from(sha256(bytes).subarray(0, 20), (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.match(/.{8}/g)!.join(' ');
}
