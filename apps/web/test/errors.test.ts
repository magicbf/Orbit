import { OrbitError, type OrbitErrorCode } from '@orbit/client-core';
import { ERROR_STATUS, type ErrorCode } from '@orbit/protocol';
import { describe, expect, it } from 'vitest';
import { describeError, ERROR_TEXTS, GENERIC_ERROR_TEXT, STORAGE_FULL_TEXT } from '../src/app/errors';

// The `OrbitErrorCode` extras exist only as a type. This object must name every one of them and nothing else: the
// compiler refuses a missing or an unknown key, so the runtime list below cannot fall behind client-core.
const EXTRAS: Record<Exclude<OrbitErrorCode, ErrorCode>, true> = {
  network: true,
  identity_changed: true,
  unknown_recipient: true,
  identity_required: true,
  not_signed_in: true,
  cancelled: true,
  invalid_state: true,
  bad_response: true,
  link_not_found: true,
  invalid_recovery_code: true,
};

const ALL_CODES = [...Object.keys(ERROR_STATUS), ...Object.keys(EXTRAS)];

describe('error texts', () => {
  it('every ErrorCode and OrbitErrorCode has a text', () => {
    expect(ALL_CODES.length).toBe(Object.keys(ERROR_STATUS).length + 10);
    for (const code of ALL_CODES) {
      const text = (ERROR_TEXTS as Record<string, string | undefined>)[code];
      expect(text, code).toBeTypeOf('string');
      expect(text!.trim().length, code).toBeGreaterThan(0);
      // Never a raw code (`busy` is also a plain word) or anything that looks like a stack.
      if (code.includes('_')) expect(text, code).not.toContain(code);
      expect(text, code).not.toMatch(/\bat\s+\S+\s+\(|Error:/);
      expect(describeError(new OrbitError(code as OrbitErrorCode)), code).toBe(text);
    }
    expect(Object.keys(ERROR_TEXTS).sort()).toEqual([...ALL_CODES].sort());
  });

  it('describeError maps OrbitError by code, rate_limited mentions the wait', () => {
    expect(describeError(new OrbitError('invalid_credentials'))).toBe(ERROR_TEXTS.invalid_credentials);
    expect(describeError(new OrbitError('network'))).toBe(ERROR_TEXTS.network);
    expect(ERROR_TEXTS.rate_limited).toMatch(/wait/i);
    const limited = describeError(new OrbitError('rate_limited', 42));
    expect(limited).toMatch(/wait/i);
    expect(limited).toContain('42 seconds');
    expect(describeError(new OrbitError('rate_limited', 1))).toContain('1 second');
    expect(describeError(new OrbitError('rate_limited', 1))).not.toContain('1 seconds');
    // A long wait is said in minutes, rounded up.
    expect(describeError(new OrbitError('rate_limited', 150))).toContain('3 minutes');
    // An object shaped like an OrbitError (another copy of the module) maps the same way.
    expect(describeError({ name: 'OrbitError', code: 'busy', message: 'busy' })).toBe(ERROR_TEXTS.busy);
  });

  it('a full storage (QuotaExceededError, also as a cause) says so, without showing the error message', () => {
    expect(describeError(new DOMException('secret detail', 'QuotaExceededError'))).toBe(STORAGE_FULL_TEXT);
    expect(describeError(new Error('wrapped', { cause: new DOMException('x', 'QuotaExceededError') }))).toBe(STORAGE_FULL_TEXT);
    expect(describeError(new DOMException('x', 'AbortError'))).toBe(GENERIC_ERROR_TEXT);
    expect(STORAGE_FULL_TEXT).not.toContain('—');
  });

  it('an unknown value gives the generic text and never includes its message', () => {
    const secret = 'token=s3cr3t-abcdef password hunter2';
    const err = new Error(secret);
    expect(describeError(err)).toBe(GENERIC_ERROR_TEXT);
    expect(describeError(secret)).toBe(GENERIC_ERROR_TEXT);
    expect(describeError(undefined)).toBe(GENERIC_ERROR_TEXT);
    expect(describeError(null)).toBe(GENERIC_ERROR_TEXT);
    expect(describeError(42)).toBe(GENERIC_ERROR_TEXT);
    expect(describeError({ code: secret })).toBe(GENERIC_ERROR_TEXT);
    // An OrbitError-like value with a code this table does not know: the generic text and the code, if it looks like one.
    expect(describeError({ name: 'OrbitError', code: 'brand_new_code', message: secret })).toBe(`${GENERIC_ERROR_TEXT} (brand_new_code)`);
    expect(describeError({ name: 'OrbitError', code: secret, message: secret })).toBe(GENERIC_ERROR_TEXT);
    for (const v of [err, { name: 'OrbitError', code: 'x_y', message: secret }]) {
      expect(describeError(v)).not.toContain('hunter2');
      expect(describeError(v)).not.toContain('s3cr3t');
    }
  });
});
