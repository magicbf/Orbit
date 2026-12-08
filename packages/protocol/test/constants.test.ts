import { describe, expect, it } from 'vitest';
import { ERROR_STATUS, LIMITS, normalizeUsername, type ErrorCode } from '../src/index';

describe('normalizeUsername', () => {
  it('lowercases a valid username', () => {
    expect(normalizeUsername('Alice_01')).toBe('alice_01');
  });

  it.each([
    ['too short', 'al'],
    ['33 characters', 'a'.repeat(33)],
    ['leading space', ' alice'],
    ['trailing space', 'alice '],
    ['inner space', 'ali ce'],
    ['non-ASCII letter', 'alicé'],
    ['fullwidth letters', 'ａｌｉｃｅ'],
    ['hyphen', 'al-ice'],
    ['empty', ''],
    ['undefined', undefined],
    ['number', 42],
  ])('rejects %s', (_label, input) => {
    expect(normalizeUsername(input)).toBeNull();
  });

  it('accepts the 3 and 32 character boundaries', () => {
    expect(normalizeUsername('abc')).toBe('abc');
    expect(normalizeUsername('A'.repeat(32))).toBe('a'.repeat(32));
  });
});

describe('ERROR_STATUS', () => {
  it('maps rate_limited to 429', () => {
    expect(ERROR_STATUS.rate_limited).toBe(429);
  });

  it('has the documented status for every code', () => {
    const expected: Record<ErrorCode, number> = {
      invalid_request: 400,
      invalid_credentials: 401,
      invalid_pow: 400,
      username_unavailable: 409,
      version_conflict: 409,
      stale_device_list: 409,
      duplicate_prekey: 409,
      too_many_devices: 409,
      unknown_device: 422,
      bad_signature: 422,
      too_large: 413,
      rate_limited: 429,
      busy: 503,
      internal: 500,
    };
    expect(ERROR_STATUS).toEqual(expected);
  });
});

describe('LIMITS', () => {
  it('holds the protocol limits', () => {
    expect(LIMITS).toEqual({
      saltBytes: 16,
      keyBytes: 32,
      signatureBytes: 64,
      maxDevices: 64,
      maxOneTimePreKeysPerRequest: 100,
      maxOneTimePreKeysStored: 200,
      minBackupBytes: 41,
      maxBackupBytes: 4194304,
      totpDigits: 6,
      totpPeriodSeconds: 30,
      totpSecretBytes: 20,
    });
  });
});
