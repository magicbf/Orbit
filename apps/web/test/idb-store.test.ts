import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageUnreadableError } from '../src/storage/errors';
import { eraseDatabase, IdbStore } from '../src/storage/idb-store';
import { runStoreContract } from './store-contract';

let counter = 0;
const opened: IdbStore[] = [];
const rawConnections: IDBDatabase[] = [];

/** A fresh database per test (fake-indexeddb lives for the whole file). */
function uniqueName(): string {
  counter += 1;
  return `orbit-test-${counter}`;
}

async function openStore(name: string = uniqueName()): Promise<IdbStore> {
  const store = await IdbStore.open(name);
  opened.push(store);
  return store;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const s of opened.splice(0)) s.close();
  for (const db of rawConnections.splice(0)) db.close();
});

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('request failed'));
  });
}

/** A second, unversioned connection to the same database: what someone with the profile files would read. */
async function rawOpen(name: string): Promise<IDBDatabase> {
  const db = await request(indexedDB.open(name));
  rawConnections.push(db);
  return db;
}

async function rawGet(db: IDBDatabase, store: 'kv' | 'meta', key: string): Promise<unknown> {
  return request(db.transaction(store).objectStore(store).get(key));
}

async function rawWrite(db: IDBDatabase, store: 'kv' | 'meta', op: (s: IDBObjectStore) => void): Promise<void> {
  const tx = db.transaction(store, 'readwrite');
  op(tx.objectStore(store));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('transaction failed'));
  });
}

interface RawRecord {
  iv: Uint8Array;
  data: Uint8Array;
}

/** Records come back from the structured clone in another realm: check the shape, not `instanceof`. */
function asRecord(value: unknown): RawRecord {
  const r = value as RawRecord;
  expect(ArrayBuffer.isView(r.iv)).toBe(true);
  expect(ArrayBuffer.isView(r.data)).toBe(true);
  return r;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function unreadable(reason: StorageUnreadableError['reason']) {
  return expect.objectContaining({ name: 'StorageUnreadableError', reason });
}

/** An `indexedDB` whose `open` request ends with the given event. */
function fakeFactory(event: 'error' | 'blocked'): IDBFactory {
  return {
    open() {
      const req = { error: new DOMException('denied', 'UnknownError') } as unknown as IDBOpenDBRequest;
      setTimeout(() => {
        const handler = event === 'error' ? req.onerror : req.onblocked;
        (handler as ((e: Event) => void) | null)?.(new Event(event));
      }, 0);
      return req;
    },
  } as unknown as IDBFactory;
}

runStoreContract('IdbStore', () => openStore());

describe('IdbStore', () => {
  it('values are not stored in the clear', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    const secret = '{"identity":"PLAINTEXT-MARKER-0123456789","note":"gëheim"}';
    await store.batch([{ type: 'put', key: 'identity/self', value: secret }]);

    const db = await rawOpen(name);
    const rec = asRecord(await rawGet(db, 'kv', 'identity/self'));
    expect(rec.iv.byteLength).toBe(12);
    // AES-GCM: ciphertext as long as the UTF-8 plaintext plus a 16-byte tag.
    expect(rec.data.byteLength).toBe(new TextEncoder().encode(secret).byteLength + 16);
    const bytes = new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
    for (const text of [new TextDecoder().decode(bytes), String.fromCharCode(...bytes), JSON.stringify(rec)]) {
      expect(text).not.toContain('PLAINTEXT-MARKER');
      expect(text).not.toContain('identity');
    }
    expect(Object.keys(rec).sort()).toEqual(['data', 'iv']);
  });

  it('the key is a non-extractable AES-GCM 256 key kept in meta', async () => {
    const name = uniqueName();
    await openStore(name);
    const db = await rawOpen(name);
    const key = (await rawGet(db, 'meta', 'key')) as CryptoKey;
    expect(key.type).toBe('secret');
    expect(key.extractable).toBe(false);
    expect(key.algorithm).toEqual({ name: 'AES-GCM', length: 256 });
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });

  it('a second open reuses the stored key', async () => {
    const name = uniqueName();
    const first = await openStore(name);
    await first.batch([{ type: 'put', key: 'a', value: 'still readable' }]);
    first.close();
    const second = await openStore(name);
    expect(await second.get('a')).toBe('still readable');
  });

  it('two writes of one value differ', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    const db = await rawOpen(name);
    await store.batch([{ type: 'put', key: 'same', value: 'one value' }]);
    const first = asRecord(await rawGet(db, 'kv', 'same'));
    await store.batch([{ type: 'put', key: 'same', value: 'one value' }]);
    const second = asRecord(await rawGet(db, 'kv', 'same'));
    expect(hex(second.iv)).not.toBe(hex(first.iv));
    expect(hex(second.data)).not.toBe(hex(first.data));
    expect(await store.get('same')).toBe('one value');
  });

  it('a record moved to another key fails to decrypt', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    await store.batch([{ type: 'put', key: 'contacts/alice', value: '{"trusted":true}' }]);
    const db = await rawOpen(name);
    const rec = await rawGet(db, 'kv', 'contacts/alice');
    await rawWrite(db, 'kv', (s) => s.put(rec, 'contacts/mallory'));

    await expect(store.get('contacts/mallory')).rejects.toEqual(unreadable('decrypt_failed'));
    await expect(store.list('contacts/')).rejects.toEqual(unreadable('decrypt_failed'));
    expect(await store.get('contacts/alice')).toBe('{"trusted":true}');
  });

  it('a tampered or corrupt record fails to decrypt', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    await store.batch([{ type: 'put', key: 't', value: 'tamper with me' }]);
    const db = await rawOpen(name);
    const rec = asRecord(await rawGet(db, 'kv', 't'));
    const flipped = new Uint8Array(rec.data);
    flipped[0] = flipped[0]! ^ 0x01;
    const corrupt: [string, unknown][] = [
      ['flipped', { iv: rec.iv, data: flipped }],
      ['short-iv', { iv: rec.iv.slice(0, 8), data: rec.data }],
      ['no-data', { iv: rec.iv }],
      ['string', 'tamper with me'],
      ['null', null],
    ];
    await rawWrite(db, 'kv', (s) => {
      for (const [key, value] of corrupt) s.put(value, key);
    });
    for (const [key] of corrupt) {
      await expect(store.get(key)).rejects.toEqual(unreadable('decrypt_failed'));
    }
  });

  it('a deleted key record gives missing_key', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    await store.batch([{ type: 'put', key: 'account', value: 'data' }]);
    const db = await rawOpen(name);
    await rawWrite(db, 'meta', (s) => s.delete('key'));

    await expect(store.get('account')).rejects.toEqual(unreadable('missing_key'));
    await expect(store.list('')).rejects.toEqual(unreadable('missing_key'));
    await expect(store.batch([{ type: 'put', key: 'more', value: 'x' }])).rejects.toEqual(unreadable('missing_key'));
  });

  it('open of a database with data but no key rejects missing_key and creates no key', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    await store.batch([{ type: 'put', key: 'account', value: 'data' }]);
    store.close();
    const db = await rawOpen(name);
    await rawWrite(db, 'meta', (s) => s.delete('key'));

    await expect(IdbStore.open(name)).rejects.toEqual(unreadable('missing_key'));
    expect(await rawGet(db, 'meta', 'key')).toBeUndefined();
    expect(await rawGet(db, 'kv', 'account')).toBeDefined();
  });

  it('open on an unavailable IndexedDB rejects unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);
    await expect(IdbStore.open(uniqueName())).rejects.toEqual(unreadable('unavailable'));

    vi.stubGlobal('indexedDB', {
      open() {
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
    });
    await expect(IdbStore.open(uniqueName())).rejects.toEqual(unreadable('unavailable'));

    vi.stubGlobal('indexedDB', fakeFactory('error'));
    await expect(IdbStore.open(uniqueName())).rejects.toEqual(unreadable('unavailable'));

    vi.stubGlobal('indexedDB', fakeFactory('blocked'));
    await expect(IdbStore.open(uniqueName())).rejects.toEqual(unreadable('unavailable'));

    const err = await IdbStore.open(uniqueName()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StorageUnreadableError);
    expect(err).toBeInstanceOf(Error);
  });

  it('batch durability option is strict', async () => {
    const store = await openStore();
    const spy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    await store.batch([
      { type: 'put', key: 'd/1', value: 'x' },
      { type: 'del', key: 'd/2' },
    ]);
    const writes = spy.mock.calls.filter((call) => call[1] === 'readwrite');
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[2]).toEqual({ durability: 'strict' });
    expect(await store.get('d/1')).toBe('x');
  });

  it('a failing transaction rejects the batch and writes nothing', async () => {
    const store = await openStore();
    await store.batch([{ type: 'put', key: 'f/0', value: 'before' }]);
    const realPut = IDBObjectStore.prototype.put;
    let calls = 0;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
      calls += 1;
      // The second put fails: the engine would abort the whole transaction (quota, disk error).
      if (calls === 2) this.transaction.abort();
      return realPut.call(this, value, key);
    });
    await expect(
      store.batch([
        { type: 'put', key: 'f/1', value: 'a' },
        { type: 'put', key: 'f/2', value: 'b' },
        { type: 'del', key: 'f/0' },
      ]),
    ).rejects.toThrow();
    vi.restoreAllMocks();
    expect(await store.list('f/')).toEqual([{ key: 'f/0', value: 'before' }]);
  });

  it('a value that is not well-formed UTF-16 is rejected before any write', async () => {
    const store = await openStore();
    const lone = String.fromCharCode(0xd800);
    await expect(
      store.batch([
        { type: 'put', key: 'ok', value: 'fine' },
        { type: 'put', key: 'bad', value: `x${lone}y` },
      ]),
    ).rejects.toThrow(TypeError);
    expect(await store.list('')).toEqual([]);
  });

  it('eraseDatabase removes the data and a new open starts empty', async () => {
    const name = uniqueName();
    const store = await openStore(name);
    await store.batch([{ type: 'put', key: 'account', value: 'data' }]);
    const db = await rawOpen(name);
    const oldRecord = await rawGet(db, 'kv', 'account');
    db.close();

    // The store is still open: erasing asks it to close (versionchange) instead of waiting forever.
    await eraseDatabase(name);
    await expect(store.get('account')).rejects.toThrow(/closed/);

    const fresh = await openStore(name);
    expect(await fresh.get('account')).toBeUndefined();
    expect(await fresh.list('')).toEqual([]);
    // A new key: a record written under the old one does not decrypt.
    const db2 = await rawOpen(name);
    await rawWrite(db2, 'kv', (s) => s.put(oldRecord, 'account'));
    await expect(fresh.get('account')).rejects.toEqual(unreadable('decrypt_failed'));
  });

  it('an IdbStore still opening steps aside for an erase instead of blocking it', async () => {
    const name = uniqueName();
    await openStore(name).then((s) => s.batch([{ type: 'put', key: 'account', value: 'data' }]));
    for (const s of opened.splice(0)) s.close();

    // The erase arrives while the open is reading the key: the connection exists, the store object does not yet.
    const opening = IdbStore.open(name).then(
      (s) => {
        opened.push(s);
        return s;
      },
      (err: unknown) => err,
    );
    const onBlocked = vi.fn();
    const erased = eraseDatabase(name, { onBlocked }).then(() => 'erased');
    const timeout = new Promise((resolve) => setTimeout(() => resolve('timed out'), 1000));
    expect(await Promise.race([erased, timeout])).toBe('erased');
    expect(onBlocked).not.toHaveBeenCalled();
    // Whatever the open made of it, nothing of the old data is readable through it.
    const outcome = await opening;
    if (outcome instanceof IdbStore) await expect(outcome.get('account')).rejects.toThrow(/closed/);
    else expect(outcome).toBeInstanceOf(Error);
  });

  it('eraseDatabase reports a connection that does not close as blocked and finishes once it closes', async () => {
    const name = uniqueName();
    await openStore(name).then((s) => s.batch([{ type: 'put', key: 'account', value: 'data' }]));
    for (const s of opened.splice(0)) s.close();
    const other = await rawOpen(name); // no versionchange handler: it stays open

    const onBlocked = vi.fn();
    let done = false;
    const erased = eraseDatabase(name, { onBlocked }).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(onBlocked).toHaveBeenCalledTimes(1));
    expect(done).toBe(false);

    other.close();
    await erased;
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(name);
  });

  it('open and eraseDatabase default to the orbit database', async () => {
    const store = await IdbStore.open();
    opened.push(store);
    await store.batch([{ type: 'put', key: 'x', value: 'y' }]);
    expect((await indexedDB.databases()).map((d) => d.name)).toContain('orbit');
    await eraseDatabase();
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain('orbit');
  });

  it('close then use rejects', async () => {
    const store = await openStore();
    await store.batch([{ type: 'put', key: 'a', value: 'b' }]);
    store.close();
    await expect(store.get('a')).rejects.toThrow(/closed/);
    await expect(store.list('')).rejects.toThrow(/closed/);
    await expect(store.batch([{ type: 'put', key: 'a', value: 'c' }])).rejects.toThrow(/closed/);
    store.close(); // idempotent
  });
});
