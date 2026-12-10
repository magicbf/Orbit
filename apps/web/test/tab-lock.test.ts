import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTabLock, TAB_LOCK_NAME, TabLockUnsupportedError, type TabLock } from '../src/app/tab-lock';
import { createFakeChannelHub, createFakeLockHub, type FakeChannelHub, type FakeLockHub } from '../src/test-support/fake-locks';

/** Lets pending promises and zero-delay timers (channel deliveries) run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface Browser {
  locks: FakeLockHub;
  channels: FakeChannelHub;
  tab(n: number): TabLock;
}

function browser(): Browser {
  const locks = createFakeLockHub();
  const channels = createFakeChannelHub();
  return { locks, channels, tab: (n) => createTabLock({ locks: locks.manager(n), channel: channels.factory(n) }) };
}

/** Tracks whether a promise has settled. */
function track(p: Promise<void>): { done: boolean; failed: unknown } {
  const t = { done: false, failed: undefined as unknown };
  p.then(
    () => {
      t.done = true;
    },
    (err: unknown) => {
      t.failed = err;
    },
  );
  return t;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('tab lock', () => {
  it('the first tab acquires at once', async () => {
    const b = browser();
    const a = b.tab(1);
    expect(a.held).toBe(false);
    await a.acquire();
    expect(a.held).toBe(true);
    expect(b.locks.holder(TAB_LOCK_NAME)).toBe(1);
  });

  it('a second tab stays pending until the first releases', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    await a.acquire();
    const onWaiting = vi.fn();
    const p = track(second.acquire({ onWaiting }));
    await settle();
    expect(p.done).toBe(false);
    expect(second.held).toBe(false);
    expect(onWaiting).toHaveBeenCalledTimes(1);
    a.release();
    expect(a.held).toBe(false);
    await settle();
    expect(p.done).toBe(true);
    expect(second.held).toBe(true);
    expect(b.locks.holder(TAB_LOCK_NAME)).toBe(2);
  });

  it('requestTakeover makes the holder release and the requester acquire', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    await a.acquire();
    const lost = vi.fn();
    a.onLost(lost);
    const p = track(second.acquire());
    await settle();
    expect(p.done).toBe(false);

    second.requestTakeover();
    await settle();
    expect(b.channels.posted).toEqual([{ tab: 2, name: TAB_LOCK_NAME, data: { type: 'takeover', to: 'tab-1' } }]);
    expect(lost).toHaveBeenCalledTimes(1);
    expect(a.held).toBe(false);
    expect(p.done).toBe(true);
    expect(second.held).toBe(true);
  });

  it('the holder releases only once its onLost work has finished', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    await a.acquire();
    let finish = (): void => {};
    a.onLost(() => new Promise<void>((resolve) => (finish = resolve)));
    const p = track(second.acquire());
    second.requestTakeover();
    await settle();
    expect(a.held).toBe(false);
    expect(p.done).toBe(false);
    expect(b.locks.holder(TAB_LOCK_NAME)).toBe(1);
    finish();
    await settle();
    expect(p.done).toBe(true);
  });

  it('a takeover request is for the holder it was sent to, not for the tab granted the lock next', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    const third = b.tab(3);
    await a.acquire();
    const lostSecond = vi.fn();
    second.onLost(lostSecond);
    void second.acquire();
    void third.acquire();
    await settle();
    third.requestTakeover();
    await settle();
    expect(lostSecond).not.toHaveBeenCalled();
    // Queue order: the second tab asked first.
    expect(second.held).toBe(true);
    expect(third.held).toBe(false);
  });

  it('a takeover arriving between the grant and learning the own clientId is not lost', async () => {
    const b = browser();
    const manager = b.locks.manager(1);
    let answer = (): void => {};
    const realQuery = manager.query.bind(manager);
    // The first query (at grant) waits until the takeover message has arrived.
    let first = true;
    manager.query = () => {
      if (!first) return realQuery();
      first = false;
      return new Promise((resolve) => (answer = () => void realQuery().then(resolve)));
    };
    const a = createTabLock({ locks: manager, channel: b.channels.factory(1) });
    const lost = vi.fn();
    a.onLost(lost);
    const acquired = track(a.acquire());
    await settle();
    expect(acquired.done).toBe(false);
    expect(b.locks.holder(TAB_LOCK_NAME)).toBe(1);

    const second = b.tab(2);
    const p = track(second.acquire());
    second.requestTakeover();
    await settle();
    expect(b.channels.posted).toHaveLength(1);

    answer();
    await settle();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(a.held).toBe(false);
    expect(p.done).toBe(true);
    expect(second.held).toBe(true);
  });

  it('a holder closing its tab (lock dropped) lets the waiter acquire', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    await a.acquire();
    const p = track(second.acquire());
    await settle();
    expect(p.done).toBe(false);
    b.locks.closeTab(1);
    await settle();
    expect(p.done).toBe(true);
    expect(second.held).toBe(true);
  });

  it('acquire twice in one tab does not deadlock', async () => {
    const b = browser();
    const a = b.tab(1);
    const first = a.acquire();
    const again = a.acquire();
    await Promise.all([first, again]);
    await a.acquire();
    expect(a.held).toBe(true);
    expect(b.locks.queued(TAB_LOCK_NAME)).toBe(0);
    a.release();
    await settle();
    expect(b.locks.holder(TAB_LOCK_NAME)).toBeUndefined();
  });

  it('a tab that lost the lock can queue for it again', async () => {
    const b = browser();
    const a = b.tab(1);
    const second = b.tab(2);
    await a.acquire();
    const back = vi.fn();
    a.onLost(() => {
      void a.acquire().then(back);
    });
    void second.acquire();
    second.requestTakeover();
    await settle();
    expect(second.held).toBe(true);
    expect(back).not.toHaveBeenCalled();
    b.locks.closeTab(2);
    await settle();
    expect(back).toHaveBeenCalledTimes(1);
    expect(a.held).toBe(true);
  });

  it('without navigator.locks acquire rejects with a clear error', async () => {
    vi.stubGlobal('navigator', {});
    const lock = createTabLock({ channel: createFakeChannelHub().factory(1) });
    const err: unknown = await lock.acquire().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TabLockUnsupportedError);
    expect((err as Error).message).toMatch(/Web Locks/);
    expect(lock.held).toBe(false);
  });
});
