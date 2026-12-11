import { createClient, createFetchTransport, type OrbitClient, type Store } from '@orbit/client-core';
import { apiBase } from '../config';

/**
 * The absolute base URL of the API. The fetch transport builds its WebSocket address with `new URL(base)`, which
 * throws for an empty or relative base, so a build without `VITE_ORBIT_API` (API on the page's own origin) or with a
 * path-only one (`/api`) is resolved against the page's origin here.
 */
export function resolveApiBase(configured: string, origin: string): string {
  const value = configured.trim();
  if (value === '') return origin;
  try {
    return new URL(value, `${origin}/`).href.replace(/\/+$/, '');
  } catch {
    return origin;
  }
}

/** The production `OrbitClient` over the app's store and the API (ruling R6); boot uses it as the default. */
export function createRealClient(store: Store): OrbitClient {
  return createClient({ store, transport: createFetchTransport(resolveApiBase(apiBase, globalThis.location.origin)) });
}
