import { createHmac, timingSafeEqual } from 'node:crypto';
import { randomBytes, type Bytes } from '@orbit/crypto';

const STEP_MS = 30_000;
const CODE_DIGITS = 6;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** 20 random bytes: the HMAC-SHA1 block-aligned secret size recommended by RFC 4226. */
export function generateTotpSecret(): Bytes {
  return randomBytes(20);
}

/** RFC 4648 base32, uppercase, no padding. */
export function base32Encode(bytes: Bytes): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** RFC 4226 HOTP with HMAC-SHA1 and dynamic truncation; zero-padded decimal string. */
export function hotp(secret: Bytes, counter: number, digits = CODE_DIGITS): string {
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, BigInt(counter));
  const mac = createHmac('sha1', secret).update(message).digest();
  const offset = mac[19]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) |
    (mac[offset + 1]! << 16) |
    (mac[offset + 2]! << 8) |
    mac[offset + 3]!;
  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / STEP_MS);
}

function isSixAsciiDigits(code: string): boolean {
  if (code.length !== CODE_DIGITS) return false;
  for (let i = 0; i < CODE_DIGITS; i += 1) {
    const c = code.charCodeAt(i);
    if (c < 0x30 || c > 0x39) return false;
  }
  return true;
}

/**
 * Returns the step (t-1, t or t+1) whose code equals `code`, or null. All three
 * steps are always computed and compared in constant time, with no early exit.
 * Replay protection (last_totp_step) is the caller's job.
 */
export function matchTotp(secret: Bytes, code: string, nowMs: number): number | null {
  if (!isSixAsciiDigits(code)) return null;
  const given = Buffer.from(code, 'latin1');
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (const step of [current - 1, current, current + 1]) {
    // Before the epoch there is no counter; compare against an unmatchable value.
    const expected = Buffer.from(step >= 0 ? hotp(secret, step) : '------', 'latin1');
    if (timingSafeEqual(given, expected) && matched === null) matched = step;
  }
  return matched;
}

export function otpauthUri(username: string, secretBase32: string): string {
  return `otpauth://totp/Orbit:${username}?secret=${secretBase32}&issuer=Orbit&algorithm=SHA1&digits=6&period=30`;
}
