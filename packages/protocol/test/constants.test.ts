import { describe, expect, it } from 'vitest';
import { DELIVERY_TOKEN_HEADER, ERROR_STATUS, LIMITS, WS_CLOSE, normalizeUsername, type ErrorCode } from '../src/index';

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

  it('maps the relay codes', () => {
    expect(ERROR_STATUS.not_found).toBe(404);
    expect(ERROR_STATUS.queue_full).toBe(429);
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
      forbidden: 403,
      internal: 500,
      not_found: 404,
      queue_full: 429,
      bad_delivery_token: 401,
    };
    expect(ERROR_STATUS).toEqual(expected);
  });
});

describe('DELIVERY_TOKEN_HEADER', () => {
  it('is lowercase', () => {
    expect(DELIVERY_TOKEN_HEADER).toBe('orbit-delivery-token');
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
      minEnvelopeBytes: 73,
      maxEnvelopeBytes: 65536,
      maxMessagesPerSend: 64,
      maxAckIds: 100,
      envelopeTtlMs: 2592000000,
      ephemeralTtlMs: 10000,
      maxLinkBundleBytes: 1048576,
      linkTtlMs: 600000,
      maxOpenLinkRequests: 5,
      deliveryTokenBytes: 16,
      maxBlobBytes: 10485760,
      blobTtlMs: 2592000000,
    });
  });
});

describe('WS_CLOSE', () => {
  it('holds the WebSocket close codes', () => {
    expect(WS_CLOSE).toEqual({
      replaced: 4000,
      revoked: 4001,
      unauthorized: 4002,
      protocol: 4003,
      slowConsumer: 4004,
    });
  });
});
