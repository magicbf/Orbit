import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { boot, showConversation, type World } from './conversation-world';

afterEach(() => {
  vi.useRealTimers();
});

const box = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Message bob' });
const typingCalls = (w: World): unknown[][] => w.client.calls.filter((c) => c.method === 'typing').map((c) => c.args);

async function open(): Promise<World> {
  const w = await boot();
  await showConversation(w);
  vi.useFakeTimers();
  return w;
}

describe('typing indicator', () => {
  it('typing in a non-empty composer calls client.typing, clearing it does not', async () => {
    const w = await open();
    fireEvent.change(box(), { target: { value: 'h' } });
    expect(typingCalls(w)).toEqual([['bob']]);
    fireEvent.change(box(), { target: { value: '' } });
    expect(typingCalls(w)).toHaveLength(1);
  });

  it('shows "typing…" in a polite live region, then hides after 6 000 ms', async () => {
    const w = await open();
    expect(screen.queryByText('typing…')).toBeNull();
    act(() => w.client.receiveTyping('bob'));
    const line = screen.getByText('typing…');
    expect(line.closest('[role="status"]')).not.toBeNull();
    act(() => void vi.advanceTimersByTime(5_999));
    expect(screen.getByText('typing…')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(1));
    expect(screen.queryByText('typing…')).toBeNull();
  });

  it('another typing event restarts the 6 000 ms', async () => {
    const w = await open();
    act(() => w.client.receiveTyping('bob'));
    act(() => void vi.advanceTimersByTime(4_000));
    act(() => w.client.receiveTyping('bob'));
    act(() => void vi.advanceTimersByTime(4_000));
    expect(screen.getByText('typing…')).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(2_000));
    expect(screen.queryByText('typing…')).toBeNull();
  });

  it('hides at once when a message from the contact arrives', async () => {
    const w = await open();
    act(() => w.client.receiveTyping('bob'));
    expect(screen.getByText('typing…')).toBeInTheDocument();
    act(() => void w.client.receive('bob', 'hi'));
    expect(screen.queryByText('typing…')).toBeNull();
  });

  it('shows nothing for another name', async () => {
    const w = await open();
    act(() => w.client.receiveTyping('carol'));
    expect(screen.queryByText('typing…')).toBeNull();
  });
});
