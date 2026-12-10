import { createClient, createFetchTransport, type OrbitClient, type Store } from '@orbit/client-core';
import { apiBase } from '../config';

/**
 * The production `OrbitClient` over the app's store and the API at `apiBase` (ruling R6). Task 15 finishes the wiring
 * (transport options, checks against the running server); boot uses it as the default.
 */
export function createRealClient(store: Store): OrbitClient {
  return createClient({ store, transport: createFetchTransport(apiBase) });
}
