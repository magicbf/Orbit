import { eraseDatabase } from '../storage/idb-store';
import type { Session } from './session';

/** The appearance preferences survive an erase (spec §4.3: they are not account data). */
const KEPT_KEYS = new Set(['orbit.theme', 'orbit.amoled', 'orbit.stars']);

/** Another tab keeps the database open, so it cannot be deleted yet. */
export class EraseBlockedError extends Error {
  constructor() {
    super('Close the other Orbit tabs in this browser, then try again.');
    this.name = 'EraseBlockedError';
  }
}

export interface EraseOptions {
  /** The running session, if any: its client signs this device out on the server and wipes the store first. */
  session?: Session;
  /** Closes this tab's open store, so the deletion is not blocked by it. */
  closeStore?: () => void;
  /** Starts the app afresh once erased. Default `location.reload()`. */
  reload?: () => void;
}

function clearStorage(storage: Storage | undefined, keep: (key: string) => boolean): void {
  if (storage === undefined) return;
  try {
    for (const key of Object.keys(storage)) if (!keep(key)) storage.removeItem(key);
  } catch {
    // Storage blocked: nothing of ours can be in it.
  }
}

function webStorage(name: 'localStorage' | 'sessionStorage'): Storage | undefined {
  try {
    return globalThis[name];
  } catch {
    return undefined;
  }
}

/**
 * "Erase this browser" (spec §4.4): `logout({ wipe: true })` when a client exists (it removes this device on the
 * server; a failure, such as being offline, does not stop the local erase), closes the open store, deletes the
 * database, clears web storage except the appearance preferences, then reloads.
 *
 * Rejects with `EraseBlockedError` when another connection keeps the database open; the deletion still waits for it,
 * and once that connection closes the page reloads. Any other failure rejects and does not reload.
 */
export async function eraseBrowser(opts: EraseOptions = {}): Promise<void> {
  const reload = opts.reload ?? ((): void => globalThis.location.reload());
  if (opts.session !== undefined) {
    const { session } = opts;
    try {
      await session.client.account.logout({ wipe: true });
    } catch {
      // Offline, or the store is unreadable: the local erase below still removes everything.
    }
    session.dispose();
  }
  opts.closeStore?.();

  let blocked = false;
  let reportBlocked: (err: EraseBlockedError) => void = () => {};
  const whenBlocked = new Promise<never>((_resolve, reject) => {
    reportBlocked = reject;
  });
  const erased = eraseDatabase(undefined, {
    onBlocked: () => {
      blocked = true;
      reportBlocked(new EraseBlockedError());
    },
  }).then(() => {
    clearStorage(webStorage('localStorage'), (key) => KEPT_KEYS.has(key));
    clearStorage(webStorage('sessionStorage'), () => false);
  });
  // Blocked: the caller learns now; the deletion goes on and the page reloads when it completes.
  erased.then(
    () => {
      if (blocked) reload();
    },
    () => {},
  );
  await Promise.race([erased, whenBlocked]);
  reload();
}
