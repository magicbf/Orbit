import { describe, expect, it, vi } from 'vitest';
import { activate, installAssets, respond, shouldHandle, type SwConfig } from '../src/sw/sw-core';

const SELF = 'https://app.orbit.test';
const cfg: SwConfig = {
  version: 'v2',
  precache: ['/', '/index.html', '/assets/app-1.js', '/assets/app-1.css'],
  apiOrigin: 'https://api.orbit.test',
};
const req = (url: string, method = 'GET', mode = 'cors') => ({ url, method, mode });

/** A tiny in-memory CacheStorage: enough of the API for the worker core. Keys are paths. */
class FakeCache {
  readonly entries = new Map<string, Response>();
  async addAll(items: Array<string | Request>): Promise<void> {
    for (const item of items) this.entries.set(key(item), new Response(`precached ${key(item)}`));
  }
  async put(item: string | Request, res: Response): Promise<void> {
    this.entries.set(key(item), res);
  }
  async match(item: string | Request): Promise<Response | undefined> {
    return this.entries.get(key(item))?.clone();
  }
}
function key(item: string | Request): string {
  return new URL(typeof item === 'string' ? item : item.url, SELF).pathname;
}
class FakeCaches {
  readonly stores = new Map<string, FakeCache>();
  async open(name: string): Promise<FakeCache> {
    let c = this.stores.get(name);
    if (c === undefined) this.stores.set(name, (c = new FakeCache()));
    return c;
  }
  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }
  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
}
const asStorage = (c: FakeCaches): CacheStorage => c as unknown as CacheStorage;
const navigation = (path: string): Request => {
  const r = new Request(`${SELF}${path}`);
  Object.defineProperty(r, 'mode', { value: 'navigate' });
  return r;
};

describe('shouldHandle', () => {
  it('is false for the API origin, /v1/ paths, POST, cross-origin and websocket URLs, true for same-origin static GETs', () => {
    expect(shouldHandle(req(`${SELF}/assets/app-1.js`), cfg, SELF)).toBe(true);
    expect(shouldHandle(req(`${SELF}/`, 'GET', 'navigate'), cfg, SELF)).toBe(true);
    expect(shouldHandle(req('https://api.orbit.test/v1/health'), cfg, SELF)).toBe(false);
    expect(shouldHandle(req('https://api.orbit.test/assets/x.js'), cfg, SELF)).toBe(false);
    expect(shouldHandle(req(`${SELF}/v1/messages`), cfg, SELF)).toBe(false);
    expect(shouldHandle(req(`${SELF}/v1`), cfg, SELF)).toBe(false);
    expect(shouldHandle(req(`${SELF}/index.html`, 'POST'), cfg, SELF)).toBe(false);
    expect(shouldHandle(req('https://cdn.example/lib.js'), cfg, SELF)).toBe(false);
    expect(shouldHandle(req('wss://app.orbit.test/v1/ws'), cfg, SELF)).toBe(false);
    expect(shouldHandle(req('ws://app.orbit.test/assets/app-1.js'), cfg, SELF)).toBe(false);
  });

  it('with the API on the page origin (empty apiOrigin) still leaves /v1/ alone', () => {
    const same: SwConfig = { ...cfg, apiOrigin: '' };
    expect(shouldHandle(req(`${SELF}/v1/auth`), same, SELF)).toBe(false);
    expect(shouldHandle(req(`${SELF}/assets/app-1.js`), same, SELF)).toBe(true);
  });
});

describe('installAssets and activate', () => {
  it('installAssets stores exactly the precache list', async () => {
    const caches = new FakeCaches();
    await installAssets(cfg, asStorage(caches));
    expect([...caches.stores.keys()]).toEqual(['orbit-static-v2']);
    expect([...(caches.stores.get('orbit-static-v2')?.entries.keys() ?? [])].sort()).toEqual([...cfg.precache].sort());
  });

  it('activate removes older versions and keeps the current', async () => {
    const caches = new FakeCaches();
    await caches.open('orbit-static-v1');
    await caches.open('orbit-static-v2');
    await caches.open('someone-elses-cache');
    await activate(cfg, asStorage(caches));
    expect(await caches.keys()).toEqual(['orbit-static-v2', 'someone-elses-cache']);
  });
});

describe('respond', () => {
  it('serves a precached asset offline and falls back to index.html for a navigation', async () => {
    const caches = new FakeCaches();
    await installAssets(cfg, asStorage(caches));
    const offline = vi.fn(() => Promise.reject(new TypeError('offline')));
    const asset = await respond(new Request(`${SELF}/assets/app-1.js`), cfg, asStorage(caches), offline);
    expect(await asset.text()).toBe('precached /assets/app-1.js');
    const page = await respond(navigation('/chats/alice'), cfg, asStorage(caches), offline);
    expect(await page.text()).toBe('precached /index.html');
    expect(offline).not.toHaveBeenCalled();
  });

  it('never writes a non-precached response to the cache', async () => {
    const caches = new FakeCaches();
    await installAssets(cfg, asStorage(caches));
    const net = vi.fn(async () => new Response('fresh'));
    const res = await respond(new Request(`${SELF}/other.json`), cfg, asStorage(caches), net);
    expect(await res.text()).toBe('fresh');
    expect([...(caches.stores.get('orbit-static-v2')?.entries.keys() ?? [])].sort()).toEqual([...cfg.precache].sort());
  });

  it('a failed fetch for an unknown asset returns a network error, not a cached API reply', async () => {
    const caches = new FakeCaches();
    await installAssets(cfg, asStorage(caches));
    await (await caches.open('orbit-static-v2')).put('/v1/me', new Response('{"secret":true}'));
    const res = await respond(
      new Request(`${SELF}/v1/me`),
      cfg,
      asStorage(caches),
      () => Promise.reject(new TypeError('offline')),
    );
    expect(res.type).toBe('error');
    expect(res.status).toBe(0);
  });
});
