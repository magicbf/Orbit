import type { Message } from '@orbit/client-core';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionContext } from '../src/app/hooks';
import { ConversationRow } from '../src/ui/ConversationRow';
import { MessageBubble } from '../src/ui/MessageBubble';
import { renderWithSession } from '../src/test-support/render';
import { NOW, boot, settle, showConversation } from './conversation-world';

const JPEG = new Uint8Array([0xff, 0xd8, 7]);
let revoked: string[];
let created: number;

beforeEach(() => {
  revoked = [];
  created = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: () => `blob:test/${(created += 1)}`,
    revokeObjectURL: (u: string) => void revoked.push(u),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const message = (over: Partial<Message> = {}): Message =>
  ({
    id: 'm1',
    conversation: 'bob',
    direction: 'in',
    body: '',
    at: new Date(2026, 11, 10, 12, 0, 0).getTime(),
    status: 'received',
    cursor: 'c1',
    photo: { width: 400, height: 200, state: 'request' },
    ...over,
  }) as Message;

const noop = (): void => {};

describe('photo bubble', () => {
  it('reserves the aspect ratio, at most 280 px wide, and says "Loading photo…" while downloading', async () => {
    const w = await boot();
    const { container } = renderWithSession(
      <MessageBubble message={message({ photo: { width: 400, height: 200, state: 'downloading' } })} peer="bob" onRetry={noop} onDiscard={noop} />,
      { session: w.session },
    );
    const box = container.querySelector<HTMLElement>('.bubble__photo')!;
    expect(box.style.width).toBe('280px');
    expect(box.style.aspectRatio).toBe('400 / 200');
    expect(screen.getByText('Loading photo…')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('a request shows "Photo" and no image', async () => {
    const w = await boot();
    const { container } = renderWithSession(<MessageBubble message={message()} peer="bob" onRetry={noop} onDiscard={noop} />, { session: w.session });
    expect(screen.getByText('Photo')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('a failed photo says so and Retry calls retryPhoto(id)', async () => {
    const w = await boot();
    renderWithSession(
      <MessageBubble message={message({ photo: { width: 10, height: 10, state: 'failed' } })} peer="bob" onRetry={noop} onDiscard={noop} />,
      { session: w.session },
    );
    expect(screen.getByText('Photo didn’t load')).toBeInTheDocument();
    const spy = vi.spyOn(w.client, 'retryPhoto').mockResolvedValue();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ id: 'm1', conversation: 'bob', direction: 'in' }));
  });

  it('a photo event re-renders the bubble: downloading, then an image from a blob URL with the caption under it', async () => {
    const w = await boot();
    await showConversation(w);
    const m = w.client.receivePhoto('bob', { width: 40, height: 30 }, 'Sunset');
    await act(settle);
    expect(screen.getByText('Loading photo…')).toBeInTheDocument();
    expect(screen.getByText('Sunset')).toBeInTheDocument();
    act(() => w.client.finishPhoto(m.id, JPEG));
    await act(settle);
    const img = screen.getByAltText('Photo from bob');
    expect(img).toHaveAttribute('src', 'blob:test/1');
  });

  it('revokes the object URL on unmount and when the photo changes', async () => {
    const w = await boot();
    const ready = message({ photo: { width: 10, height: 10, state: 'ready' } });
    w.client.receivePhoto('bob', { width: 10, height: 10 });
    const id = w.client.receivePhoto('bob', { width: 10, height: 10 }).id;
    w.client.finishPhoto(id, JPEG);
    const first = { ...ready, id };
    const view = renderWithSession(<MessageBubble message={first} peer="bob" onRetry={noop} onDiscard={noop} />, { session: w.session });
    await act(settle);
    expect(created).toBe(1);
    view.rerender(<SessionContext.Provider value={w.session}><MessageBubble message={{ ...first, photo: { width: 10, height: 10, state: 'failed' } }} peer="bob" onRetry={noop} onDiscard={noop} /></SessionContext.Provider>);
    await act(settle);
    expect(revoked).toEqual(['blob:test/1']);
    view.rerender(<SessionContext.Provider value={w.session}><MessageBubble message={first} peer="bob" onRetry={noop} onDiscard={noop} /></SessionContext.Provider>);
    await act(settle);
    view.unmount();
    expect(revoked).toEqual(['blob:test/1', 'blob:test/2']);
  });

  it('your own photo has the alt "Your photo"', async () => {
    const w = await boot();
    await showConversation(w);
    await w.session.sendPhoto('bob', { bytes: JPEG, width: 5, height: 5 }, '');
    await act(settle);
    expect(screen.getByAltText('Your photo')).toBeInTheDocument();
  });
});

describe('photo viewer', () => {
  async function ready() {
    const w = await boot();
    await showConversation(w);
    const m = w.client.receivePhoto('bob', { width: 40, height: 30 });
    w.client.finishPhoto(m.id, JPEG);
    await act(settle);
    return { w, m };
  }

  it('opens on a tap, saves with the message date, and Close and Escape close it', async () => {
    const user = userEvent.setup();
    const { m } = await ready();
    await user.click(screen.getByRole('button', { name: 'Photo from bob' }));
    const dialog = screen.getByRole('dialog');
    const d = new Date(m.at);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const save = screen.getByRole('link', { name: 'Save' });
    expect(save).toHaveAttribute('download', `orbit-photo-${date}.jpg`);
    expect(save).toHaveAttribute('href', 'blob:test/1');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Photo from bob' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps Tab inside the viewer', async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole('button', { name: 'Photo from bob' }));
    const dialog = screen.getByRole('dialog');
    for (let i = 0; i < 4; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });
});

describe('chat list preview', () => {
  const row = (last: Message): void => {
    render(
      <MemoryRouter>
        <ConversationRow conversation={{ username: 'bob', last, unread: 0, identity: 'trusted', failed: 0 }} now={NOW} open={false} />
      </MemoryRouter>,
    );
  };

  it('shows the caption, or "Photo" when there is none', () => {
    row(message({ body: 'Sunset', photo: { width: 1, height: 1, state: 'ready' } }));
    expect(screen.getByText('Sunset')).toBeInTheDocument();
  });

  it('says "Photo" without a caption', () => {
    row(message({ photo: { width: 1, height: 1, state: 'ready' } }));
    expect(screen.getByText('Photo')).toBeInTheDocument();
  });
});
