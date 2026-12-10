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
  client: FakeClient;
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
  const createClient = vi.fn((_store: Store) => client);
  const reload = vi.fn();
  const boot = createBoot({ tabLock: lock, openStore, createClient, reload });
  return { lock, client, openStore, createClient, reload, boot };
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
    const firstState = first.boot.getSnapshot();
    expect(firstState.status === 'ready' && firstState.session.getSnapshot().phase).toBe('other_tab');
    expect(second.lock.held).toBe(true);
    expect(second.openStore).toHaveBeenCalledTimes(1);
    expect(methods(second.client)).toContain('start');
  });

  it('a lost lock stops the client (stop called) and shows OtherTab', async () => {
    const w = world();
    const first = tab(w, 1);
    await show(first);
    expect(await screen.findByRole('heading', { name: 'Chats' })).toBeInTheDocument();
    const second = tab(w, 2);
    await act(async () => {
      await startHeadless(second);
      second.lock.requestTakeover();
      await settle();
    });
    expect(await otherTabHeading()).toBeInTheDocument();
    expect(methods(first.client)).toContain('stop');
    expect(first.lock.held).toBe(false);
    expect(second.lock.held).toBe(true);
    // The first tab queued again: when the second closes, it reloads to start fresh from what that tab wrote.
    expect(first.reload).not.toHaveBeenCalled();
    w.locks.closeTab(2);
    await act(settle);
    expect(first.reload).toHaveBeenCalledTimes(1);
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
