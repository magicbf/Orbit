/**
 * One tab drives the account (spec §4.2). client-core keeps its ratchet state in memory and assumes it is the only
 * writer of its store, so a tab opens the store and runs a client only while it holds the Web Lock `orbit-account`.
 * Other tabs keep a queued request and take over when the holder's tab closes (the browser drops its lock), or at
 * once when the user asks: `requestTakeover` posts `{ type: 'takeover', to }` on the `BroadcastChannel`
 * `orbit-account`, addressed to the holder's Web Locks `clientId` (from `locks.query()`), so a tab that is granted the
 * lock while the message is on its way does not take it as meant for itself; the holder runs its `onLost` callbacks
 * (stop the client), then releases.
 */

export const TAB_LOCK_NAME = 'orbit-account';

/** The browser has no Web Locks: Orbit cannot make sure only one tab runs the account, so it does not run. */
export class TabLockUnsupportedError extends Error {
  constructor() {
    super('This browser does not support Web Locks, which Orbit needs to run in one tab at a time.');
    this.name = 'TabLockUnsupportedError';
  }
}

export interface TabLock {
  /**
   * Resolves when this tab holds the lock; stays queued while another tab holds it (`onWaiting` is called once then).
   * Calling it again while queued returns the same promise; while held it resolves at once.
   */
  acquire(o?: { onWaiting?: () => void }): Promise<void>;
  /**
   * Another tab took over (only possible through its `requestTakeover`). `held` is already false when `fn` runs; the
   * lock is released once every callback (and the promise it returns) has settled, so the client can stop first.
   */
  onLost(fn: () => void | Promise<void>): () => void;
  /** Asks the holder (through the BroadcastChannel) to stop its client and release. */
  requestTakeover(): void;
  /** Releases the lock if held (a queued request is not withdrawn). */
  release(): void;
  readonly held: boolean;
}

interface TakeoverMessage {
  type: 'takeover';
  /** The `clientId` of the holder the request is for; absent when it is unknown (any holder then gives way). */
  to?: string;
}

const isTakeover = (data: unknown): data is TakeoverMessage =>
  typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'takeover';

function defaultChannel(name: string): BroadcastChannel | null {
  return typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null;
}

export function createTabLock(deps: { locks?: LockManager; channel?: (name: string) => BroadcastChannel } = {}): TabLock {
  // Read when used, not at import: absent (an old browser, jsdom), acquiring rejects.
  const locks = (): LockManager | undefined => deps.locks ?? (globalThis.navigator as Navigator | undefined)?.locks;
  const channel = (deps.channel ?? defaultChannel)(TAB_LOCK_NAME);

  let held = false;
  /** This tab's Web Locks `clientId`, learnt when the lock is granted. */
  let ownId: string | undefined;
  /** Granted, but `ownId` not known yet: a takeover arriving now waits in `deferred` until it is. */
  let granting = false;
  let deferred: TakeoverMessage | null = null;
  /** Resolves the promise the granted lock's callback returned: the browser then releases the lock. */
  let releaseHeld: (() => void) | null = null;
  let pending: Promise<void> | null = null;
  const lostCallbacks = new Set<() => void | Promise<void>>();

  /** The id of the client holding the lock, as the browser reports it. */
  const holderId = async (manager: LockManager): Promise<string | undefined> => {
    try {
      const snapshot = await manager.query();
      return snapshot.held?.find((l) => l.name === TAB_LOCK_NAME)?.clientId;
    } catch {
      return undefined;
    }
  };

  /** The holder of one granted lock (the callback's promise): keeps the lock until `releaseHeld` runs. */
  const hold = (manager: LockManager, granted: () => void): Promise<void> =>
    new Promise<void>((release) => {
      granting = true;
      void holderId(manager).then((id) => {
        ownId = id;
        held = true;
        releaseHeld = release;
        pending = null;
        granting = false;
        granted();
        const waiting = deferred;
        deferred = null;
        if (waiting !== null) onTakeover(waiting);
      });
    });

  const giveUp = (): void => {
    const release = releaseHeld;
    held = false;
    releaseHeld = null;
    const results = [...lostCallbacks].map((fn) => {
      try {
        return fn();
      } catch (err) {
        return Promise.reject(err);
      }
    });
    void Promise.allSettled(results).then(() => release?.());
  };

  const onTakeover = (m: TakeoverMessage): void => {
    if (held && (m.to === undefined || m.to === ownId)) giveUp();
  };

  channel?.addEventListener('message', (e: MessageEvent) => {
    if (!isTakeover(e.data)) return;
    if (granting) deferred = e.data;
    else onTakeover(e.data);
  });

  return {
    get held() {
      return held;
    },

    acquire(o = {}) {
      if (held) return Promise.resolve();
      if (pending !== null) return pending;
      const manager = locks();
      if (manager === undefined) return Promise.reject(new TabLockUnsupportedError());
      let resolve = (): void => {};
      let reject = (_err: unknown): void => {};
      const request = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      pending = request;
      const failed = (err: unknown): void => {
        if (held) return;
        pending = null;
        reject(err);
      };
      // Granted at once when free; otherwise the callback gets null and this tab joins the queue.
      manager
        .request(TAB_LOCK_NAME, { mode: 'exclusive', ifAvailable: true }, (lock) => {
          if (lock !== null) return hold(manager, resolve);
          o.onWaiting?.();
          manager.request(TAB_LOCK_NAME, { mode: 'exclusive' }, () => hold(manager, resolve)).catch(failed);
          return undefined;
        })
        .catch(failed);
      return request;
    },

    onLost(fn) {
      lostCallbacks.add(fn);
      return () => {
        lostCallbacks.delete(fn);
      };
    },

    requestTakeover() {
      const manager = locks();
      if (manager === undefined || channel === null) return;
      void holderId(manager).then((to) => {
        const message: TakeoverMessage = to === undefined ? { type: 'takeover' } : { type: 'takeover', to };
        channel.postMessage(message);
      });
    },

    release() {
      if (!held) return;
      const release = releaseHeld;
      held = false;
      releaseHeld = null;
      release?.();
    },
  };
}
