import { MemoryStore } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';
import { createRealClient, resolveApiBase } from '../src/app/real-client';

describe('resolveApiBase', () => {
  const origin = 'https://orbit.example';

  it.each([
    ['', origin],
    ['   ', origin],
    ['/', origin],
    ['/api', 'https://orbit.example/api'],
    ['/api/', 'https://orbit.example/api'],
    ['https://api.orbit.example', 'https://api.orbit.example'],
    ['https://api.orbit.example/', 'https://api.orbit.example'],
    ['http://127.0.0.1:8787', 'http://127.0.0.1:8787'],
  ])('%j resolves to %s', (configured, expected) => {
    expect(resolveApiBase(configured, origin)).toBe(expected);
  });

  it('the resolved base is accepted by new URL (the WebSocket address is built from it)', () => {
    for (const configured of ['', '/api', 'https://api.orbit.example']) {
      expect(() => new URL(resolveApiBase(configured, origin))).not.toThrow();
    }
  });
});

describe('createRealClient', () => {
  it('builds a client over a store without a configured API origin (jsdom origin)', () => {
    const client = createRealClient(new MemoryStore());
    expect(typeof client.start).toBe('function');
  });
});
