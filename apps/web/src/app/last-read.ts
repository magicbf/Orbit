import type { Store } from '@orbit/client-core';

/** Where the user stopped reading each conversation: the `cursor` of the last message read. */
export interface LastReadStore {
  get(u: string): Promise<string | undefined>;
  set(u: string, cursor: string): Promise<void>;
}

const PREFIX = 'web/lastread/';

/**
 * A `LastReadStore` in the app's encrypted store, under `web/lastread/<username>` (values are JSON strings, as every
 * value in the store). A value that does not parse to a string reads as never read.
 */
export function createLastReadStore(store: Store): LastReadStore {
  return {
    async get(u) {
      const text = await store.get(PREFIX + u);
      if (text === undefined) return undefined;
      try {
        const value: unknown = JSON.parse(text);
        return typeof value === 'string' ? value : undefined;
      } catch {
        return undefined;
      }
    },
    async set(u, cursor) {
      await store.batch([{ type: 'put', key: PREFIX + u, value: JSON.stringify(cursor) }]);
    },
  };
}
