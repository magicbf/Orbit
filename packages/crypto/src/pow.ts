import { CryptoError } from './errors';
import type { Bytes } from './bytes';
import { sha256 } from './primitives';

/** Number of leading zero bits in `hash` (256 for an all-zero 32-byte hash, 0 for empty). */
export function leadingZeroBits(hash: Bytes): number {
  let bits = 0;
  for (const byte of hash) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

function check(challenge: Bytes, difficultyBits: number): void {
  if (challenge.length === 0) throw new CryptoError('bad_length', 'empty pow challenge');
  if (!Number.isInteger(difficultyBits) || difficultyBits < 0 || difficultyBits > 256) {
    throw new CryptoError('bad_length', 'pow difficulty out of range');
  }
}

function writeU64be(buf: Bytes, offset: number, n: number): void {
  const view = new DataView(buf.buffer, buf.byteOffset + offset, 8);
  view.setUint32(0, Math.floor(n / 0x100000000));
  view.setUint32(4, n % 0x100000000);
}

/** Finds the smallest nonce with leadingZeroBits(sha256(challenge ‖ u64be(nonce))) >= difficultyBits. */
export function solvePow(challenge: Bytes, difficultyBits: number): number {
  check(challenge, difficultyBits);
  const buf = new Uint8Array(challenge.length + 8);
  buf.set(challenge, 0);
  for (let nonce = 0; nonce <= Number.MAX_SAFE_INTEGER; nonce++) {
    writeU64be(buf, challenge.length, nonce);
    if (leadingZeroBits(sha256(buf)) >= difficultyBits) return nonce;
  }
  throw new CryptoError('bad_length', 'pow nonce space exhausted');
}

/** Never throws for a bad nonce; returns false. */
export function verifyPow(challenge: Bytes, difficultyBits: number, nonce: number): boolean {
  check(challenge, difficultyBits);
  if (!Number.isSafeInteger(nonce) || nonce < 0) return false;
  const buf = new Uint8Array(challenge.length + 8);
  buf.set(challenge, 0);
  writeU64be(buf, challenge.length, nonce);
  return leadingZeroBits(sha256(buf)) >= difficultyBits;
}
