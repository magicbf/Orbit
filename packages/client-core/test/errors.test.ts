import { describe, expect, it } from 'vitest';
import { OrbitError } from '../src/index';

describe('OrbitError', () => {
  it('uses the code as the message', () => {
    const e = new OrbitError('network');
    expect(e.message).toBe('network');
    expect(e.code).toBe('network');
    expect(e.retryAfterSeconds).toBeUndefined();
  });

  it('is an Error', () => {
    const e = new OrbitError('cancelled');
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(OrbitError);
  });

  it('carries retryAfterSeconds', () => {
    expect(new OrbitError('rate_limited', 12).retryAfterSeconds).toBe(12);
  });

  it('accepts server error codes and package codes', () => {
    const codes = ['invalid_request', 'identity_changed', 'bad_response'] as const;
    for (const c of codes) expect(new OrbitError(c).code).toBe(c);
  });
});
