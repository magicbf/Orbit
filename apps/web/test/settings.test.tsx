import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryStore } from '@orbit/client-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eraseBrowser } from '../src/app/erase';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { Settings } from '../src/screens/Settings';
import { StorageUnreadableError } from '../src/storage/errors';
import { eraseDatabase, IdbStore } from '../src/storage/idb-store';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const html = document.documentElement;

interface Media {
  dark: boolean;
  listeners: Set<() => void>;
}

/** A controllable `matchMedia`: only the dark-scheme query can change. */
function stubMedia(dark: boolean): Media {
  const state: Media = { dark, listeners: new Set() };
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() {
      return query.includes('prefers-color-scheme') ? state.dark : false;
    },
    media: query,
    addEventListener: (_: string, fn: () => void) => state.listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => state.listeners.delete(fn),
  }));
  return state;
}

function stubStorage(persisted: boolean | undefined, persist: boolean | undefined) {
  const storage =
    persisted === undefined
      ? undefined
      : { persisted: vi.fn(() => Promise.resolve(persisted)), persist: vi.fn(() => Promise.resolve(persist ?? false)) };
  Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
  return storage;
}

async function show() {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  await act(() => session.boot());
  const w = renderWithSession(<Settings />, { session });
  await act(settle);
  return w;
}

beforeEach(() => {
  localStorage.clear();
  stubMedia(false);
  stubStorage(true, undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'storage');
  for (const a of ['data-theme', 'data-amoled', 'data-stars']) html.removeAttribute(a);
});

describe('settings: appearance', () => {
  it('theme choice applies data-theme and persists in localStorage', async () => {
    const user = userEvent.setup();
    await show();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await user.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(html).toHaveAttribute('data-theme', 'dark');
    expect(localStorage.getItem('orbit.theme')).toBe('dark');
    await user.click(screen.getByRole('radio', { name: 'Light' }));
    expect(html).toHaveAttribute('data-theme', 'light');
    expect(localStorage.getItem('orbit.theme')).toBe('light');
    expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  });

  it('shows the stored choice', async () => {
    localStorage.setItem('orbit.theme', 'dark');
    localStorage.setItem('orbit.amoled', '0');
    await show();
    expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Pure black' })).not.toBeChecked();
  });

  it('Pure black off sets data-amoled=0', async () => {
    const user = userEvent.setup();
    await show();
    const toggle = screen.getByRole('switch', { name: 'Pure black' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(html).toHaveAttribute('data-amoled', '0');
    expect(localStorage.getItem('orbit.amoled')).toBe('0');
    await user.click(toggle);
    expect(html).toHaveAttribute('data-amoled', '1');
  });

  it('Star effects off sets data-stars=off', async () => {
    const user = userEvent.setup();
    await show();
    const toggle = screen.getByRole('switch', { name: 'Star effects' });
    await user.click(toggle);
    expect(html).toHaveAttribute('data-stars', 'off');
    expect(localStorage.getItem('orbit.stars')).toBe('0');
    await user.click(toggle);
    expect(html).toHaveAttribute('data-stars', 'on');
  });

  it('System follows prefers-color-scheme changes live', async () => {
    const media = stubMedia(false);
    const user = userEvent.setup();
    await show();
    await user.click(screen.getByRole('radio', { name: 'Dark' }));
    await user.click(screen.getByRole('radio', { name: 'System' }));
    expect(localStorage.getItem('orbit.theme')).toBe('system');
    expect(html).toHaveAttribute('data-theme', 'light');
    media.dark = true;
    act(() => media.listeners.forEach((fn) => fn()));
    expect(html).toHaveAttribute('data-theme', 'dark');
    media.dark = false;
    act(() => media.listeners.forEach((fn) => fn()));
    expect(html).toHaveAttribute('data-theme', 'light');
  });
});

describe('settings: account', () => {
  it('shows the username', async () => {
    await show();
    expect(screen.getByText('alice')).toBeInTheDocument();
  });

  it('Sign out calls logout without wipe and goes to the sign-in screen with the username remembered', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
    await act(() => session.boot());
    renderWithSession(<Settings />, { session });
    expect(screen.getByText(/keeps your keys, contacts and messages on this browser/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await act(settle);
    expect(client.calls.filter((c) => c.method === 'account.logout')).toEqual([{ method: 'account.logout', args: [] }]);
    expect(session.getSnapshot()).toMatchObject({ phase: 'signed_out', username: 'alice' });
    expect(await client.account.status()).toEqual({ state: 'signed_out', username: 'alice' });
  });

  it('a failed sign out shows the text and stays', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    client.failNext('account.logout', 'internal');
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
    await act(() => session.boot());
    renderWithSession(<Settings />, { session });
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(/server ran into a problem/i);
    expect(session.getSnapshot().phase).toBe('signed_in');
  });

  it('a sign-out whose read-back fails puts the session in the storage screen state', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
    await act(() => session.boot());
    vi.spyOn(session, 'boot').mockRejectedValueOnce(new StorageUnreadableError('decrypt_failed'));
    renderWithSession(<Settings />, { session });
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await act(settle);
    expect(session.getSnapshot()).toMatchObject({ phase: 'storage_unreadable', unreadableReason: 'decrypt_failed' });
  });

  it('a sign-out whose read-back fails for another reason reports the storage as unavailable', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
    await act(() => session.boot());
    vi.spyOn(session, 'boot').mockRejectedValueOnce(new Error('boom'));
    renderWithSession(<Settings />, { session });
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await act(settle);
    expect(session.getSnapshot()).toMatchObject({ phase: 'storage_unreadable', unreadableReason: 'unavailable' });
  });

  it('persist refused shows the warning line', async () => {
    const storage = stubStorage(false, false);
    await show();
    expect(storage?.persist).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/did not agree to keep Orbit.s data/i)).toBeInTheDocument();
  });

  it('persist granted says the data is protected; no storage API shows no line', async () => {
    stubStorage(false, true);
    const first = await show();
    expect(screen.getByText(/kept safe from automatic clean-up/i)).toBeInTheDocument();
    first.unmount();
    stubStorage(undefined, undefined);
    await show();
    expect(screen.queryByText(/kept safe from automatic clean-up/i)).toBeNull();
    expect(screen.queryByText(/did not agree/i)).toBeNull();
  });
});

describe('settings: danger zone', () => {
  afterEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await eraseDatabase();
  });

  async function openErase(client: FakeClient, reload: () => void) {
    const user = userEvent.setup();
    const store = await IdbStore.open();
    await store.batch([
      { type: 'put', key: 'account', value: '"alice"' },
      { type: 'put', key: 'web/lastread/bob', value: '"c1"' },
    ]);
    const session = createSession({ client, lastRead: createLastReadStore(store), schedule: (fn) => setTimeout(fn, 0) });
    await act(() => session.boot());
    const erase = (): Promise<void> => eraseBrowser({ session, closeStore: () => store.close(), reload });
    renderWithSession(<Settings />, { session, actions: { erase } });
    await user.click(screen.getByRole('button', { name: 'Erase this browser…' }));
    return { user, session };
  }

  const storeKeys = async (): Promise<string[]> => {
    const store = await IdbStore.open();
    try {
      return (await store.list('')).map((e) => e.key);
    } finally {
      store.close();
    }
  };

  it('Erase calls logout with wipe true only after typing erase, then eraseDatabase, then reloads', async () => {
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    const reload = vi.fn();
    const { user } = await openErase(client, reload);
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    const confirm = within(dialog).getByRole('button', { name: 'Erase this browser' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'eras');
    expect(confirm).toBeDisabled();
    expect(client.calls.some((c) => c.method === 'account.logout')).toBe(false);
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'e');
    await user.click(confirm);
    await act(settle);
    expect(client.calls.filter((c) => c.method === 'account.logout')).toEqual([{ method: 'account.logout', args: [{ wipe: true }] }]);
    expect(reload).toHaveBeenCalledTimes(1);
    // The database, with the last-read positions inside it, is gone: nothing is left to reuse for a later account.
    expect(await storeKeys()).toEqual([]);
  });

  it('an erase whose logout fails because offline still erases locally and says the device may stay listed', async () => {
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    client.failNext('account.logout', 'network');
    const reload = vi.fn();
    const { user } = await openErase(client, reload);
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    expect(dialog).toHaveTextContent(/may stay listed as a device on your account until you remove it from another device/i);
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'erase');
    await user.click(within(dialog).getByRole('button', { name: 'Erase this browser' }));
    await act(settle);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await storeKeys()).toEqual([]);
  });
});
