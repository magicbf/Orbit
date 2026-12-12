import { eraseDatabase } from '../storage/idb-store';
import { StorageUnreadableError } from '../storage/errors';
import type { Session } from './session';

/** The appearance preferences survive an erase (spec §4.3: they are not account data). */
const KEPT_KEYS = new Set(['orbit.theme', 'orbit.amoled', 'orbit.stars']);

/** How long the server sign-out may take before the local erase goes on without it. */
export const LOGOUT_TIMEOUT_MS = 10_000;

/** Another tab keeps the database open, so it cannot be deleted yet. */
export class EraseBlockedError extends Error {
  constructor() {
    super('Close the other Orbit tabs in this browser, then try again.');
    this.name = 'EraseBlockedError';
  }
}

/**
 * The server could not be reached when this device signed out, so it stays in the account's device list until it is
 * removed from another device. Thrown by `eraseBrowser` after the local sign-out and before anything is wiped; the
 * caller asks the user, then calls exactly one of the two:
 * - `proceed`: erase anyway (wipes the store, deletes the database and reloads, as `eraseBrowser` does);
 * - `cancel`: keep the data; this device is already signed out locally, so the app returns to the sign-in screen with
 *   the store intact (the device that is still listed is removed the next time this browser signs in).
 */
export class ServerUnreachableError extends Error {
  constructor(
    readonly proceed: () => Promise<void>,
    readonly cancel: () => Promise<void>,
  ) {
    super('The server could not be reached.');
    this.name = 'ServerUnreachableError';
  }
}

export interface EraseOptions {
  /** The running session, if any: its client signs this device out on the server and wipes the store first. */
  session?: Session;
  /** Closes this tab's open store, so the deletion is not blocked by it. */
  closeStore?: () => void;
  /** Starts the app afresh once erased. Default `location.reload()`. */
  reload?: () => void;
  /** Runs `fn` after `ms`; returns a cancel function. Default `setTimeout`. Caps the sign-out. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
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

/** Wipes the client's store; a failure, or a client that cannot answer, stops it instead (the database goes anyway). */
async function wipeClient(session: Session): Promise<void> {
  try {
    await session.client.account.logout({ wipe: true });
  } catch {
    await session.client.stop().catch(() => {});
  }
}

/**
 * "Erase this browser" (spec §4.4): `logout()` when a client exists (it removes this device on the server and signs
 * it out here; a failure, such as being offline, or no answer within `LOGOUT_TIMEOUT_MS`, does not stop the local
 * erase: the client is stopped and the erase goes on). When the report says the server was not reached (`server:
 * false`) it rejects with `ServerUnreachableError` before wiping anything, so the caller can warn first. Then the
 * client's store is wiped, the open store is closed, the database deleted, web storage cleared except the appearance
 * preferences, and the page reloaded.
 *
 * Rejects with `EraseBlockedError` when another connection keeps the database open; the deletion still waits for it,
 * and once that connection closes the page reloads. Any other failure rejects and does not reload.
 */
export async function eraseBrowser(opts: EraseOptions = {}): Promise<void> {
  const reload = opts.reload ?? ((): void => globalThis.location.reload());
  if (opts.session !== undefined) {
    const { session } = opts;
    const setTimer = opts.setTimer ?? defaultSetTimer;
    let cancel = (): void => {};
    const timedOut = new Promise<{ server: boolean }>((resolve) => {
      cancel = setTimer(() => {
        timeout = true;
        resolve({ server: false });
      }, LOGOUT_TIMEOUT_MS);
    });
    let timeout = false;
    let report: { server: boolean } | null = null;
    try {
      report = await Promise.race([session.client.account.logout(), timedOut]);
      // A sign-out that never answered: the client may still be running it, so stop it before anything else.
      if (timeout) await session.client.stop().catch(() => {});
    } catch {
      // Offline, too slow, or the store is unreadable: the local erase below still removes everything. The client
      // may still be running (a refused logout does not stop it): stop it before its store goes.
      await session.client.stop().catch(() => {});
    } finally {
      cancel();
    }
    if (report !== null && !report.server) {
      throw new ServerUnreachableError(
        async () => {
          // A timed-out sign-out may still hold the client's queue: its store goes with the database instead.
          if (!timeout) await wipeClient(session);
          session.dispose();
          await removeEverything(opts, reload);
        },
        async () => {
          try {
            await session.boot();
          } catch (e) {
            session.setPhase('storage_unreadable', { unreadableReason: e instanceof StorageUnreadableError ? e.reason : 'unavailable' });
          }
        },
      );
    }
    if (report !== null) await wipeClient(session);
    session.dispose();
  }
  await removeEverything(opts, reload);
}

async function removeEverything(opts: EraseOptions, reload: () => void): Promise<void> {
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
