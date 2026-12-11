import { MemoryStore } from '@orbit/client-core';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useRef, type JSX } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppShell } from '../src/app/App';
import { AppProviders } from '../src/app/AppProviders';
import { ERROR_TEXTS } from '../src/app/errors';
import { createLastReadStore } from '../src/app/last-read';
import { createSession, type Session } from '../src/app/session';
import { formatTime } from '../src/app/time';
import { ChatList } from '../src/screens/ChatList';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import screensCss from '../src/styles/screens.css?raw';
import { AppFrame } from '../src/ui/layout/AppFrame';

/** "Now" of every test: 10 Dec 2026, 18:00 local. */
const NOW = new Date(2026, 11, 10, 18, 0, 0).getTime();
const MINUTE = 60_000;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

interface World {
  client: FakeClient;
  session: Session;
  /** Sets the clock the FakeClient stamps its next messages with (ms before NOW). */
  ago(ms: number): void;
}

/** A signed-in `alice` whose FakeClient clock the test steers; `seed` runs before the session boots. */
async function boot(seed: (w: Pick<World, 'client' | 'ago'>) => void = () => {}, o: { autoConnect?: boolean } = {}): Promise<World> {
  const clock = { t: NOW - 60 * MINUTE };
  const client = new FakeClient({ username: 'alice', state: 'signed_in', now: () => clock.t, ...o });
  const ago = (ms: number): void => {
    clock.t = NOW - ms;
  };
  seed({ client, ago });
  const session = createSession({
    client,
    lastRead: createLastReadStore(new MemoryStore()),
    schedule: (fn) => setTimeout(fn, 0),
    now: () => NOW,
  });
  await act(() => session.boot());
  await act(settle);
  return { client, session, ago };
}

function show(w: World, route = '/') {
  return renderWithSession(<ChatList />, { session: w.session, route });
}

const rows = (): HTMLElement[] => within(screen.getByRole('list', { name: 'Chats' })).getAllByRole('listitem');
const rowNames = (): string[] => rows().map((r) => (within(r).getByRole('link').getAttribute('href') ?? '').replace('/chats/', ''));

function Where(): JSX.Element {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** Three conversations: carol newest (outgoing), bob (2 unread), dave oldest (read, outgoing). */
function threeChats({ client, ago }: Pick<World, 'client' | 'ago'>): void {
  ago(3 * 60 * MINUTE);
  client.seed('dave', [{ direction: 'out', body: 'old news' }]);
  ago(2 * 60 * MINUTE);
  client.seed('bob', [
    { direction: 'in', body: 'first' },
    { direction: 'in', body: 'second line from bob' },
  ]);
  ago(5 * MINUTE);
  client.seed('carol', [{ direction: 'out', body: 'see you at seven' }]);
}

/** The declarations of the stylesheet rule whose selector is exactly `sel` (at the start of a line, alone or first of a list), or ''. */
const rule = (sel: string): string => new RegExp(`^${sel.replaceAll('.', '\\.')}\\s*(?:,[^{}]*)?\\{([^}]*)\\}`, 'm').exec(screensCss)?.[1] ?? '';

describe('chat list', () => {
  it('rows are ordered newest first and show preview, time and unread badge', async () => {
    const w = await boot(threeChats);
    show(w);
    const names = w.session.getSnapshot().conversations.map((c) => c.username);
    expect(names).toEqual(['carol', 'bob', 'dave']);
    expect(rowNames()).toEqual(['carol', 'bob', 'dave']);
    const bob = rows()[1]!;
    expect(within(bob).getByText('bob')).toBeInTheDocument();
    expect(within(bob).getByText('second line from bob')).toBeInTheDocument();
    const last = w.session.getSnapshot().conversations[1]!.last!;
    expect(within(bob).getByText(formatTime(last.at, NOW))).toBeInTheDocument();
    expect(within(bob).getByText('2 unread')).toBeInTheDocument();
    expect(within(rows()[0]!).queryByText(/unread/)).not.toBeInTheDocument();
  });

  it('search filters by username case-insensitively', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    show(w);
    const search = screen.getByRole('searchbox', { name: 'Search chats' });
    await user.type(search, 'BO');
    expect(rowNames()).toEqual(['bob']);
    await user.clear(search);
    await user.type(search, 'A');
    expect(rowNames()).toEqual(['carol', 'dave']);
    await user.clear(search);
    expect(rowNames()).toEqual(['carol', 'bob', 'dave']);
  });

  it('the Unread filter lists only conversations with unread > 0', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    show(w);
    const all = screen.getByRole('button', { name: 'All' });
    const unread = screen.getByRole('button', { name: 'Unread' });
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(unread).toHaveAttribute('aria-pressed', 'false');
    await user.click(unread);
    expect(unread).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(rowNames()).toEqual(['bob']);
    await user.click(all);
    expect(rowNames()).toEqual(['carol', 'bob', 'dave']);
  });

  it('an empty search or filter result shows its own state, not the No chats yet state', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    show(w);
    await user.type(screen.getByRole('searchbox', { name: 'Search chats' }), 'zzz');
    expect(screen.getByText('No chats match “zzz”.')).toBeInTheDocument();
    expect(screen.queryByText('No chats yet')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Chats' })).not.toBeInTheDocument();
    await user.clear(screen.getByRole('searchbox', { name: 'Search chats' }));
    // Everything read: the Unread filter has nothing to show.
    await act(async () => {
      await w.session.markRead('bob');
    });
    await user.click(screen.getByRole('button', { name: 'Unread' }));
    expect(screen.getByText('No unread chats.')).toBeInTheDocument();
    expect(screen.queryByText('No chats yet')).not.toBeInTheDocument();
  });

  it('an outgoing last message is prefixed You:', async () => {
    const w = await boot(threeChats);
    show(w);
    expect(rows()[0]!.querySelector('.chat-row__preview')).toHaveTextContent('You: see you at seven');
    expect(within(rows()[0]!).getByRole('link', { name: /You:\s*see you at seven/ })).toBeInTheDocument();
    expect(within(rows()[1]!).getByText('second line from bob')).toBeInTheDocument();
    expect(within(rows()[1]!).queryByText(/^You:/)).not.toBeInTheDocument();
  });

  it('a failed last message shows the failed marker', async () => {
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'out', body: 'did this arrive', status: 'failed', reason: 'network' }]);
    });
    show(w);
    const row = rows()[0]!;
    expect(within(row).getByText('Failed to send')).toBeInTheDocument();
    expect(within(row).queryByText(/did this arrive/)).not.toBeInTheDocument();
  });

  it('a changed identity shows the dot with an accessible label', async () => {
    const w = await boot((s) => {
      threeChats(s);
      s.client.setIdentity('bob', { state: 'changed', held: 1 });
    });
    show(w);
    expect(within(rows()[1]!).getByRole('img', { name: 'Security key changed' })).toBeInTheDocument();
    expect(within(rows()[0]!).queryByRole('img', { name: 'Security key changed' })).not.toBeInTheDocument();
  });

  it('the empty state offers New chat', async () => {
    const user = userEvent.setup();
    const w = await boot();
    show(w);
    expect(screen.getByText('No chats yet')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Chats' })).not.toBeInTheDocument();
    const empty = screen.getByRole('region', { name: 'No chats yet' });
    await user.click(within(empty).getByRole('button', { name: 'New chat' }));
    expect(screen.getByRole('dialog', { name: 'New chat' })).toBeInTheDocument();
  });

  it('clicking a row navigates to /chats/<username> and marks it open', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    renderWithSession(
      <Routes>
        <Route
          path="*"
          element={
            <>
              <ChatList />
              <Where />
            </>
          }
        />
      </Routes>,
      { session: w.session },
    );
    expect(screen.getByTestId('where')).toHaveTextContent('/');
    expect(screen.getByRole('link', { name: /^bob/ })).not.toHaveAttribute('aria-current');
    await user.click(screen.getByRole('link', { name: /^bob/ }));
    expect(screen.getByTestId('where')).toHaveTextContent('/chats/bob');
    expect(screen.getByRole('link', { name: /^bob/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /^carol/ })).not.toHaveAttribute('aria-current');
  });

  it('the open conversation is highlighted from the route, inside or outside a matching route', async () => {
    const w = await boot(threeChats);
    // Outside any <Route> (the plain MemoryRouter of renderWithSession).
    const outside = show(w, '/chats/Carol');
    expect(screen.getByRole('link', { name: /^carol/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /^bob/ })).not.toHaveAttribute('aria-current');
    outside.unmount();
    // Inside the matching route.
    render(
      <MemoryRouter initialEntries={['/chats/dave']}>
        <AppProviders session={w.session} actions={{ erase: () => Promise.resolve(), useHere: () => {}, retry: () => {} }}>
          <Routes>
            <Route path="/chats/:username" element={<ChatList />} />
          </Routes>
        </AppProviders>
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /^dave/ })).toHaveAttribute('aria-current', 'page');
  });

  it('the total unread appears in the tab badge and the title', async () => {
    const w = await boot(threeChats);
    expect(w.session.getSnapshot().unreadTotal).toBe(2);
    renderWithSession(<AppFrame layout="phone" list={<ChatList />} main={null} />, { session: w.session });
    const chatsTab = within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: /^Chats/ });
    expect(within(chatsTab).getByText('2 unread')).toBeInTheDocument();
    // The title is the shell's: it follows the same total.
    renderWithSession(<AppShell />, { session: w.session });
    expect(document.title).toBe('(2) Orbit');
    await act(async () => {
      await w.session.markRead('bob');
    });
    expect(document.title).toBe('Orbit');
    expect(within(chatsTab).queryByText(/unread/)).not.toBeInTheDocument();
  });

  it('a 200-character username-looking preview truncates without overflow', async () => {
    const long = `${'verylongusername_'.repeat(13)}x`.slice(0, 200);
    expect(long).toHaveLength(200);
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'in', body: long }]);
    });
    show(w);
    const preview = screen.getByText(long);
    // The class carries the ellipsis rules (jsdom does not lay out): see the stylesheet check below.
    expect(preview).toHaveClass('chat-row__preview');
    // The whole chain from the pane to the preview may shrink below its content, and the preview clips with an ellipsis.
    for (const sel of ['.chat-list', '.chat-list__rows', '.chat-list__rows > li', '.chat-row', '.chat-row__text', '.chat-row__top', '.chat-row__bottom', '.chat-row__preview']) {
      expect(rule(sel), sel).toMatch(/min-width:\s*0/);
    }
    expect(rule('.chat-row__preview')).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule('.chat-row__preview')).toMatch(/white-space:\s*nowrap/);
    expect(rule('.chat-row__preview')).toMatch(/overflow:\s*hidden/);
    // Alignment follows the text's own direction.
    expect(rule('.chat-row__preview')).toMatch(/text-align:\s*start/);
  });

  it('the stylesheet rule helper matches a whole selector only', () => {
    expect(rule('.chat-row__text')).not.toBe('');
    // `.chat-row__text` also ends other selectors' compound parts; `.text` alone is never a rule of its own.
    expect(rule('.text')).toBe('');
    expect(rule('.chat-row')).not.toBe(rule('.chat-row__text'));
  });

  it('a right-to-left preview is isolated: its own direction, the You: prefix a separate span, the name still reads in full', async () => {
    const arabic = 'مرحبا بالعالم';
    const w = await boot(({ client, ago }) => {
      ago(2 * MINUTE);
      client.seed('bob', [{ direction: 'in', body: arabic }]);
      ago(MINUTE);
      client.seed('carol', [{ direction: 'out', body: arabic }]);
    });
    show(w);
    // Incoming: the preview takes the direction of its first strong character.
    const incoming = within(rows()[1]!).getByText(arabic);
    expect(incoming.closest('[dir="auto"]')).toHaveClass('chat-row__preview');
    expect(incoming).not.toHaveTextContent('You:');
    // Outgoing: the prefix is its own left-to-right span, so it does not decide the direction of the message.
    const preview = rows()[0]!.querySelector('.chat-row__preview')!;
    expect(preview).toHaveAttribute('dir', 'auto');
    const you = preview.querySelector('.chat-row__you')!;
    expect(you).toHaveTextContent(/^You:\s*$/);
    expect(you).toHaveAttribute('dir', 'ltr');
    expect(within(rows()[0]!).getByText(arabic)).not.toBe(you);
    expect(you.contains(within(rows()[0]!).getByText(arabic))).toBe(false);
    expect(preview).toHaveTextContent(`You: ${arabic}`);
    expect(within(rows()[0]!).getByRole('link', { name: new RegExp(`You:\\s*${arabic}`) })).toBeInTheDocument();
  });

  it('the rows are a labelled list of links, with a labelled search and a New chat button', async () => {
    const w = await boot(threeChats);
    show(w);
    const list = screen.getByRole('list', { name: 'Chats' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/chats/carol', '/chats/bob', '/chats/dave']);
    expect(screen.getByRole('search')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New chat' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Filter chats' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Orbit' })).toBeInTheDocument();
  });

  it('New chat opens the dialog and focus returns to the plus button when it closes', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    show(w);
    const plus = screen.getByRole('button', { name: 'New chat' });
    await user.click(plus);
    const dialog = screen.getByRole('dialog', { name: 'New chat' });
    expect(within(dialog).getByLabelText('Username')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(plus).toHaveFocus();
  });

  it('after Start chat, focus the new conversation took is not pulled back to the plus button', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    /** The conversation's composer: takes focus as soon as the conversation's route shows (a layout effect: early). */
    function Composer(): JSX.Element {
      const path = useLocation().pathname;
      const input = useRef<HTMLInputElement>(null);
      useLayoutEffect(() => {
        if (path.startsWith('/chats/')) input.current?.focus();
      }, [path]);
      return <input ref={input} aria-label="Message" />;
    }
    renderWithSession(
      <>
        <ChatList />
        <Composer />
      </>,
      { session: w.session },
    );
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    await user.type(screen.getByLabelText('Username'), 'erin');
    await user.click(screen.getByRole('button', { name: 'Start chat' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
  });

  it('after Start chat with nothing else taking focus, focus is not left on a removed dialog', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    show(w);
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    await user.type(screen.getByLabelText('Username'), 'erin');
    await user.click(screen.getByRole('button', { name: 'Start chat' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect([document.body, screen.getByRole('button', { name: 'New chat' })]).toContain(document.activeElement);
  });

  it('starting a chat from the dialog opens that conversation', async () => {
    const user = userEvent.setup();
    const w = await boot(threeChats);
    renderWithSession(
      <>
        <ChatList />
        <Where />
      </>,
      { session: w.session },
    );
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    await user.type(screen.getByLabelText('Username'), 'Erin');
    await user.click(screen.getByRole('button', { name: 'Start chat' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/chats/erin');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('chat list connection pill', () => {
  it('is hidden while online', async () => {
    const w = await boot(threeChats);
    expect(w.session.getSnapshot().connection).toBe('online');
    show(w);
    expect(screen.queryByText('Connecting…')).not.toBeInTheDocument();
    expect(screen.queryByText('Offline, will retry')).not.toBeInTheDocument();
  });

  it('says Connecting… and Offline, will retry in a polite status region', async () => {
    const w = await boot(threeChats, { autoConnect: false });
    show(w);
    const status = screen.getByRole('status');
    expect(within(status).getByText('Connecting…')).toBeInTheDocument();
    await act(async () => {
      w.client.emit('connection', { state: 'offline' });
    });
    expect(within(status).getByText('Offline, will retry')).toBeInTheDocument();
    expect(within(status).queryByText('Connecting…')).not.toBeInTheDocument();
    await act(async () => {
      w.client.emit('connection', { state: 'online' });
    });
    expect(within(status).queryByText(/Offline|Connecting/)).not.toBeInTheDocument();
  });

  it('a refused start shows the offline pill and the reason as a secondary line', async () => {
    const clock = { t: NOW - 60 * MINUTE };
    const client = new FakeClient({ username: 'alice', state: 'signed_in', now: () => clock.t });
    client.failNext('start', 'rate_limited');
    const session = createSession({
      client,
      lastRead: createLastReadStore(new MemoryStore()),
      schedule: (fn) => setTimeout(fn, 0),
      setTimer: () => () => {},
      now: () => NOW,
    });
    await act(() => session.boot());
    await act(settle);
    expect(session.getSnapshot().startError).toBe('rate_limited');
    renderWithSession(<ChatList />, { session });
    const status = screen.getByRole('status');
    expect(within(status).getByText('Offline, will retry')).toBeInTheDocument();
    expect(within(status).getByText(ERROR_TEXTS.rate_limited)).toBeInTheDocument();
  });
});
