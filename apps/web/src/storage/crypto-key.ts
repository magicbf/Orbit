import { StorageUnreadableError } from './errors';

/** Object stores of the Orbit database: `kv` (key string to encrypted record) and `meta` (the `CryptoKey`). */
export const KV_STORE = 'kv';
export const META_STORE = 'meta';
/** The record in `meta` that holds the value encryption key. */
export const KEY_RECORD = 'key';

/** AES-GCM 256, generated non-extractable: a structured clone into IndexedDB keeps it non-extractable. */
async function generateKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** The stored key, checked to be one: anything else in its place cannot decrypt the data. */
export function asCryptoKey(value: unknown): CryptoKey {
  if (value === undefined) throw new StorageUnreadableError('missing_key');
  if (!(value instanceof CryptoKey)) throw new StorageUnreadableError('decrypt_failed');
  return value;
}

/**
 * The database's value key, created on first run. In one `readwrite` transaction over both stores: a stored key is
 * returned as is; with no key, an empty `kv` gets a fresh key, while a `kv` that holds data is `missing_key` (a new key
 * would orphan that data and let a fresh account start over it). Two tabs opening at once agree on one key.
 */
export async function loadOrCreateKey(db: IDBDatabase): Promise<CryptoKey> {
  const fresh = await generateKey();
  let found: unknown;
  let hasData = false;
  await new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction([KV_STORE, META_STORE], 'readwrite', { durability: 'strict' });
    } catch (err) {
      // The connection closed meanwhile (an erase in another tab asked it to step aside).
      reject(new StorageUnreadableError('unavailable', { cause: err }));
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(new StorageUnreadableError('unavailable', { cause: tx.error }));
    const meta = tx.objectStore(META_STORE);
    const keyReq = meta.get(KEY_RECORD);
    keyReq.onsuccess = () => {
      found = keyReq.result;
      if (found !== undefined) return;
      const countReq = tx.objectStore(KV_STORE).count();
      countReq.onsuccess = () => {
        hasData = countReq.result > 0;
        if (!hasData) meta.add(fresh, KEY_RECORD);
      };
    };
  });
  if (found !== undefined) return asCryptoKey(found);
  if (hasData) throw new StorageUnreadableError('missing_key');
  return fresh;
}
