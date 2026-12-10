// Fakes of the browser's Web Locks and BroadcastChannel for tests, shared by several "tabs" of one browser. They keep
// the semantics the tab lock relies on (https://w3c.github.io/web-locks/, HTML "Broadcasting to other browsing
// contexts"):
// - an exclusive lock is granted to one request at a time, in request order; `ifAvailable` is granted at once or its
//   callback runs with `null`;
// - a granted lock is held until the promise the callback returned settles; `request` then resolves with its value;
// - `query()` reports held and pending locks with the `clientId` of their tab (`tab-<n>`);
// - closing a tab drops its held lock and its queued requests (their promises never settle: the page is gone);
// - a channel message reaches every other open channel of the same name, never the sender, in a later task.

interface Waiter {
  tab: number;
  name: string;
  callback: (lock: Lock | null) => unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface Holder {
  tab: number;
  name: string;
}

export interface FakeLockHub {
  /** The `LockManager` of one tab. */
  manager(tab: number): LockManager;
  /** The tab is closed: its lock (held or queued) goes, the next waiter is granted. */
  closeTab(tab: number): void;
  /** The tab holding `name`, if any. */
  holder(name: string): number | undefined;
  /** How many requests wait for `name`. */
  queued(name: string): number;
}

/** The `clientId` Web Locks reports for a tab's locks. */
export const clientId = (tab: number): string => `tab-${tab}`;

export function createFakeLockHub(): FakeLockHub {
  const held = new Map<string, Holder>();
  const queue: Waiter[] = [];
  const closed = new Set<number>();

  const grant = (w: Waiter): void => {
    const holder: Holder = { tab: w.tab, name: w.name };
    held.set(w.name, holder);
    const lock = { name: w.name, mode: 'exclusive' } as Lock;
    let result: unknown;
    try {
      result = w.callback(lock);
    } catch (err) {
      result = Promise.reject(err);
    }
    Promise.resolve(result).then(
      (value) => {
        if (held.get(w.name) !== holder) return; // dropped by a tab close meanwhile
        free(w.name);
        w.resolve(value);
      },
      (err: unknown) => {
        if (held.get(w.name) !== holder) return;
        free(w.name);
        w.reject(err);
      },
    );
  };

  const free = (name: string): void => {
    held.delete(name);
    const i = queue.findIndex((w) => w.name === name);
    if (i < 0) return;
    const [next] = queue.splice(i, 1);
    if (next !== undefined) grant(next);
  };

  return {
    manager(tab) {
      const manager = {
        request(name: string, options: LockOptions | ((lock: Lock | null) => unknown), maybeCallback?: (lock: Lock | null) => unknown) {
          const opts: LockOptions = typeof options === 'function' ? {} : options;
          const callback = typeof options === 'function' ? options : maybeCallback;
          if (callback === undefined) return Promise.reject(new TypeError('callback required'));
          if (opts.mode === 'shared') return Promise.reject(new Error('FakeLockHub models exclusive locks only'));
          if (closed.has(tab)) return new Promise(() => {});
          return new Promise((resolve, reject) => {
            const w: Waiter = { tab, name, callback, resolve, reject };
            if (!held.has(name) && !queue.some((q) => q.name === name)) {
              grant(w);
            } else if (opts.ifAvailable === true) {
              Promise.resolve()
                .then(() => callback(null))
                .then(resolve, reject);
            } else {
              queue.push(w);
            }
          });
        },
        query() {
          const info = (w: { tab: number; name: string }): LockInfo => ({ name: w.name, mode: 'exclusive', clientId: clientId(w.tab) });
          return Promise.resolve({ held: [...held.values()].map(info), pending: queue.map(info) });
        },
      };
      return manager as unknown as LockManager;
    },
    closeTab(tab) {
      closed.add(tab);
      for (let i = queue.length - 1; i >= 0; i -= 1) if (queue[i]?.tab === tab) queue.splice(i, 1);
      for (const [name, h] of [...held]) if (h.tab === tab) free(name);
    },
    holder: (name) => held.get(name)?.tab,
    queued: (name) => queue.filter((w) => w.name === name).length,
  };
}

export interface FakeChannelHub {
  /** A `BroadcastChannel` factory for one tab. */
  factory(tab: number): (name: string) => BroadcastChannel;
  /** Every message posted, in order. */
  readonly posted: { tab: number; name: string; data: unknown }[];
}

export function createFakeChannelHub(): FakeChannelHub {
  interface Endpoint {
    tab: number;
    name: string;
    closed: boolean;
    listeners: Set<(e: MessageEvent) => void>;
  }
  const endpoints: Endpoint[] = [];
  const posted: FakeChannelHub['posted'] = [];

  return {
    posted,
    factory(tab) {
      return (name) => {
        const ep: Endpoint = { tab, name, closed: false, listeners: new Set() };
        endpoints.push(ep);
        const channel = {
          name,
          postMessage(data: unknown) {
            if (ep.closed) throw new DOMException('channel closed', 'InvalidStateError');
            posted.push({ tab, name, data });
            const copy: unknown = structuredClone(data);
            for (const other of endpoints) {
              if (other === ep || other.closed || other.name !== name) continue;
              setTimeout(() => {
                if (other.closed) return;
                const event = { data: copy } as MessageEvent;
                for (const fn of [...other.listeners]) fn(event);
              }, 0);
            }
          },
          addEventListener(type: string, fn: (e: MessageEvent) => void) {
            if (type === 'message') ep.listeners.add(fn);
          },
          removeEventListener(type: string, fn: (e: MessageEvent) => void) {
            if (type === 'message') ep.listeners.delete(fn);
          },
          close() {
            ep.closed = true;
          },
        };
        return channel as unknown as BroadcastChannel;
      };
    },
  };
}
