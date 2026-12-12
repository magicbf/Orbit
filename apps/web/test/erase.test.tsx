import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type JSX } from 'react';
import { MemoryStore } from '@orbit/client-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EraseBlockedError, eraseBrowser, LOGOUT_TIMEOUT_MS, ServerUnreachableError } from '../src/app/erase';
import { createLastReadStore } from '../src/app/last-read';
import { createSession, type Session } from '../src/app/session';
import { eraseDatabase, IdbStore } from '../src/storage/idb-store';
import { FakeClient } from '../src/test-support/fake-client';
import { manualTimers } from '../src/test-support/frames';
import { EraseDialog } from '../src/ui/EraseDialog';

function Harness({ onErase, onCancel }: { onErase: () => Promise<void>; onCancel?: () => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Erase this browser…
      </button>
      <EraseDialog
        open={open}
        onCancel={() => {
          onCancel?.();
          setOpen(false);
        }}
        onErase={onErase}
      />
    </>
  );
}

async function openDialog(onErase: () => Promise<void> = () => Promise.resolve(), onCancel?: () => void) {
  const user = userEvent.setup();
  render(<Harness onErase={onErase} {...(onCancel === undefined ? {} : { onCancel })} />);
  const opener = screen.getByRole('button', { name: 'Erase this browser…' });
  await user.click(opener);
  const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
  const input = screen.getByLabelText('Type erase to confirm');
  const confirm = screen.getByRole('button', { name: 'Erase this browser' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  return { user, opener, dialog, input, confirm, cancel };
}

describe('erase dialog', () => {
  it('is an accessible modal with the warning', async () => {
    const { dialog } = await openDialog();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAccessibleDescription(/recovery code can restore the account and your contacts, but not your messages/);
    expect(dialog).toHaveTextContent('contacts and messages');
  });

  it('renders nothing while closed', () => {
    render(<EraseDialog open={false} onCancel={() => {}} onErase={() => Promise.resolve()} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('the confirm button is disabled until the word erase is typed (case-sensitive, trimmed)', async () => {
    const { user, input, confirm } = await openDialog();
    expect(confirm).toBeDisabled();
    await user.type(input, 'eras');
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, 'ERASE');
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, 'Erase');
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, 'erase now');
    expect(confirm).toBeDisabled();
    await user.clear(input);
    await user.type(input, '  erase ');
    expect(confirm).toBeEnabled();
  });

  it('confirm calls onErase once; a rejection shows the error and stays open', async () => {
    let fail = (_err: Error): void => {};
    const onErase = vi.fn(() => new Promise<void>((_resolve, reject) => (fail = reject)));
    const { user, input, confirm } = await openDialog(onErase);
    await user.type(input, 'erase');
    await user.click(confirm);
    await user.click(confirm);
    await user.keyboard('{Enter}');
    expect(onErase).toHaveBeenCalledTimes(1);
    expect(confirm).toBeDisabled();
    fail(new Error('internal detail'));
    expect(await screen.findByRole('alert')).toHaveTextContent('This browser could not be erased. Try again.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('internal detail');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(confirm).toBeEnabled();
  });

  it('a blocked erase asks to close the other Orbit tabs', async () => {
    const onErase = vi.fn(() => Promise.reject(new EraseBlockedError()));
    const { user, input, confirm } = await openDialog(onErase);
    await user.type(input, 'erase');
    await user.click(confirm);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Close the other Orbit tabs/);
  });

  it('Escape does not close the dialog while erasing', async () => {
    const onCancel = vi.fn();
    const { user, input, confirm } = await openDialog(() => new Promise<void>(() => {}), onCancel);
    await user.type(input, 'erase');
    await user.click(confirm);
    await user.keyboard('{Escape}');
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('Escape and cancel call onCancel', async () => {
    const onCancel = vi.fn();
    const first = await openDialog(undefined, onCancel);
    await first.user.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await first.user.click(first.opener);
    await first.user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('the dialog traps focus and restores it', async () => {
    const { user, opener, input, cancel } = await openDialog();
    expect(input).toHaveFocus();
    await user.type(input, 'erase');
    const confirm = screen.getByRole('button', { name: 'Erase this browser' });
    // input → cancel → confirm → wraps to input; and backwards.
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(confirm).toHaveFocus();
    await user.tab();
    expect(input).toHaveFocus();
    await user.tab({ shift: true });
    expect(confirm).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(opener).toHaveFocus();
  });

  it('reopening starts with an empty word', async () => {
    const { user, opener, input } = await openDialog();
    await user.type(input, 'erase');
    await user.keyboard('{Escape}');
    await user.click(opener);
    expect(screen.getByLabelText('Type erase to confirm')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Erase this browser' })).toBeDisabled();
  });
});

async function seededStore(): Promise<IdbStore> {
  const store = await IdbStore.open();
  await store.batch([{ type: 'put', key: 'account', value: '"alice"' }]);
  return store;
}

async function storeIsEmpty(): Promise<boolean> {
  const store = await IdbStore.open();
  try {
    return (await store.list('')).length === 0;
  } finally {
    store.close();
  }
}

function signedInSession(client: FakeClient): Session {
  return createSession({ client, lastRead: createLastReadStore(new MemoryStore()) });
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('eraseBrowser', () => {
  afterEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await eraseDatabase();
  });

  it('logs out, wipes, erases the database, keeps the appearance prefs and reloads', async () => {
    const store = await seededStore();
    const client = new FakeClient({ username: 'alice' });
    const session = signedInSession(client);
    localStorage.setItem('orbit.theme', 'dark');
    localStorage.setItem('orbit.amoled', '0');
    localStorage.setItem('orbit.stars', '0');
    localStorage.setItem('leftover', 'x');
    sessionStorage.setItem('draft', 'y');
    const reload = vi.fn();

    await eraseBrowser({ session, closeStore: () => store.close(), reload });

    expect(client.calls.filter((c) => c.method === 'account.logout')).toEqual([
      { method: 'account.logout', args: [] },
      { method: 'account.logout', args: [{ wipe: true }] },
    ]);
    expect(await storeIsEmpty()).toBe(true);
    expect(localStorage.getItem('orbit.theme')).toBe('dark');
    expect(localStorage.getItem('orbit.amoled')).toBe('0');
    expect(localStorage.getItem('orbit.stars')).toBe('0');
    expect(localStorage.getItem('leftover')).toBeNull();
    expect(sessionStorage.getItem('draft')).toBeNull();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a failing logout (offline) still erases locally', async () => {
    const store = await seededStore();
    const client = new FakeClient({ username: 'alice' });
    client.failNext('account.logout', 'network');
    const reload = vi.fn();
    await eraseBrowser({ session: signedInSession(client), closeStore: () => store.close(), reload });
    const methods = client.calls.map((c) => c.method);
    expect(methods).toContain('account.logout');
    // The failed logout did not stop the client itself: erase does, before the store goes.
    expect(methods.indexOf('stop')).toBeGreaterThan(methods.indexOf('account.logout'));
    expect(await storeIsEmpty()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a logout that never answers is given up after the cap: the client is stopped and the warning shows, as for server: false', async () => {
    const store = await seededStore();
    const client = new FakeClient({ username: 'alice' });
    vi.spyOn(client.account, 'logout').mockImplementation(() => new Promise<{ server: boolean }>(() => {}));
    const timers = manualTimers();
    const reload = vi.fn();
    const erasing = eraseBrowser({ session: signedInSession(client), closeStore: () => store.close(), reload, setTimer: timers.setTimer }).catch((e: unknown) => e);
    await settle();
    expect(timers.delays).toEqual([LOGOUT_TIMEOUT_MS]);
    timers.run();
    const err = await erasing;
    expect(err).toBeInstanceOf(ServerUnreachableError);
    expect(client.calls.map((c) => c.method)).toContain('stop');
    expect(reload).not.toHaveBeenCalled();
    expect(await storeIsEmpty()).toBe(false);
    // Erase anyway does not wait on the hung sign-out (no second logout is queued behind it).
    await (err as ServerUnreachableError).proceed();
    expect(vi.mocked(client.account.logout)).toHaveBeenCalledTimes(1);
    expect(await storeIsEmpty()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('after a timed-out logout, Cancel keeps the data and boots the session', async () => {
    const store = await seededStore();
    const client = new FakeClient({ username: 'alice' });
    vi.spyOn(client.account, 'logout').mockImplementation(() => new Promise<{ server: boolean }>(() => {}));
    const timers = manualTimers();
    const session = signedInSession(client);
    const boot = vi.spyOn(session, 'boot');
    const reload = vi.fn();
    const erasing = eraseBrowser({ session, closeStore: () => store.close(), reload, setTimer: timers.setTimer }).catch((e: unknown) => e);
    await settle();
    timers.run();
    const err = (await erasing) as ServerUnreachableError;
    await err.cancel();
    expect(boot).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    store.close();
    expect(await storeIsEmpty()).toBe(false);
  });

  it('without a client (unreadable storage) it erases locally', async () => {
    await seededStore().then((s) => s.close());
    const reload = vi.fn();
    await eraseBrowser({ reload });
    expect(await storeIsEmpty()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('an erase blocked by another open connection asks to close the other tabs, then finishes when it closes', async () => {
    await seededStore().then((s) => s.close());
    // A connection that ignores versionchange (an older Orbit tab, say).
    const other = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('orbit');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('open failed'));
    });
    const reload = vi.fn();

    const err: unknown = await eraseBrowser({ reload }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EraseBlockedError);
    expect((err as Error).message).toMatch(/Close the other Orbit tabs/);
    expect(reload).not.toHaveBeenCalled();

    other.close();
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(await storeIsEmpty()).toBe(true);
  });

  it('a database error rejects and does not reload', async () => {
    const reload = vi.fn();
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    try {
      await expect(eraseBrowser({ reload })).rejects.toThrow();
    } finally {
      vi.restoreAllMocks();
    }
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('eraseBrowser: the server could not be reached', () => {
  afterEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await eraseDatabase();
  });

  it('rejects with the warning before wiping; proceed then erases', async () => {
    const store = await seededStore();
    const client = new FakeClient({ username: 'alice' });
    client.scriptLogoutServer(false);
    const reload = vi.fn();
    const err: unknown = await eraseBrowser({ session: signedInSession(client), closeStore: () => store.close(), reload }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ServerUnreachableError);
    // Signed out locally, nothing wiped yet.
    expect(client.calls.filter((c) => c.method === 'account.logout')).toEqual([{ method: 'account.logout', args: [] }]);
    expect(reload).not.toHaveBeenCalled();
    expect(await storeIsEmpty()).toBe(false);
    await (err as ServerUnreachableError).proceed();
    expect(client.calls.filter((c) => c.method === 'account.logout').at(-1)).toEqual({ method: 'account.logout', args: [{ wipe: true }] });
    expect(await storeIsEmpty()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

function ThrowingHarness({ erase }: { erase: () => Promise<void> }): JSX.Element {
  return <EraseDialog open onCancel={() => {}} onErase={erase} />;
}

describe('erase dialog: the server could not be reached', () => {
  const warn = (proceed = vi.fn(() => Promise.resolve()), cancel = vi.fn(() => Promise.resolve())) => ({
    proceed,
    cancel,
    erase: vi.fn(() => Promise.reject(new ServerUnreachableError(proceed, cancel))),
  });

  async function confirmErase(erase: () => Promise<void>) {
    const user = userEvent.setup();
    render(<ThrowingHarness erase={erase} />);
    await user.type(screen.getByLabelText('Type erase to confirm'), 'erase');
    await user.click(screen.getByRole('button', { name: 'Erase this browser' }));
    return user;
  }

  it('shows the warning with "Erase anyway" and "Cancel"; Erase anyway proceeds', async () => {
    const w = warn();
    const user = await confirmErase(w.erase);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(
      "Orbit couldn't reach the server. This browser will stay in your device list until you remove it from another device.",
    );
    expect(screen.queryByLabelText('Type erase to confirm')).toBeNull();
    expect(w.proceed).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Erase anyway' }));
    expect(w.proceed).toHaveBeenCalledTimes(1);
    expect(w.cancel).not.toHaveBeenCalled();
  });

  it('Cancel runs the cancel path and closes the dialog', async () => {
    const onCancel = vi.fn();
    const w = warn();
    const user = userEvent.setup();
    render(<EraseDialog open onCancel={onCancel} onErase={w.erase} />);
    await user.type(screen.getByLabelText('Type erase to confirm'), 'erase');
    await user.click(screen.getByRole('button', { name: 'Erase this browser' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(w.cancel).toHaveBeenCalledTimes(1);
    expect(w.proceed).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a failed Erase anyway is shown and can be tried again', async () => {
    const proceed = vi.fn().mockRejectedValueOnce(new EraseBlockedError()).mockResolvedValue(undefined);
    const w = warn(proceed);
    const user = await confirmErase(w.erase);
    await user.click(await screen.findByRole('button', { name: 'Erase anyway' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Close the other Orbit tabs/);
    await user.click(screen.getByRole('button', { name: 'Erase anyway' }));
    expect(proceed).toHaveBeenCalledTimes(2);
  });

  it('with the server reached there is no warning', async () => {
    const erase = vi.fn(() => Promise.resolve());
    await confirmErase(erase);
    expect(erase).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Erase anyway' })).toBeNull();
  });
});
