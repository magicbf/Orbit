export type Persistence = 'unknown' | 'kept' | 'refused';

/**
 * Asks the browser to keep this site's data (a browser that already agreed answers at once). Best effort: a browser
 * without the API, or one that throws, gives `unknown`; there is no UI for a refusal here (Settings shows the state).
 */
export async function requestPersistence(): Promise<Persistence> {
  const storage = typeof navigator === 'undefined' ? undefined : (navigator.storage as StorageManager | undefined);
  if (storage === undefined || typeof storage.persisted !== 'function' || typeof storage.persist !== 'function') return 'unknown';
  try {
    if (await storage.persisted()) return 'kept';
    return (await storage.persist()) ? 'kept' : 'refused';
  } catch {
    return 'unknown';
  }
}
