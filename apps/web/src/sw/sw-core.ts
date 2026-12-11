/**
 * The service worker's logic, kept free of worker globals so that it can be tested. The worker precaches the built
 * app shell and serves it offline; it never handles the API or a WebSocket, and never stores anything that is not on
 * its precache list (a response from the network is passed through, not cached).
 */

export interface SwConfig {
  /** Hash of the precached files; names the cache. */
  version: string;
  /** Root-relative paths of every file of the app shell, e.g. `/index.html`, `/assets/app-AbC123.js`. */
  precache: string[];
  /** Origin of the API (`https://api.example`), or '' when it shares the page's origin. */
  apiOrigin: string;
}

const CACHE_PREFIX = 'orbit-static-';
const SHELL = '/index.html';

const cacheName = (cfg: SwConfig): string => `${CACHE_PREFIX}${cfg.version}`;

/** True for requests the worker may answer: same-origin GETs outside the API (its origin and the `/v1/` paths). */
export function shouldHandle(
  req: { url: string; method: string; mode: string },
  cfg: SwConfig,
  selfOrigin: string,
): boolean {
  if (req.method !== 'GET') return false;
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return false;
  }
  // `ws:` and `wss:` URLs have their own scheme, hence never the page's http(s) origin.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.origin !== selfOrigin) return false;
  if (cfg.apiOrigin !== '' && url.origin === cfg.apiOrigin) return false;
  if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) return false;
  return true;
}

/** Stores the precache list, and nothing else, under this version's cache name. */
export async function installAssets(cfg: SwConfig, caches: CacheStorage): Promise<void> {
  const cache = await caches.open(cacheName(cfg));
  await cache.addAll(cfg.precache);
}

/** Deletes the caches of older versions. */
export async function activate(cfg: SwConfig, caches: CacheStorage): Promise<void> {
  const keep = cacheName(cfg);
  const names = await caches.keys();
  await Promise.all(names.filter((n) => n.startsWith(CACHE_PREFIX) && n !== keep).map((n) => caches.delete(n)));
}

/**
 * A precached file is served from the cache; a navigation falls back to the app shell (client-side routes). Anything
 * else goes to the network and is not cached; when that fails the answer is a network error.
 */
export async function respond(
  req: Request,
  cfg: SwConfig,
  caches: CacheStorage,
  fetchFn: typeof fetch,
): Promise<Response> {
  const cache = await caches.open(cacheName(cfg));
  const path = new URL(req.url).pathname;
  if (cfg.precache.includes(path)) {
    const hit = await cache.match(path);
    if (hit !== undefined) return hit;
  } else if (req.mode === 'navigate') {
    const shell = await cache.match(SHELL);
    if (shell !== undefined) return shell;
  }
  try {
    return await fetchFn(req);
  } catch {
    return Response.error();
  }
}
