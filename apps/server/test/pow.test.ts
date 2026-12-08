import { describe, expect, it } from 'vitest';
import { fromBase64Url, hmacSha256, solvePow, toBase64Url, verifyPow } from '@orbit/crypto';
import { PowService } from '../src/pow';

const BITS = 6;
const TTL = 300_000;
const key = new Uint8Array(32).fill(7);

function setup(opts: { key?: Uint8Array } = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => void (t += ms) };
  const pow = new PowService({ key: opts.key ?? key, difficultyBits: BITS, ttlMs: TTL, now: clock.now });
  return { pow, clock };
}

function solve(challenge: string): number {
  return solvePow(fromBase64Url(challenge), BITS);
}

describe('PowService.issue', () => {
  it('returns expiresAt = now + ttlMs and the configured difficulty', () => {
    const { pow } = setup();
    const c = pow.issue();
    expect(c.expiresAt).toBe(1_000_000 + TTL);
    expect(c.difficultyBits).toBe(BITS);
    expect(fromBase64Url(c.challenge).length).toBe(57);
  });

  it('issues different challenges each time', () => {
    const { pow } = setup();
    expect(pow.issue().challenge).not.toBe(pow.issue().challenge);
  });
});

describe('PowService.redeem', () => {
  it('accepts a solved challenge once and refuses the replay', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    const nonce = solve(challenge);
    expect(pow.redeem(challenge, nonce)).toBe(true);
    expect(pow.redeem(challenge, nonce)).toBe(false);
  });

  it('refuses a wrong nonce without spending the challenge', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    const nonce = solve(challenge);
    let wrong = nonce + 1;
    while (verifyPow(fromBase64Url(challenge), BITS, wrong)) wrong++;
    expect(pow.redeem(challenge, wrong)).toBe(false);
    expect(pow.spentSize()).toBe(0);
    expect(pow.redeem(challenge, nonce)).toBe(true);
  });

  it('refuses a challenge with one flipped bit anywhere', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    const raw = fromBase64Url(challenge);
    for (const i of [0, 1, 8, 9, 24, 25, 40, 56]) {
      const bad = raw.slice();
      bad[i] = (bad[i] ?? 0) ^ 0x01;
      const nonce = solvePow(bad, BITS);
      expect(pow.redeem(toBase64Url(bad), nonce)).toBe(false);
    }
    expect(pow.spentSize()).toBe(0);
  });

  it('refuses a truncated or extended challenge', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    expect(pow.redeem(challenge.slice(0, -4), 0)).toBe(false);
    expect(pow.redeem(challenge + 'AAAA', 0)).toBe(false);
  });

  it('refuses a challenge MAC-ed under another key', () => {
    const a = setup();
    const b = setup({ key: new Uint8Array(32).fill(9) });
    const { challenge } = b.pow.issue();
    expect(a.pow.redeem(challenge, solve(challenge))).toBe(false);
  });

  it('refuses a challenge whose MAC is valid but whose version byte is not 1', () => {
    const { pow } = setup();
    const raw = fromBase64Url(pow.issue().challenge);
    const body = raw.slice(0, 25);
    body[0] = 2;
    const forged = new Uint8Array(57);
    forged.set(body, 0);
    forged.set(hmacSha256(key, body), 25);
    expect(pow.redeem(toBase64Url(forged), solvePow(forged, BITS))).toBe(false);
  });

  it('refuses an expired challenge', () => {
    const { pow, clock } = setup();
    const { challenge, expiresAt } = pow.issue();
    const nonce = solve(challenge);
    clock.advance(expiresAt - 1_000_000 + 1);
    expect(pow.redeem(challenge, nonce)).toBe(false);
  });

  it('still accepts a challenge just before it expires', () => {
    const { pow, clock } = setup();
    const { challenge } = pow.issue();
    const nonce = solve(challenge);
    clock.advance(TTL - 1);
    expect(pow.redeem(challenge, nonce)).toBe(true);
  });

  it('drops spent ids once the challenge has expired', () => {
    const { pow, clock } = setup();
    const { challenge } = pow.issue();
    expect(pow.redeem(challenge, solve(challenge))).toBe(true);
    expect(pow.spentSize()).toBe(1);
    clock.advance(TTL - 1);
    expect(pow.spentSize()).toBe(1);
    clock.advance(1);
    expect(pow.spentSize()).toBe(0);
  });

  it('purges expired spent ids on every call, including failed redeems', () => {
    const { pow, clock } = setup();
    const { challenge } = pow.issue();
    pow.redeem(challenge, solve(challenge));
    clock.advance(TTL + 1);
    expect(pow.redeem('', 0)).toBe(false);
    expect(pow.spentSize()).toBe(0);
  });

  it('never grows the spent set for challenges that were not redeemed', () => {
    const { pow } = setup();
    for (let i = 0; i < 20; i++) {
      const { challenge } = pow.issue();
      // A nonce that does not solve this challenge; a fixed one would solve it by chance, 1 in 2^BITS.
      let wrong = 0;
      while (verifyPow(fromBase64Url(challenge), BITS, wrong)) wrong += 1;
      pow.redeem(challenge, wrong);
      pow.redeem(challenge.slice(1), 0);
    }
    expect(pow.spentSize()).toBe(0);
  });

  it('is total: garbage input returns false and never throws', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    const good = solve(challenge);
    const strings = [
      '',
      ' ',
      '!!!!',
      '=',
      'A'.repeat(76),
      '%%%'.repeat(30),
      challenge + '=',
      `${challenge}\n`,
      challenge.replace(/.$/, '+'),
      'é'.repeat(80),
      '\u0000'.repeat(10),
      'A'.repeat(1_000_000),
    ];
    for (const s of strings) expect(pow.redeem(s, good)).toBe(false);
    const nonces = [
      Number.NaN,
      -1,
      -0.5,
      1.5,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 2,
      1e300,
    ];
    for (const n of nonces) expect(pow.redeem(challenge, n)).toBe(false);
    expect(pow.redeem(undefined as unknown as string, good)).toBe(false);
    expect(pow.redeem(null as unknown as string, good)).toBe(false);
    expect(pow.redeem(challenge, '1' as unknown as number)).toBe(false);
    expect(pow.spentSize()).toBe(0);
    expect(pow.redeem(challenge, good)).toBe(true);
  });

  it('refuses a non-canonical spelling of a spent challenge', () => {
    const { pow } = setup();
    const { challenge } = pow.issue();
    const nonce = solve(challenge);
    expect(pow.redeem(challenge, nonce)).toBe(true);
    // 57 bytes leave 6 spare bits in the last character; flip a spare bit.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(challenge.at(-1) ?? '');
    const variant = challenge.slice(0, -1) + (alphabet[last ^ 0x01] ?? '');
    expect(pow.redeem(variant, nonce)).toBe(false);
  });
});
