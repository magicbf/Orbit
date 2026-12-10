import type { OrbitClient, Store } from '@orbit/client-core';
import { StorageUnreadableError, type StorageUnreadableReason } from '../storage/errors';
import { IdbStore } from '../storage/idb-store';
import { eraseBrowser } from './erase';
import { createLastReadStore } from './last-read';
import { createRealClient } from './real-client';
import { createSession, type Session } from './session';
import { createTabLock, TabLockUnsupportedError, type TabLock } from './tab-lock';

export interface BootDeps {
  /** Default: `IdbStore.open()`. Called only once this tab holds the lock. */
  openStore?: () => Promise<Store>;
  /** Default: `createTabLock()` over `navigator.locks` and `BroadcastChannel`. */
  tabLock?: TabLock;
  /** Default: `createRealClient`. */
  createClient?: (store: Store) => OrbitClient;
  /** Another tab holds the lock: this one waits for it (the app shows the other-tab screen). */
  onWaiting?: () => void;
  /** The lock went to another tab after `bootApp` resolved; the session is stopped, disposed and its store closed. */
  onLost?: () => void;
  /** Starts the app afresh (`createBoot` only: retry with a session, "Use Orbit here" after `replaced`, erase). */
  reload?: () => void;
}

/** The lock went to another tab while `bootApp` ran: what it had opened is stopped and closed. */
export class TabLockLostError extends Error {
  constructor() {
    super('Orbit was opened in another tab');
    this.name = 'TabLockLostError';
  }
}

const defaultReload = (): void => globalThis.location.reload();
const defaultOpenStore = (): Promise<Store> => IdbStore.open();

function closeStore(store: Store | undefined): void {
  (store as { close?: () => void } | undefined)?.close?.();
}

/**
 * The app's start (spec §4.2): waits for the tab lock, then opens the store, builds the client and the session and
 * boots it. The store is never opened before the lock is held.
 *
 * - A `StorageUnreadableError` from `session.boot()` gives the session in phase `storage_unreadable`; one from
 *   `openStore` rejects (there is no session), as does any other failure, after closing what was opened.
 * - Losing the lock (another tab's "Use Orbit here") waits for the boot step in flight, then shows `other_tab`, stops
 *   the client, disposes the session and closes the store, so this tab writes nothing more; only then is the lock
 *   released. Lost before `bootApp` resolved, it rejects with `TabLockLostError`; lost later, `onLost` is called.
 */
export async function bootApp(deps: BootDeps = {}): Promise<Session> {
  const lock = deps.tabLock ?? createTabLock();
  const openStore = deps.openStore ?? defaultOpenStore;
  const makeClient = deps.createClient ?? createRealClient;

  await lock.acquire(deps.onWaiting === undefined ? {} : { onWaiting: deps.onWaiting });
  // A takeover can arrive right at the grant: the lock is gone again before anything was opened.
  if (!lock.held) throw new TabLockLostError();

  let lost = false;
  let returned = false;
  /** The boot step in flight; a takeover waits for it before stopping what it started. */
  let step: Promise<unknown> = Promise.resolve();
  let store: Store | undefined;
  let session: Session | undefined;
  const offLost = lock.onLost(async () => {
    lost = true;
    offLost();
    await step.catch(() => {});
    // Without a session, bootApp itself closes the store it opened (it sees `lost` and rejects).
    if (session !== undefined) {
      session.setPhase('other_tab');
      await session.client.stop().catch(() => {});
      session.dispose();
      closeStore(store);
    }
    if (returned) deps.onLost?.();
  });

  try {
    const opening = openStore();
    step = opening;
    store = await opening;
    if (lost) throw new TabLockLostError();
    const client = makeClient(store);
    session = createSession({ client, lastRead: createLastReadStore(store) });
    const booting = session.boot();
    step = booting;
    try {
      await booting;
    } catch (err) {
      if (!(err instanceof StorageUnreadableError) || lost) throw err;
      session.setPhase('storage_unreadable', { unreadableReason: err.reason });
    }
    if (lost) throw new TabLockLostError();
    returned = true;
    return session;
  } catch (err) {
    if (lost) {
      // The takeover stops and closes a session it finds; what came before one is closed here.
      if (session === undefined) closeStore(store);
      throw new TabLockLostError();
    }
    offLost();
    if (session !== undefined) {
      session.dispose();
      await session.client.stop().catch(() => {});
    }
    closeStore(store);
    throw err;
  }
}

/** What the app shows before (or instead of) a session. */
export type BootState =
  | { status: 'starting' }
  /** Another tab holds the lock. */
  | { status: 'waiting' }
  /** The store could not be opened readably: erase only (and retry for `unavailable`). */
  | { status: 'unreadable'; reason: StorageUnreadableReason }
  /** `unsupported`: no Web Locks; `error`: anything else (retry). No client was started. */
  | { status: 'failed'; reason: 'unsupported' | 'error' }
  | { status: 'ready'; session: Session };

/** The boot as the UI sees it: a small external store (read with `useSyncExternalStore`) and its actions. */
export interface Boot {
  getSnapshot(): BootState;
  subscribe(fn: () => void): () => void;
  /** Runs `bootApp` once; later calls do nothing. */
  start(): void;
  /** After a failure: boots again. With a session: reloads. */
  retry(): void;
  /** "Use Orbit here": asks the holder to give way; when this tab holds the lock itself (the server's `replaced`), reloads. */
  useHere(): void;
  /** "Erase this browser" with this boot's session and store. */
  erase(): Promise<void>;
}

function stateFor(err: unknown): BootState {
  if (err instanceof TabLockUnsupportedError) return { status: 'failed', reason: 'unsupported' };
  if (err instanceof TabLockLostError) return { status: 'waiting' };
  if (err instanceof StorageUnreadableError) return { status: 'unreadable', reason: err.reason };
  return { status: 'failed', reason: 'error' };
}

export function createBoot(deps: BootDeps = {}): Boot {
  const lock = deps.tabLock ?? createTabLock();
  const reload = deps.reload ?? defaultReload;
  const open = deps.openStore ?? defaultOpenStore;
  let store: Store | undefined;
  const openStore = async (): Promise<Store> => {
    store = await open();
    return store;
  };

  let state: BootState = { status: 'starting' };
  const subscribers = new Set<() => void>();
  const set = (next: BootState): void => {
    state = next;
    for (const fn of [...subscribers]) fn();
  };

  let started = false;
  let running = false;
  /** Boot again once the run in flight has ended (the lock was lost during it). */
  let again = false;

  /**
   * A boot. After a takeover this tab waits on the other-tab screen with a queued lock request and boots again IN PLACE
   * when it is granted (the user's own "Use Orbit here", or the other tab closing): a fresh store, client and session,
   * no reload, so the lock is never dropped and re-contended.
   */
  const run = (): void => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    bootApp({
      openStore,
      tabLock: lock,
      onWaiting: () => set({ status: 'waiting' }),
      onLost: () => {
        set({ status: 'waiting' });
        run();
      },
      ...(deps.createClient === undefined ? {} : { createClient: deps.createClient }),
    })
      .then(
        (session) => set({ status: 'ready', session }),
        (err: unknown) => {
          store = undefined;
          set(stateFor(err));
          if (err instanceof TabLockLostError) again = true;
        },
      )
      .finally(() => {
        running = false;
        if (again) {
          again = false;
          run();
        }
      });
  };

  return {
    getSnapshot: () => state,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    start() {
      if (started) return;
      started = true;
      run();
    },
    retry() {
      if (state.status === 'ready') {
        reload();
        return;
      }
      set({ status: 'starting' });
      run();
    },
    useHere() {
      if (lock.held) reload();
      else lock.requestTakeover();
    },
    erase() {
      return eraseBrowser({
        ...(state.status === 'ready' ? { session: state.session } : {}),
        closeStore: () => closeStore(store),
        reload,
      });
    },
  };
}
