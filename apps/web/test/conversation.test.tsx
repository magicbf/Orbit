import { OrbitError } from '@orbit/client-core';
import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError } from '../src/app/errors';
import { formatDay } from '../src/app/time';
import { boot, clock, layOut, MINUTE, NOW, settle, showConversation } from './conversation-world';

const DAY = 24 * 60 * MINUTE;

afterEach(() => {
  vi.unstubAllGlobals();
});

const scroller = (): HTMLElement => screen.getByRole('region', { name: 'Messages' });
const bubbles = (): HTMLElement[] => within(scroller()).queryAllByRole('article');
const texts = (): string[] => bubbles().map((b) => b.querySelector('.bubble__text')?.textContent ?? '');

describe('conversation', () => {
  it('a name that is a message request is redirected to its request page', async () => {
    const w = await boot(({ client }) => client.receiveRequest('bob', 'hello, may I?'));
    await showConversation(w);
    expect(screen.getByTestId('where').textContent).toBe('/requests/bob');
    expect(screen.queryByRole('textbox', { name: 'Message bob' })).toBeNull();
  });

  it('a blocked name has no composer', async () => {
    const w = await boot(({ client }) => client.seedBlocked('bob'));
    await showConversation(w);
    expect(screen.getByTestId('where').textContent).toBe('/chats/bob');
    expect(screen.queryByRole('textbox', { name: 'Message bob' })).toBeNull();
    expect(screen.getByText(/You blocked bob/)).toBeInTheDocument();
  });

  it('renders history oldest first with day separators', async () => {
    const w = await boot(({ client, at }) => {
      at(NOW - 2 * DAY);
      client.seed('bob', [{ direction: 'in', body: 'two days ago' }]);
      at(NOW - DAY);
      client.seed('bob', [
        { direction: 'out', body: 'yesterday one' },
        { direction: 'in', body: 'yesterday two' },
      ]);
      at(NOW - 5 * MINUTE);
      client.seed('bob', [{ direction: 'in', body: 'today' }]);
    });
    await showConversation(w);
    expect(texts()).toEqual(['two days ago', 'yesterday one', 'yesterday two', 'today']);
    const days = within(scroller()).getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(days).toEqual([formatDay(NOW - 2 * DAY, NOW), formatDay(NOW - DAY, NOW), formatDay(NOW, NOW)]);
    expect(days.slice(1)).toEqual(['Yesterday', 'Today']);
    // Each day's bubbles sit under its separator.
    const yesterday = within(scroller()).getByRole('heading', { name: 'Yesterday' }).closest('section')!;
    expect(within(yesterday).getAllByRole('article')).toHaveLength(2);
    // Incoming on the left, own on the right.
    expect(bubbles()[0]).toHaveClass('bubble--in');
    expect(bubbles()[1]).toHaveClass('bubble--out');
  });

  it('sending adds an own bubble immediately as queued, then sent after the sent event', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'in', body: 'hi' }]));
    await showConversation(w);
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'hello bob{Enter}');
    const mine = screen.getByRole('article', { name: `You, ${clock(NOW)}, waiting to send` });
    expect(within(mine).getByText('hello bob')).toBeInTheDocument();
    expect(mine.querySelector('[data-mark="queued"]')).not.toBeNull();
    await act(async () => {
      w.client.deliver();
      await settle();
    });
    const sent = screen.getByRole('article', { name: `You, ${clock(NOW)}, sent` });
    expect(sent.querySelector('[data-mark="sent"]')).not.toBeNull();
    expect(sent.querySelector('[data-mark="queued"]')).toBeNull();
  });

  it('a failed send shows the reason text with Retry; Retry calls client.retry and the bubble returns to queued; Discard calls client.discard and removes it', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    const box = screen.getByRole('textbox', { name: 'Message bob' });
    w.client.failNextSend('unknown_recipient');
    await user.type(box, 'first try{Enter}');
    await act(settle);
    let failed = screen.getByRole('article', { name: `You, ${clock(NOW)}, failed to send` });
    expect(failed.querySelector('[data-mark="failed"]')).not.toBeNull();
    expect(within(failed).getByText(describeError(new OrbitError('unknown_recipient')))).toBeInTheDocument();

    await user.click(within(failed).getByRole('button', { name: 'Retry' }));
    await act(settle);
    const sendCall = w.client.calls.find((c) => c.method === 'send')!;
    expect(w.client.calls.filter((c) => c.method === 'retry')).toHaveLength(1);
    const queued = screen.getByRole('article', { name: `You, ${clock(NOW)}, waiting to send` });
    expect(queued.querySelector('[data-mark="queued"]')).not.toBeNull();
    expect(within(queued).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    // Focus does not fall to the page when the pressed button goes.
    expect(screen.getByRole('textbox', { name: 'Message bob' })).toHaveFocus();
    expect(sendCall.args).toEqual(['bob', 'first try']);

    // It fails again (reported by a `sent` event, as client-core does): Discard removes it.
    const sentId = w.session.messages('bob').getSnapshot().messages[0]!.id;
    await act(async () => {
      w.client.emit('sent', { id: sentId, conversation: 'bob', status: 'failed', reason: 'rejected' });
      await settle();
    });
    failed = screen.getByRole('article', { name: `You, ${clock(NOW)}, failed to send` });
    expect(within(failed).getByText('The server refused this message.')).toBeInTheDocument();
    await user.click(within(failed).getByRole('button', { name: 'Discard' }));
    await act(settle);
    expect(w.client.calls.filter((c) => c.method === 'discard').map((c) => c.args)).toEqual([[sentId]]);
    expect(bubbles()).toHaveLength(0);
    expect(screen.getByRole('textbox', { name: 'Message bob' })).toHaveFocus();
  });

  it('failure reasons read as short human text (identity changed, unknown recipient, rejected)', async () => {
    const w = await boot(({ client }) =>
      client.seed('bob', [
        { direction: 'out', body: 'a', status: 'failed', reason: 'identity_changed' },
        { direction: 'out', body: 'b', status: 'failed', reason: 'unknown_recipient' },
        { direction: 'out', body: 'c', status: 'failed', reason: 'rejected' },
        { direction: 'out', body: 'd', status: 'queued', reason: 'identity_changed' },
      ]),
    );
    await showConversation(w);
    const [a, b, c, d] = bubbles();
    expect(within(a!).getByText(describeError(new OrbitError('identity_changed')))).toBeInTheDocument();
    expect(within(b!).getByText(describeError(new OrbitError('unknown_recipient')))).toBeInTheDocument();
    expect(within(c!).getByText('The server refused this message.')).toBeInTheDocument();
    expect(within(d!).getByText('Waiting until you review their new key.')).toBeInTheDocument();
    expect(within(d!).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('a Retry that client-core refuses explains why and keeps the bubble', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'out', body: 'a', status: 'failed', reason: 'rejected' }]));
    await showConversation(w);
    w.client.failNext('retry', 'invalid_state');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(describeError(new OrbitError('invalid_state')));
    expect(bubbles()).toHaveLength(1);
  });

  it('incoming message appears and, when the user is at the bottom, scrolls into view; when scrolled up it shows the jump button', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) =>
      client.seed(
        'bob',
        Array.from({ length: 20 }, (_, i) => ({ direction: 'in' as const, body: `old ${i}` })),
      ),
    );
    await showConversation(w);
    const el = scroller();
    const box = layOut(el);
    // At the bottom: a new message is scrolled to.
    el.scrollTop = box.max;
    fireEvent.scroll(el);
    await act(async () => {
      w.client.receive('bob', 'new while at the bottom');
      await settle();
    });
    expect(texts().at(-1)).toBe('new while at the bottom');
    expect(el.scrollTop).toBe(box.max);
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();

    // Scrolled up: the viewport stays, a jump button appears.
    el.scrollTop = 100;
    fireEvent.scroll(el);
    await act(async () => {
      w.client.receive('bob', 'new while reading old ones');
      await settle();
    });
    expect(texts().at(-1)).toBe('new while reading old ones');
    expect(el.scrollTop).toBe(100);
    await user.click(screen.getByRole('button', { name: 'New messages' }));
    expect(el.scrollTop).toBe(box.max);
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
  });

  it('an own message is scrolled to even when the user had scrolled up', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) =>
      client.seed('bob', Array.from({ length: 20 }, (_, i) => ({ direction: 'in' as const, body: `old ${i}` }))),
    );
    await showConversation(w);
    const el = scroller();
    const box = layOut(el);
    el.scrollTop = 0;
    fireEvent.scroll(el);
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'mine{Enter}');
    await act(settle);
    expect(el.scrollTop).toBe(box.max);
  });

  it('discarding the newest own failed message is not a new message: no announcement, no jump button', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) =>
      client.seed('bob', Array.from({ length: 20 }, (_, i) => ({ direction: 'in' as const, body: `old ${i}` }))),
    );
    await showConversation(w);
    const el = scroller();
    layOut(el);
    w.client.failNextSend('rejected');
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'mine{Enter}');
    await act(settle);
    const failed = screen.getByRole('article', { name: `You, ${clock(NOW)}, failed to send` });
    // Reading old messages when the newest own message is dropped.
    el.scrollTop = 0;
    fireEvent.scroll(el);
    await user.click(within(failed).getByRole('button', { name: 'Discard' }));
    await act(settle);
    expect(texts().at(-1)).toBe('old 19');
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent('');
    // A message that really is new afterwards is still announced and offered.
    await act(async () => {
      w.client.receive('bob', 'genuinely new');
      await settle();
    });
    expect(screen.getByRole('button', { name: 'New messages' })).toBeInTheDocument();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent('New message from bob');
  });

  it('a rejected send does not leave the conversation sticking: a later incoming message does not force-scroll', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) =>
      client.seed('bob', Array.from({ length: 20 }, (_, i) => ({ direction: 'in' as const, body: `old ${i}` }))),
    );
    await showConversation(w);
    const el = scroller();
    layOut(el);
    el.scrollTop = 100;
    fireEvent.scroll(el);
    w.client.failNext('send', 'internal');
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'nope{Enter}');
    await act(settle);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    el.scrollTop = 100;
    fireEvent.scroll(el);
    await act(async () => {
      w.client.receive('bob', 'later');
      await settle();
    });
    expect(el.scrollTop).toBe(100);
    expect(screen.getByRole('button', { name: 'New messages' })).toBeInTheDocument();
  });

  it('scrolling back down by hand hides the jump button', async () => {
    const w = await boot(({ client }) =>
      client.seed('bob', Array.from({ length: 20 }, (_, i) => ({ direction: 'in' as const, body: `old ${i}` }))),
    );
    await showConversation(w);
    const el = scroller();
    const box = layOut(el);
    el.scrollTop = 0;
    fireEvent.scroll(el);
    await act(async () => {
      w.client.receive('bob', 'news');
      await settle();
    });
    expect(screen.getByRole('button', { name: 'New messages' })).toBeInTheDocument();
    el.scrollTop = box.max;
    fireEvent.scroll(el);
    expect(screen.queryByRole('button', { name: 'New messages' })).not.toBeInTheDocument();
  });

  it('Load earlier prepends without moving the viewport', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) =>
      client.seed('bob', Array.from({ length: 60 }, (_, i) => ({ direction: 'in' as const, body: `m${i}` }))),
    );
    await showConversation(w);
    expect(bubbles()).toHaveLength(50);
    expect(texts()[0]).toBe('m10');
    const el = scroller();
    layOut(el, { rowHeight: 50 });
    el.scrollTop = 120;
    fireEvent.scroll(el);
    await user.click(screen.getByRole('button', { name: 'Load earlier messages' }));
    await act(settle);
    expect(bubbles()).toHaveLength(60);
    expect(texts()[0]).toBe('m0');
    // Ten bubbles of 50 px were added above: the same message stays in view.
    expect(el.scrollTop).toBe(120 + 10 * 50);
    expect(screen.queryByRole('button', { name: 'Load earlier messages' })).not.toBeInTheDocument();
  });

  it('switching conversations does not show the previous one\'s messages', async () => {
    const user = userEvent.setup();
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'in', body: 'from bob' }]);
      client.seed('carol', [{ direction: 'in', body: 'from carol' }]);
    });
    await showConversation(w);
    expect(screen.getByText('from bob')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'draft for bob');
    // Carol's history is not read yet at the first render after the switch: nothing of bob's may show meanwhile.
    const seen: string[] = [];
    const observer = new MutationObserver(() => {
      if (document.body.textContent?.includes('from bob') && screen.queryByRole('heading', { level: 2, name: 'carol' }) !== null) seen.push('bob shown under carol');
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true });
    await user.click(screen.getByRole('link', { name: 'Go to carol' }));
    await act(settle);
    observer.disconnect();
    expect(seen).toEqual([]);
    expect(screen.getByRole('heading', { level: 2, name: 'carol' })).toBeInTheDocument();
    expect(screen.getByText('from carol')).toBeInTheDocument();
    expect(screen.queryByText('from bob')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message carol' })).toHaveValue('');
  });

  it('the connection pill shows Offline, will retry only while offline', async () => {
    const w = await boot();
    await showConversation(w);
    expect(w.session.getSnapshot().connection).toBe('online');
    expect(screen.queryByText('Offline, will retry')).not.toBeInTheDocument();
    act(() => w.client.emit('connection', { state: 'offline' }));
    expect(screen.getByText('Offline, will retry')).toBeInTheDocument();
    act(() => w.client.emit('connection', { state: 'connecting' }));
    expect(screen.queryByText('Offline, will retry')).not.toBeInTheDocument();
    expect(screen.getByText('Connecting…')).toBeInTheDocument();
    act(() => w.client.emit('connection', { state: 'online' }));
    expect(screen.queryByText('Offline, will retry')).not.toBeInTheDocument();
    expect(screen.queryByText('Connecting…')).not.toBeInTheDocument();
  });

  it('a refused start shows its reason under the pill, as in the list', async () => {
    const w = await boot();
    await showConversation(w);
    act(() => w.session.setPhase('signed_in', { connection: 'offline', startError: 'busy' }));
    expect(screen.getByText('Offline, will retry')).toBeInTheDocument();
    expect(screen.getByText(describeError(new OrbitError('busy')))).toBeInTheDocument();
  });

  it('offline: the composer still sends (queued with the clock) and says so quietly', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    act(() => w.client.emit('connection', { state: 'offline' }));
    expect(screen.getByText('Offline. Messages will send when you’re back.')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'while offline{Enter}');
    const mine = screen.getByRole('article', { name: `You, ${clock(NOW)}, waiting to send` });
    expect(mine.querySelector('[data-mark="queued"]')).not.toBeNull();
    act(() => w.client.emit('connection', { state: 'online' }));
    expect(screen.queryByText('Offline. Messages will send when you’re back.')).not.toBeInTheDocument();
  });

  it('the header has the avatar, the name as an h2 (no h1) and the details toggle only when asked for', async () => {
    const user = userEvent.setup();
    const w = await boot();
    const first = await showConversation(w);
    expect(screen.getByRole('heading', { level: 2, name: 'bob' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(document.querySelector('.conv__head .avatar')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Contact details' })).not.toBeInTheDocument();
    first.unmount();
    const toggle = vi.fn();
    await showConversation(w, '/chats/bob', { onToggleDetails: toggle, detailsOpen: false });
    const button = screen.getByRole('button', { name: 'Contact details' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await user.click(button);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('shows the end-to-end encrypted notice at the top of the history, and an empty state', async () => {
    const w = await boot();
    await showConversation(w);
    const notice = within(scroller()).getByText('Messages are end-to-end encrypted. Not even Orbit can read them.');
    expect(notice).toBeInTheDocument();
    expect(screen.getByText('No messages yet. Say hello to bob.')).toBeInTheDocument();
  });

  it('announces a live incoming message by sender only, and not while the page is hidden', async () => {
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'in', body: 'old' }]));
    await showConversation(w);
    const live = document.querySelector('[aria-live="polite"].sr-only')!;
    expect(live).not.toBeNull();
    // The history already there is not announced.
    expect(live.textContent).toBe('');
    await act(async () => {
      w.client.receive('bob', 'secret plans');
      await settle();
    });
    expect(live.textContent).toBe('New message from bob');
    expect(live.textContent).not.toContain('secret');
    w.visible.value = false;
    await act(async () => {
      w.client.receive('bob', 'second');
      await settle();
    });
    expect(live.textContent).toBe('');
  });

  it('opening the conversation marks it read', async () => {
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'in', body: 'unread one' }]));
    expect(w.session.getSnapshot().conversations[0]!.unread).toBe(1);
    const view = await showConversation(w);
    await act(settle);
    expect(w.session.getSnapshot().conversations[0]!.unread).toBe(0);
    view.unmount();
    await act(async () => {
      w.client.receive('bob', 'after leaving');
      await settle();
    });
    expect(w.session.getSnapshot().conversations[0]!.unread).toBe(1);
  });

  it('an invalid username in the URL shows a notice, not a conversation', async () => {
    const w = await boot();
    await showConversation(w, '/chats/%3Cnope%3E');
    expect(screen.getByText('There is no chat at this address.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});
