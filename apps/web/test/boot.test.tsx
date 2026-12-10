import { MemoryStore, type Store } from '@orbit/client-core';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { App } from '../src/app/App';
import { bootApp, createBoot, type Boot } from '../src/app/boot';
import { createTabLock, type TabLock } from '../src/app/tab-lock';
import { StorageUnreadableError } from '../src/storage/errors';
import { eraseDatabase } from '../src/storage/idb-store';
import { FakeClient } from '../src/test-support/fake-client';
import { createFakeChannelHub, createFakeLockHub, type FakeChannelHub, type FakeLockHub } from '../src/test-support/fake-locks';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface World {
  locks: FakeLockHub;
  channels: FakeChannelHub;
}

interface Tab {
  lock: TabLock;
  /** The first client built; a boot in place after a takeover builds a fresh one (`clients`). */
  client: FakeClient;
  clients: FakeClient[];
  openStore: Mock<() => Promise<Store>>;
  createClient: Mock<(store: Store) => FakeClient>;
  reload: Mock<() => void>;
  boot: Boot;
}

function world(): World {
  return { locks: createFakeLockHub(), channels: createFakeChannelHub() };
}

function tab(w: World, n: number, o: { client?: FakeClient; openStore?: () => Promise<Store>; lock?: TabLock } = {}): Tab {
  const lock = o.lock ?? createTabLock({ locks: w.locks.manager(n), channel: w.channels.factory(n) });
  const client = o.client ?? new FakeClient({ username: 'alice' });
  const openStore = vi.fn(o.openStore ?? (() => Promise.resolve<Store>(new MemoryStore())));
  const clients: FakeClient[] = [];
  const createClient = vi.fn((_store: Store) => {
    const next = clients.length === 0 ? client : new FakeClient({ username: 'alice' });
    clients.push(next);
    return next;
  });
  const reload = vi.fn();
  const boot = createBoot({ tabLock: lock, openStore, createClient, reload });
  return { lock, client, clients, openStore, createClient, reload, boot };
}

/** Renders the tab's app (only one tab is on screen per test) and starts its boot. */
async function show(t: Tab): Promise<void> {
  render(
    <MemoryRouter>
      <App boot={t.boot} />
    </MemoryRouter>,
  );
  await act(async () => {
    t.boot.start();
    await settle();
  });
}

/** Starts a tab without a screen. */
async function startHeadless(t: Tab): Promise<void> {
  t.boot.start();
  await settle();
}

const methods = (c: FakeClient): string[] => c.calls.map((x) => x.method);
const otherTabHeading = () => screen.findByRole('heading', { name: 'Orbit is open in another tab' });

afterEach(() => {
  localStorage.clear();
});

describe('boot', () => {
  it('the first tab boots: lock, store, client, then the signed-in app', async () => {
    const w = world();
    const t = tab(w, 1);
    await show(t);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    expect(t.lock.held).toBe(true);
    expect(t.openStore).toHaveBeenCalledTimes(1);
    expect(methods(t.client)).toEqual(expect.arrayContaining(['init', 'account.status', 'start']));
  });

  it('a second tab shows OtherTab and does not open the store', async () => {
    const w = world();
    const first = tab(w, 1);
    await startHeadless(first);
    const second = tab(w, 2);
    await show(second);
    expect(await otherTabHeading()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use Orbit here' })).toBeInTheDocument();
    expect(second.openStore).not.toHaveBeenCalled();
    expect(second.createClient).not.toHaveBeenCalled();
    expect(second.client.calls).toEqual([]);
  });

  it('bootApp waits for the lock before it opens the store', async () => {
    const w = world();
    const holder = createTabLock({ locks: w.locks.manager(1), channel: w.channels.factory(1) });
    await holder.acquire();
    const lock = createTabLock({ locks: w.locks.manager(2), channel: w.channels.factory(2) });
    const openStore = vi.fn(() => Promise.resolve<Store>(new MemoryStore()));
    const onWaiting = vi.fn();
    const booted = bootApp({ tabLock: lock, openStore, createClient: () => new FakeClient(), onWaiting });
    await settle();
    expect(onWaiting).toHaveBeenCalledTimes(1);
    expect(openStore).not.toHaveBeenCalled();
    holder.release();
    const session = await booted;
    expect(openStore).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().phase).toBe('signed_out');
  });

  it('Use Orbit here asks for takeover and then boots', async () => {
    const w = world();
    const first = tab(w, 1);
    await startHeadless(first);
    const second = tab(w, 2);
    await show(second);
    await userEvent.click(await screen.findByRole('button', { name: 'Use Orbit here' }));
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    expect(methods(first.client)).toContain('stop');
    expect(first.lock.held).toBe(false);
    expect(first.boot.getSnapshot().status).toBe('waiting');
    expect(second.lock.held).toBe(true);
    expect(second.openStore).toHaveBeenCalledTimes(1);
    expect(methods(second.client)).toContain('start');
  });

  it('a lost lock stops the client (stop called) and shows OtherTab', async () => {
    const w = world();
    const first = tab(w, 1);
    await show(first);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    let finishStop = (): void => {};
    const stop = vi.spyOn(first.client, 'stop').mockImplementation(() => new Promise<void>((resolve) => (finishStop = resolve)));
    const second = tab(w, 2);
    await act(async () => {
      await startHeadless(second);
      second.lock.requestTakeover();
      await settle();
    });
    expect(await otherTabHeading()).toBeInTheDocument();
    expect(stop).toHaveBeenCalledTimes(1);
    // The lock is released only once stop() has resolved.
    expect(second.lock.held).toBe(false);
    expect(w.locks.holder('orbit-account')).toBe(1);
    await act(async () => {
      finishStop();
      await settle();
    });
    expect(first.lock.held).toBe(false);
    expect(second.lock.held).toBe(true);
    // The first tab queued again: when the second closes, it boots again in place (no reload).
    w.locks.closeTab(2);
    await act(settle);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    expect(first.lock.held).toBe(true);
    expect(first.openStore).toHaveBeenCalledTimes(2);
    expect(first.clients).toHaveLength(2);
    expect(methods(first.clients[1]!)).toContain('start');
    expect(first.reload).not.toHaveBeenCalled();
  });

  it('a displaced tab that asks for Orbit back runs again in place; the other tab waits; nobody reloads', async () => {
    const w = world();
    const a = tab(w, 1);
    await show(a);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    // B takes over: A is displaced.
    const b = tab(w, 2);
    await act(async () => {
      await startHeadless(b);
      b.lock.requestTakeover();
      await settle();
    });
    expect(await otherTabHeading()).toBeInTheDocument();
    expect(b.boot.getSnapshot().status).toBe('ready');
    // A asks for it back.
    await userEvent.click(screen.getByRole('button', { name: 'Use Orbit here' }));
    await act(settle);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    expect(a.lock.held).toBe(true);
    expect(a.boot.getSnapshot().status).toBe('ready');
    expect(methods(a.clients.at(-1)!)).toContain('start');
    expect(b.lock.held).toBe(false);
    expect(b.boot.getSnapshot().status).toBe('waiting');
    expect(methods(b.client)).toContain('stop');
    await act(settle);
    expect(a.reload).not.toHaveBeenCalled();
    expect(b.reload).not.toHaveBeenCalled();
    expect(a.lock.held).toBe(true);
  });

  it('a tab that lost the lock writes nothing more to its store, also when it shows again', async () => {
    const w = world();
    const store = Object.assign(new MemoryStore(), { close: vi.fn() });
    const batch = vi.spyOn(store, 'batch');
    const client = new FakeClient({ username: 'alice' });
    client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      const a = tab(w, 1, { client, openStore: () => Promise.resolve<Store>(store) });
      await startHeadless(a);
      const state = a.boot.getSnapshot();
      if (state.status !== 'ready') throw new Error('not booted');
      // Hidden, with bob open: a message stays unread (nothing written).
      visibility = 'hidden';
      state.session.open('bob');
      client.receive('bob', 'while hidden');
      await settle();
      expect(batch).not.toHaveBeenCalled();

      const b = tab(w, 2);
      await startHeadless(b);
      b.lock.requestTakeover();
      await settle();
      expect(b.lock.held).toBe(true);
      expect(store.close).toHaveBeenCalledTimes(1);

      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      expect(batch).not.toHaveBeenCalled();
    } finally {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
  });

  it('a takeover while the store is opening lets the open finish, closes the store and starts no client', async () => {
    const w = world();
    let opened = (_s: Store): void => {};
    const store = Object.assign(new MemoryStore(), { close: vi.fn() });
    const first = tab(w, 1, { openStore: () => new Promise<Store>((resolve) => (opened = resolve)) });
    await startHeadless(first);
    expect(first.openStore).toHaveBeenCalledTimes(1);
    const second = tab(w, 2);
    await startHeadless(second);
    expect(second.boot.getSnapshot().status).toBe('waiting');
    second.lock.requestTakeover();
    await settle();
    // The first tab gives the lock up only once its open has finished.
    expect(second.lock.held).toBe(false);
    opened(store);
    await settle();
    expect(store.close).toHaveBeenCalledTimes(1);
    expect(first.createClient).not.toHaveBeenCalled();
    expect(first.boot.getSnapshot().status).toBe('waiting');
    expect(second.lock.held).toBe(true);
    expect(second.boot.getSnapshot().status).toBe('ready');
  });

  it("the server's replaced event shows OtherTab and does not reconnect", async () => {
    const w = world();
    const t = tab(w, 1);
    await show(t);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    const before = t.client.calls.length;
    act(() => t.client.replace());
    expect(await otherTabHeading()).toBeInTheDocument();
    await act(settle);
    expect(t.client.calls.slice(before).map((c) => c.method)).not.toContain('start');
    // This tab still holds the lock; "Use Orbit here" starts it again with a fresh page.
    expect(t.lock.held).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Use Orbit here' }));
    expect(t.reload).toHaveBeenCalledTimes(1);
  });

  it('StorageUnreadableError(missing_key) shows StorageUnreadable with erase only (no sign-in form)', async () => {
    const w = world();
    const t = tab(w, 1, { openStore: () => Promise.reject(new StorageUnreadableError('missing_key')) });
    await show(t);
    expect(await screen.findByRole('heading', { name: "Orbit can't read its data in this browser" })).toBeInTheDocument();
    expect(screen.getByText(/encryption key that protects .* is missing/)).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Erase this browser…']);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect(t.createClient).not.toHaveBeenCalled();
  });

  it('a value that fails to decrypt during boot shows StorageUnreadable and does not start the client', async () => {
    const w = world();
    const client = new FakeClient({ username: 'alice' });
    client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    vi.spyOn(client, 'conversations').mockRejectedValue(new StorageUnreadableError('decrypt_failed'));
    const t = tab(w, 1, { client });
    await show(t);
    expect(await screen.findByRole('heading', { name: "Orbit can't read its data in this browser" })).toBeInTheDocument();
    expect(screen.getByText(/could not be decrypted/)).toBeInTheDocument();
    expect(methods(client)).not.toContain('start');
  });

  it('erase on the unreadable screen erases this browser and reloads', async () => {
    const w = world();
    const t = tab(w, 1, { openStore: () => Promise.reject(new StorageUnreadableError('missing_key')) });
    await show(t);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Erase this browser…' }));
    await user.type(screen.getByLabelText('Type erase to confirm'), 'erase');
    await user.click(screen.getByRole('button', { name: 'Erase this browser' }));
    await vi.waitFor(() => expect(t.reload).toHaveBeenCalledTimes(1));
    await eraseDatabase();
  });

  it('openStore failing for another reason shows a retry screen and never starts a client', async () => {
    const w = world();
    let fail = true;
    const t = tab(w, 1, {
      openStore: () => (fail ? Promise.reject(new Error('QuotaExceededError: disk full')) : Promise.resolve<Store>(new MemoryStore())),
    });
    await show(t);
    expect(await screen.findByRole('heading', { name: "Orbit couldn't start" })).toBeInTheDocument();
    expect(screen.queryByText(/disk full/)).not.toBeInTheDocument();
    expect(t.createClient).not.toHaveBeenCalled();
    expect(t.client.calls).toEqual([]);

    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    expect(t.openStore).toHaveBeenCalledTimes(2);
    expect(t.createClient).toHaveBeenCalledTimes(1);
  });

  it('without Web Locks it explains and never opens the store', async () => {
    vi.stubGlobal('navigator', {});
    try {
      const w = world();
      const t = tab(w, 1, { lock: createTabLock({ channel: w.channels.factory(1) }) });
      await show(t);
      expect(await screen.findByRole('heading', { name: "This browser can't run Orbit" })).toBeInTheDocument();
      expect(t.openStore).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
