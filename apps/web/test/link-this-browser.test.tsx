import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LIMITS } from '@orbit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_TEXTS } from '../src/app/errors';
import { AppRoutes } from '../src/app/routes';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession, type RenderWithSessionOptions } from '../src/test-support/render';

const CODE = 'K7M2-QX4P-9WND';
const POLL_MS = 2500;
const REFRESH_MS = Math.floor(LIMITS.linkTtlMs * 0.9);

afterEach(() => {
  vi.useRealTimers();
});

async function open(opts: RenderWithSessionOptions & { poll?: Parameters<FakeClient['scriptLinkPoll']> } = {}) {
  const { poll = [], ...rest } = opts;
  const client = rest.client ?? new FakeClient({ username: 'maya', state: 'awaiting_identity' });
  client.scriptLinkCode(CODE);
  client.scriptLinkPoll(...poll);
  const view = renderWithSession(<AppRoutes />, { ...rest, client });
  await act(() => view.session.boot());
  return view;
}

const methods = (c: FakeClient): string[] => c.calls.map((x) => x.method);
const tick = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

describe('Link this browser', () => {
  it.each(['/', '/chats/bob', '/devices', '/settings', '/create', '/nowhere'])('shows the screen at %s', async (route) => {
    await open({ route });
    expect(await screen.findByRole('heading', { level: 1, name: 'Link this browser' })).toBeInTheDocument();
  });

  it('shows the code the client returned, with a group-by-group label and the instruction', async () => {
    const { client } = await open();
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Link code: K 7 M 2, Q X 4 P, 9 W N D' })).toBeInTheDocument();
    expect(screen.getByText("On a device where you're signed in, open Devices → Link a device and type this code.")).toBeInTheDocument();
    expect(screen.getByText("Without another signed-in device or your recovery code, this account can't be opened here.")).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Waiting');
    expect(methods(client).filter((m) => m === 'link.request')).toHaveLength(1);
  });

  it('takes focus on the heading when it appears', async () => {
    await open();
    await screen.findByText(CODE);
    expect(screen.getByRole('heading', { level: 1, name: 'Link this browser' })).toHaveFocus();
  });

  it('keeps the code out of storage and the URL', async () => {
    await open();
    await screen.findByText(CODE);
    const bare = CODE.replaceAll('-', '');
    for (const s of [localStorage, sessionStorage]) {
      for (let i = 0; i < s.length; i += 1) {
        const k = s.key(i)!;
        expect(`${k}=${s.getItem(k)}`).not.toContain(bare);
        expect(`${k}=${s.getItem(k)}`).not.toContain(CODE);
      }
    }
    expect(window.location.href).not.toContain(bare);
    expect(window.location.href).not.toContain(CODE);
  });

  it('polls every 2.5 s and boots into the chat list when the third poll says linked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { client, session } = await open({ poll: ['waiting', 'waiting', 'linked'] });
    await tick(0);
    expect(screen.getByText(CODE)).toBeInTheDocument();
    await tick(POLL_MS - 1);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(0);
    await tick(1);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(1);
    await tick(POLL_MS);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(2);
    expect(session.getSnapshot().phase).toBe('awaiting_identity');
    await tick(POLL_MS);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(3);
    expect(session.getSnapshot().phase).toBe('signed_in');
    expect(screen.getByRole('heading', { level: 1, name: 'Chats' })).toBeInTheDocument();
    await tick(POLL_MS * 3);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(3);
  });

  it('a network failure while polling is ignored and polling goes on', async () => {
    vi.useFakeTimers();
    const { client, session } = await open({ poll: [{ fail: 'network' }, 'linked'] });
    await tick(POLL_MS * 2);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(2);
    expect(session.getSnapshot().phase).toBe('signed_in');
  });

  it('a poll that fails after storing boots in; any other failure boots, stops polling and offers a new code', async () => {
    vi.useFakeTimers();
    const stored = await open({ poll: [{ linkedThenFail: 'bad_response' }] });
    await tick(POLL_MS);
    expect(stored.session.getSnapshot().phase).toBe('signed_in');
    stored.unmount();

    const failed = await open({ client: new FakeClient({ username: 'maya', state: 'awaiting_identity' }), poll: [{ fail: 'invalid_state' }] });
    await tick(POLL_MS);
    expect(failed.session.getSnapshot().phase).toBe('awaiting_identity');
    expect(screen.getByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_state);
    const polls = methods(failed.client).filter((m) => m === 'link.poll').length;
    await tick(POLL_MS * 3);
    expect(methods(failed.client).filter((m) => m === 'link.poll')).toHaveLength(polls);
    vi.useRealTimers();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Get a new code' }));
    expect(methods(failed.client).filter((m) => m === 'link.request')).toHaveLength(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('asks for a fresh code before the request expires, announces it, and keeps polling the new one', async () => {
    vi.useFakeTimers();
    const client = new FakeClient({ username: 'maya', state: 'awaiting_identity' });
    const { session } = await open({ client });
    client.scriptLinkCode('WXYZ-1234-ABCD');
    await tick(0);
    expect(screen.getByText(CODE)).toBeInTheDocument();
    expect(REFRESH_MS).toBeLessThan(LIMITS.linkTtlMs);
    await tick(REFRESH_MS - 1);
    expect(methods(client).filter((m) => m === 'link.request')).toHaveLength(1);
    expect(screen.getByText(CODE)).toBeInTheDocument();
    const pollsBefore = methods(client).filter((m) => m === 'link.poll').length;
    await tick(1);
    expect(methods(client).filter((m) => m === 'link.request')).toHaveLength(2);
    expect(screen.getByText('WXYZ-1234-ABCD')).toBeInTheDocument();
    expect(screen.queryByText(CODE)).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/replaced by a new one/);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    // Polling went on meanwhile and goes on with the new code.
    expect(pollsBefore).toBeGreaterThan(10);
    client.scriptLinkPoll('linked');
    await tick(POLL_MS);
    expect(session.getSnapshot().phase).toBe('signed_in');
  });

  it('says that an hour without approval signs this browser out', async () => {
    await open();
    await screen.findByText(CODE);
    expect(screen.getByText(/within an hour, this browser is signed out/)).toBeInTheDocument();
  });

  it('the recovery code field restores: a wrong code shows the copy and keeps focus, the right one boots in', async () => {
    const user = userEvent.setup();
    const { client, session } = await open();
    await screen.findByText(CODE);
    expect(screen.queryByLabelText('Recovery code')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use your recovery code instead' }));
    const field = screen.getByLabelText('Recovery code');
    expect(field).toHaveFocus();

    await user.type(field, 'WRONG-CODE');
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_recovery_code);
    expect(screen.getByLabelText('Recovery code')).toHaveFocus();
    expect(session.getSnapshot().phase).toBe('awaiting_identity');

    await user.clear(field);
    await user.type(field, 'orbt-7k2m-qx4p-9wnd-3hva-lc8r{Enter}');
    await waitFor(() => expect(session.getSnapshot().phase).toBe('signed_in'));
    const restores = client.calls.filter((c) => c.method === 'account.restore');
    expect(restores.map((c) => c.args)).toEqual([[{ recoveryCode: 'WRONG-CODE' }], [{ recoveryCode: 'orbt-7k2m-qx4p-9wnd-3hva-lc8r' }]]);
  });

  it('can go back from the recovery field to the code', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(await screen.findByRole('button', { name: 'Use your recovery code instead' }));
    await user.click(screen.getByRole('button', { name: 'Use a link code instead' }));
    expect(screen.getByText(CODE)).toBeInTheDocument();
    expect(screen.queryByLabelText('Recovery code')).not.toBeInTheDocument();
  });

  it('Sign out signs out and shows the sign-in screen', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Welcome back' })).toBeInTheDocument();
    expect(methods(client)).toContain('account.logout');
  });

  it('leaving cancels the link request and stops polling', async () => {
    vi.useFakeTimers();
    const { client, unmount } = await open();
    await tick(0);
    unmount();
    expect(methods(client)).toContain('link.cancel');
    await tick(POLL_MS * 3);
    expect(methods(client)).not.toContain('link.poll');
  });

  it('shows the error when the request fails, and asks again on Try again', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'awaiting_identity' });
    client.failNext('link.request', 'network');
    await open({ client });
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.network);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(CODE)).toBeInTheDocument();
  });

  it('does not poll while the tab is hidden and resumes when it shows again', async () => {
    vi.useFakeTimers();
    const { client } = await open({ poll: ['waiting', 'waiting'] });
    await tick(0);
    let state: DocumentVisibilityState = 'hidden';
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    try {
      await tick(POLL_MS * 6);
      expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(0);
      state = 'visible';
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await tick(POLL_MS);
      expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(1);
      await tick(POLL_MS);
      expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('a boot failure after linked shows the error and Try again, which boots into the chat list', async () => {
    vi.useFakeTimers();
    const { client, session } = await open({ poll: ['linked'] });
    await tick(0);
    const boot = session.boot.bind(session);
    let fail = true;
    vi.spyOn(session, 'boot').mockImplementation(() => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('store down'));
      }
      return boot();
    });
    await tick(POLL_MS);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get a new code' })).not.toBeInTheDocument();
    expect(screen.queryByText('Waiting for approval…')).not.toBeInTheDocument();
    await tick(POLL_MS * 3);
    expect(methods(client).filter((m) => m === 'link.poll')).toHaveLength(1);
    await act(async () => {
      screen.getByRole('button', { name: 'Try again' }).click();
    });
    await tick(0);
    expect(session.getSnapshot().phase).toBe('signed_in');
    expect(screen.getByRole('heading', { level: 1, name: 'Chats' })).toBeInTheDocument();
  });

  it('a boot failure after a successful restore shows the error and Try again, which boots into the chat list', async () => {
    const user = userEvent.setup();
    const { session } = await open();
    await user.click(await screen.findByRole('button', { name: 'Use your recovery code instead' }));
    const boot = session.boot.bind(session);
    let fail = true;
    vi.spyOn(session, 'boot').mockImplementation(() => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('store down'));
      }
      return boot();
    });
    await user.type(screen.getByLabelText('Recovery code'), 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R{Enter}');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByLabelText('Recovery code')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Chats' })).toBeInTheDocument();
  });

  it('hiding and showing the tab while a poll is in flight keeps a single poll chain', async () => {
    vi.useFakeTimers();
    const client = new FakeClient({ username: 'maya', state: 'awaiting_identity' });
    const calls: (() => void)[] = [];
    vi.spyOn(client.link, 'poll').mockImplementation(
      () =>
        new Promise((resolve) => {
          calls.push(() => resolve('waiting'));
        }),
    );
    await open({ client });
    await tick(POLL_MS);
    expect(calls).toHaveLength(1);
    let state: DocumentVisibilityState = 'hidden';
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    try {
      const change = async (): Promise<void> => {
        await act(async () => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      };
      await change();
      state = 'visible';
      await change();
      await act(async () => {
        calls[0]!();
      });
      // One poll per interval from here on, each held until the test lets it end.
      for (let i = 2; i <= 5; i += 1) {
        await tick(POLL_MS);
        expect(calls).toHaveLength(i);
        await act(async () => {
          calls[i - 1]!();
        });
      }
      await tick(POLL_MS - 1);
      expect(calls).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
  });
});
