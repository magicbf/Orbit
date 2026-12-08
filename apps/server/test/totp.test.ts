import { describe, expect, it } from 'vitest';
import { utf8 } from '@orbit/crypto';
import {
  base32Encode,
  generateTotpSecret,
  hotp,
  matchTotp,
  otpauthUri,
  totpStep,
} from '../src/totp';

const secret = utf8('12345678901234567890');

describe('hotp (RFC 4226)', () => {
  it('matches the Appendix D vectors for counters 0 to 9', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ];
    expect(expected.map((_, counter) => hotp(secret, counter))).toEqual(expected);
  });

  it('matches the RFC 6238 SHA1 vectors with 8 digits', () => {
    const vectors: Array<[number, string]> = [
      [59, '94287082'],
      [1111111109, '07081804'],
      [1111111111, '14050471'],
      [1234567890, '89005924'],
      [2000000000, '69279037'],
      [20000000000, '65353130'],
    ];
    for (const [t, code] of vectors) {
      expect(hotp(secret, Math.floor(t / 30), 8)).toBe(code);
    }
  });
});

describe('totpStep', () => {
  it('is floor(nowMs / 30000)', () => {
    expect(totpStep(0)).toBe(0);
    expect(totpStep(29999)).toBe(0);
    expect(totpStep(30000)).toBe(1);
    expect(totpStep(59000)).toBe(1);
  });
});

describe('generateTotpSecret', () => {
  it('returns 20 fresh random bytes', () => {
    const a = generateTotpSecret();
    expect(a).toHaveLength(20);
    expect(a).not.toEqual(generateTotpSecret());
  });
});

describe('base32Encode', () => {
  it('matches RFC 4648 vectors, uppercase without padding', () => {
    expect(base32Encode(utf8('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Encode(utf8('f'))).toBe('MY');
    expect(base32Encode(new Uint8Array(0))).toBe('');
    expect(base32Encode(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });
});

describe('matchTotp', () => {
  const now = 59000; // step 1

  it('returns the matching step for t-1, t and t+1', () => {
    expect(matchTotp(secret, hotp(secret, 1), now)).toBe(1);
    expect(matchTotp(secret, hotp(secret, 0), now)).toBe(0);
    expect(matchTotp(secret, hotp(secret, 2), now)).toBe(2);
  });

  it('returns null outside the window', () => {
    expect(matchTotp(secret, hotp(secret, 3), now)).toBeNull();
    expect(matchTotp(secret, hotp(secret, 7), now)).toBeNull();
  });

  it('returns null for anything that is not exactly six ASCII digits', () => {
    for (const bad of [' 123456', '123456 ', '12345', '1234567', '١٢٣٤٥٦', '', '12345\n', '１２３４５６', 'abcdef']) {
      expect(matchTotp(secret, bad, now)).toBeNull();
    }
  });

  it('does not accept a padded or Unicode form of a valid code', () => {
    const valid = hotp(secret, 1);
    expect(matchTotp(secret, ` ${valid}`, now)).toBeNull();
    expect(matchTotp(secret, `${valid}\n`, now)).toBeNull();
  });

  it('matches codes with leading zeros as strings', () => {
    let counter = 0;
    while (!hotp(secret, counter).startsWith('0')) counter += 1;
    const code = hotp(secret, counter);
    expect(code).toHaveLength(6);
    expect(matchTotp(secret, code, counter * 30000)).toBe(counter);
    expect(matchTotp(secret, String(Number(code)), counter * 30000)).toBeNull();
  });

  it('does not throw at the start of the epoch', () => {
    expect(matchTotp(secret, hotp(secret, 0), 0)).toBe(0);
    expect(matchTotp(secret, hotp(secret, 1), 0)).toBe(1);
  });
});

describe('otpauthUri', () => {
  it('builds the exact provisioning URI', () => {
    expect(otpauthUri('alice', 'ABC')).toBe(
      'otpauth://totp/Orbit:alice?secret=ABC&issuer=Orbit&algorithm=SHA1&digits=6&period=30',
    );
  });
});
