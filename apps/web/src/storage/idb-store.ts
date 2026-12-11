import type { Store, StoreOp } from '@orbit/client-core';
import { asCryptoKey, KEY_RECORD, KV_STORE, loadOrCreateKey, META_STORE } from './crypto-key';
import { StorageUnreadableError } from './errors';

const DEFAULT_NAME = 'orbit';
const DB_VERSION = 1;
const IV_BYTES = 12;
/** The highest UTF-16 code unit: `[prefix, prefix + LAST_UNIT]` holds every key starting with `prefix` but those that
 * continue past a U+FFFF right after it, which `list` collects with a cursor. */
const LAST_UNIT = String.fromCharCode(0xffff);
/** Lone surrogates do not survive UTF-8: such a value is refused instead of being changed on the way to disk. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** What a `kv` record holds: a fresh IV and the AES-GCM ciphertext (with its tag) of the UTF-8 value. */
interface EncryptedRecord {
  iv: Uint8Array<ArrayBuffer>;
  data: Uint8Array<ArrayBuffer>;
}

function closedError(): Error {
  return new Error('IdbStore is closed');
}

function factory(): IDBFactory {
  const f = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (f === undefined || f === null) throw new StorageUnreadableError('unavailable');
  return f;
}

/** The key name as additional authenticated data, as its UTF-16 code units (exact for every string). */
function aad(key: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(key.length * 2);
  for (let i = 0; i < key.length; i += 1) {
    const unit = key.charCodeAt(i);
    out[2 * i] = unit & 0xff;
    out[2 * i + 1] = unit >>> 8;
  }
  return out;
}

async function encrypt(cryptoKey: CryptoKey, key: string, value: string): Promise<EncryptedRecord> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(key) },
    cryptoKey,
    encoder.encode(value),
  );
  return { iv, data: new Uint8Array(data) };
}

/** A copy as a plain `Uint8Array` (a record may come from another realm or hold a view into a larger buffer). */
function bytes(value: unknown, length?: number): Uint8Array<ArrayBuffer> | undefined {
  if (!ArrayBuffer.isView(value)) return undefined;
  if (length !== undefined && value.byteLength !== length) return undefined;
  return new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
}

async function decrypt(cryptoKey: CryptoKey, key: string, record: unknown): Promise<string> {
  type Fields = Partial<Record<keyof EncryptedRecord, unknown>>;
  const r = (typeof record === 'object' && record !== null ? record : {}) as Fields;
  const iv = bytes(r.iv, IV_BYTES);
  const data = bytes(r.data);
  if (iv === undefined || data === undefined) throw new StorageUnreadableError('decrypt_failed');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(key) }, cryptoKey, data);
    return decoder.decode(plain);
  } catch (err) {
    throw new StorageUnreadableError('decrypt_failed', { cause: err });
  }
}

/** Resolves when the transaction commits; rejects when it aborts (a failed request, quota, an explicit abort). */
function completion(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

/** Ops are checked before anything is encrypted or written, so a bad op leaves the store untouched. */
function validate(ops: StoreOp[]): void {
  if (!Array.isArray(ops)) throw new TypeError('invalid store op');
  for (const op of ops) {
    const o = op as { type?: unknown; key?: unknown; value?: unknown };
    if (typeof o.key !== 'string') throw new TypeError('invalid store op');
    if (o.type === 'put') {
      if (typeof o.value !== 'string') throw new TypeError('invalid store op');
      if (LONE_SURROGATE.test(o.value)) throw new TypeError('store value is not well-formed UTF-16');
    } else if (o.type !== 'del') {
      throw new TypeError('invalid store op');
    }
  }
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory().open(name, DB_VERSION);
    } catch (err) {
      reject(err instanceof StorageUnreadableError ? err : new StorageUnreadableError('unavailable', { cause: err }));
      return;
    }
    let settled = false;
    const fail = () => {
      if (settled) return;
      settled = true;
      reject(new StorageUnreadableError('unavailable', { cause: req.error }));
    };
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE);
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
    };
    req.onsuccess = () => {
      // Opened after being reported blocked: nobody holds this connection, so it is let go.
      if (settled) {
        req.result.close();
        return;
      }
      settled = true;
      const db = req.result;
      // Until the store object takes it over (its constructor replaces this handler), a connection still reading its
      // key steps aside for an erase or upgrade in another tab; otherwise that request would stay blocked.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = fail;
    req.onblocked = fail;
  });
}

/**
 * The `Store` of `@orbit/client-core` over IndexedDB, encrypted at rest: database `orbit` (by default), object stores
 * `kv` (key string to `{ iv, data }`) and `meta` (the non-extractable AES-GCM 256 key). Each value gets a fresh 96-bit
 * IV, and its key name is the additional authenticated data, so a value moved to another key does not decrypt. Key
 * names are stored in the clear (prefix listing needs them). The key is read with every operation, so a database whose
 * key went missing reports `missing_key` instead of writing under a key nobody has.
 *
 * Two differences from `MemoryStore` callers should know:
 * - Concurrent `batch` calls have no defined commit order: each encrypts first and opens its write transaction
 *   afterwards, so a later call can commit before an earlier one. client-core serialises its writes (one queue), which
 *   is what makes this safe; any other writer must await one batch before starting the next on the same keys.
 * - A value holding a lone surrogate is refused with a `TypeError` before anything is written (it cannot survive
 *   UTF-8), where `MemoryStore` stores any string as is.
 */
export class IdbStore implements Store {
  private closed = false;

  private constructor(private readonly db: IDBDatabase) {
    // Another tab erasing (or upgrading) the database: step aside instead of blocking it.
    db.onversionchange = () => this.close();
    db.onclose = () => {
      this.closed = true;
    };
  }

  /** Opens (creating on first run) the database and its key. Rejects with `StorageUnreadableError`. */
  static async open(name: string = DEFAULT_NAME): Promise<IdbStore> {
    const db = await openDatabase(name);
    try {
      await loadOrCreateKey(db);
    } catch (err) {
      db.close();
      throw err;
    }
    return new IdbStore(db);
  }

  async get(key: string): Promise<string | undefined> {
    const tx = this.transaction('readonly');
    const keyReq = tx.objectStore(META_STORE).get(KEY_RECORD);
    const recordReq = tx.objectStore(KV_STORE).get(key);
    await completion(tx);
    const cryptoKey = asCryptoKey(keyReq.result);
    const record: unknown = recordReq.result;
    return record === undefined ? undefined : decrypt(cryptoKey, key, record);
  }

  async list(prefix: string): Promise<{ key: string; value: string }[]> {
    const tx = this.transaction('readonly');
    const keyReq = tx.objectStore(META_STORE).get(KEY_RECORD);
    const kv = tx.objectStore(KV_STORE);
    const range = IDBKeyRange.bound(prefix, prefix + LAST_UNIT);
    const keysReq = kv.getAllKeys(range);
    const recordsReq = kv.getAll(range);
    // Keys above the range that still start with the prefix (`prefix` + U+FFFF + more): almost always none.
    const tail: { key: string; record: unknown }[] = [];
    const cursorReq = kv.openCursor(IDBKeyRange.lowerBound(prefix + LAST_UNIT, true));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor === null || typeof cursor.key !== 'string' || !cursor.key.startsWith(prefix)) return;
      tail.push({ key: cursor.key, record: cursor.value });
      cursor.continue();
    };
    await completion(tx);

    const cryptoKey = asCryptoKey(keyReq.result);
    const entries = keysReq.result.map((key, i) => ({ key: key as string, record: recordsReq.result[i] as unknown }));
    entries.push(...tail);
    return Promise.all(entries.map(async ({ key, record }) => ({ key, value: await decrypt(cryptoKey, key, record) })));
  }

  /** One `readwrite` transaction with strict durability: resolved means on disk, and a failure writes nothing. */
  async batch(ops: StoreOp[]): Promise<void> {
    if (this.closed) throw closedError();
    validate(ops);
    if (ops.length === 0) return;

    const keyTx = this.transaction('readonly');
    const keyReq = keyTx.objectStore(META_STORE).get(KEY_RECORD);
    await completion(keyTx);
    const cryptoKey = asCryptoKey(keyReq.result);
    // Encrypted before the write transaction opens: it would commit on its own while awaiting WebCrypto.
    const prepared = await Promise.all(
      ops.map(async (op) =>
        op.type === 'put' ? { key: op.key, record: await encrypt(cryptoKey, op.key, op.value) } : { key: op.key },
      ),
    );

    const tx = this.transaction('readwrite', KV_STORE);
    const committed = completion(tx);
    try {
      const kv = tx.objectStore(KV_STORE);
      for (const p of prepared) {
        if ('record' in p) kv.put(p.record, p.key);
        else kv.delete(p.key);
      }
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Already aborted or finished.
      }
      await committed.catch(() => undefined);
      throw err;
    }
    await committed;
  }

  /** Closes the connection; later calls reject. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private transaction(mode: 'readonly'): IDBTransaction;
  private transaction(mode: 'readwrite', store: typeof KV_STORE): IDBTransaction;
  private transaction(mode: IDBTransactionMode, store?: string): IDBTransaction {
    if (this.closed) throw closedError();
    try {
      return mode === 'readwrite'
        ? this.db.transaction(store ?? KV_STORE, 'readwrite', { durability: 'strict' })
        : this.db.transaction([KV_STORE, META_STORE], mode);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'InvalidStateError') throw closedError();
      throw err;
    }
  }
}

export interface EraseDatabaseOptions {
  /**
   * Called (once) when another connection does not close on `versionchange` (an older Orbit tab, a tab of another
   * app version): the deletion waits for it, and the promise resolves once that connection has closed.
   */
  onBlocked?: () => void;
}

/**
 * Deletes the database. An open `IdbStore` (in this tab or another, also one still opening) closes itself on the
 * `versionchange` this causes; the promise resolves once the database is gone. A connection that stays open is
 * reported through `onBlocked`, and the promise then waits for it.
 */
export function eraseDatabase(name: string = DEFAULT_NAME, opts: EraseDatabaseOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory().deleteDatabase(name);
    } catch (err) {
      reject(err instanceof StorageUnreadableError ? err : new StorageUnreadableError('unavailable', { cause: err }));
      return;
    }
    req.onsuccess = () => resolve();
    req.onerror = () => reject(new StorageUnreadableError('unavailable', { cause: req.error }));
    // `blocked`: a connection has not closed yet; the request completes once it has.
    let reported = false;
    req.onblocked = () => {
      if (reported) return;
      reported = true;
      opts.onBlocked?.();
    };
  });
}
