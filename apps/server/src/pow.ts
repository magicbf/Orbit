import {
  concat,
  equal,
  fromBase64Url,
  hmacSha256,
  randomBytes,
  toBase64Url,
  u64be,
  verifyPow,
  type Bytes,
} from '@orbit/crypto';

const VERSION = 1;
const HEADER_LEN = 1 + 8 + 16;
const MAC_LEN = 32;
const CHALLENGE_LEN = HEADER_LEN + MAC_LEN;
/** A valid challenge is 76 characters; anything this long or longer is rejected before decoding. */
const MAX_ENCODED_LEN = 128;

export interface PowOptions {
  key: Bytes;
  difficultyBits: number;
  ttlMs: number;
  now: () => number;
}

export interface IssuedChallenge {
  challenge: string;
  difficultyBits: number;
  expiresAt: number;
}

/**
 * Stateless sign-up proof-of-work challenges: `0x01 ‖ u64be(expiresAt) ‖ random16 ‖ HMAC`.
 * The server stores nothing when issuing; it remembers only the challenges that were
 * redeemed, and only until they expire.
 */
export class PowService {
  private readonly key: Bytes;
  private readonly difficultyBits: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** Canonical challenge encoding to its expiry in ms. */
  private readonly spent = new Map<string, number>();

  constructor(opts: PowOptions) {
    if (!Number.isInteger(opts.difficultyBits) || opts.difficultyBits < 0 || opts.difficultyBits > 256) {
      throw new RangeError('difficultyBits must be an integer from 0 to 256');
    }
    this.key = opts.key;
    this.difficultyBits = opts.difficultyBits;
    this.ttlMs = opts.ttlMs;
    this.now = opts.now;
  }

  issue(): IssuedChallenge {
    this.purge();
    const expiresAt = this.now() + this.ttlMs;
    const header = concat(Uint8Array.of(VERSION), u64be(expiresAt), randomBytes(16));
    const challenge = toBase64Url(concat(header, hmacSha256(this.key, header)));
    return { challenge, difficultyBits: this.difficultyBits, expiresAt };
  }

  /** Total: returns false for any malformed, forged, expired, replayed or unsolved input. */
  redeem(challenge: string, nonce: number): boolean {
    this.purge();
    if (typeof challenge !== 'string' || challenge.length > MAX_ENCODED_LEN) return false;
    if (typeof nonce !== 'number') return false;

    let raw: Bytes;
    try {
      raw = fromBase64Url(challenge);
    } catch {
      return false;
    }
    if (raw.length !== CHALLENGE_LEN) return false;
    // Key the spent set by the canonical spelling so alternative encodings cannot replay.
    const id = toBase64Url(raw);
    if (id !== challenge) return false;

    const header = raw.subarray(0, HEADER_LEN);
    if (!equal(raw.subarray(HEADER_LEN), hmacSha256(this.key, header))) return false;
    if (raw[0] !== VERSION) return false;

    const view = new DataView(raw.buffer, raw.byteOffset + 1, 8);
    const expiresAt = view.getUint32(0) * 0x100000000 + view.getUint32(4);
    if (this.now() >= expiresAt) return false;
    if (this.spent.has(id)) return false;
    if (!verifyPow(raw, this.difficultyBits, nonce)) return false;

    this.spent.set(id, expiresAt);
    return true;
  }

  /** Number of redeemed challenges still remembered. */
  spentSize(): number {
    this.purge();
    return this.spent.size;
  }

  private purge(): void {
    const now = this.now();
    for (const [id, expiresAt] of this.spent) {
      if (expiresAt <= now) this.spent.delete(id);
    }
  }
}
