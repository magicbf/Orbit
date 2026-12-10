/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): runs a reduced `Store` contract of
 * `IdbStore` (order, atomic batch, AAD binding, erase) inside a real browser engine. Driven by `e2e/idb-store.spec.ts`;
 * each check returns plain data and the spec asserts on it.
 */
import { StorageUnreadableError } from '../src/storage/errors';
import { eraseDatabase, IdbStore } from '../src/storage/idb-store';

export interface OrderResult {
  inside: string[];
  listed: string[];
  all: string[];
  inserted: string[];
}

export interface AtomicResult {
  rejected: boolean;
  afterFailed: { key: string; value: string }[];
  concurrentValues: string[];
}

export interface AadResult {
  ivLength: number;
  plaintextVisible: boolean;
  movedError: string;
  original: string | undefined;
}

export interface EraseResult {
  oldStoreError: string;
  freshGet: string | undefined;
  freshList: number;
  databasesAfter: string[];
}

declare global {
  interface Window {
    idbSpike: {
      order(name: string): Promise<OrderResult>;
      atomic(name: string): Promise<AtomicResult>;
      aad(name: string): Promise<AadResult>;
      erase(name: string): Promise<EraseResult>;
    };
  }
}

const U = (code: number) => String.fromCharCode(code);

function describeError(err: unknown): string {
  if (err instanceof StorageUnreadableError) return `StorageUnreadableError:${err.reason}`;
  return err instanceof Error ? `${err.name}:${err.message}` : String(err);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('request failed'));
  });
}

async function withRaw<T>(name: string, fn: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await request(indexedDB.open(name));
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

window.idbSpike = {
  async order(name) {
    const store = await IdbStore.open(name);
    try {
      const inside = [
        'p/',
        'p/b',
        'p/a',
        'p/a/1',
        'p/Z',
        'p/é',
        'p/日本',
        'p/\u{1F600}',
        `p/${U(0xe000)}`,
        `p/${U(0xffff)}`,
        `p/${U(0xffff)}${U(0xffff)}z`,
      ];
      const outside = ['p', 'p.', 'p0', 'o/a', 'q/a', 'P/a', '', 'pp/'];
      const inserted = [...outside, ...inside];
      await store.batch(inserted.map((key) => ({ type: 'put' as const, key, value: `=${key}` })));
      const listed = await store.list('p/');
      const all = await store.list('');
      for (const e of [...listed, ...all]) if (e.value !== `=${e.key}`) throw new Error('value mismatch');
      return { inside, listed: listed.map((e) => e.key), all: all.map((e) => e.key), inserted };
    } finally {
      store.close();
    }
  },

  async atomic(name) {
    const store = await IdbStore.open(name);
    try {
      await store.batch([{ type: 'put', key: 'keep', value: 'kept' }]);
      let rejected = false;
      try {
        await store.batch([
          { type: 'put', key: 'new', value: 'n' },
          { type: 'del', key: 'keep' },
          { type: 'put', key: 7, value: 'x' } as unknown as { type: 'put'; key: string; value: string },
        ]);
      } catch {
        rejected = true;
      }
      const afterFailed = await store.list('');
      const keys = ['c/1', 'c/2', 'c/3', 'c/4', 'c/5'];
      await Promise.all(
        Array.from({ length: 8 }, (_, w) =>
          store.batch(keys.map((key) => ({ type: 'put' as const, key, value: `w${w}` }))),
        ),
      );
      const concurrentValues = (await store.list('c/')).map((e) => e.value);
      return { rejected, afterFailed, concurrentValues };
    } finally {
      store.close();
    }
  },

  async aad(name) {
    const store = await IdbStore.open(name);
    try {
      await store.batch([{ type: 'put', key: 'contacts/alice', value: 'PLAINTEXT-MARKER' }]);
      const { ivLength, plaintextVisible } = await withRaw(name, async (db) => {
        const rec = (await request(db.transaction('kv').objectStore('kv').get('contacts/alice'))) as {
          iv: Uint8Array;
          data: Uint8Array;
        };
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(rec, 'contacts/mallory');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
        });
        return {
          ivLength: rec.iv.byteLength,
          plaintextVisible: new TextDecoder().decode(rec.data).includes('PLAINTEXT-MARKER'),
        };
      });
      const movedError = await store.get('contacts/mallory').then(
        () => 'no error',
        (err: unknown) => describeError(err),
      );
      return { ivLength, plaintextVisible, movedError, original: await store.get('contacts/alice') };
    } finally {
      store.close();
    }
  },

  async erase(name) {
    const store = await IdbStore.open(name);
    await store.batch([{ type: 'put', key: 'account', value: 'data' }]);
    // The store stays open: erasing must not wait on it.
    await eraseDatabase(name);
    const oldStoreError = await store.get('account').then(
      () => 'no error',
      (err: unknown) => describeError(err),
    );
    const databasesAfter = (await indexedDB.databases()).map((d) => d.name ?? '');
    const fresh = await IdbStore.open(name);
    try {
      const freshGet = await fresh.get('account');
      return { oldStoreError, freshGet, freshList: (await fresh.list('')).length, databasesAfter };
    } finally {
      fresh.close();
      await eraseDatabase(name);
    }
  },
};
