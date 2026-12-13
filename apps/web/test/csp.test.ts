import { describe, expect, it } from 'vitest';
import { buildCsp } from '../scripts/csp';
import headers from '../deploy/headers.md?raw';

describe('csp', () => {
  it('allows blob: images (photo previews) and the header document says the same', () => {
    expect(buildCsp('')).toContain("img-src 'self' data: blob:;");
    expect(headers).toContain("img-src 'self' data: blob:;");
  });
});
