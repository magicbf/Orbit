import { OrbitError } from '@orbit/client-core';
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError } from '../src/app/errors';
import { boot, pointer, settle, showConversation, type World } from './conversation-world';

afterEach(() => {
  vi.unstubAllGlobals();
});

const box = (name = 'bob'): HTMLTextAreaElement => screen.getByRole('textbox', { name: `Message ${name}` });
const sends = (w: World): unknown[][] => w.client.calls.filter((c) => c.method === 'send').map((c) => c.args);
const sendButton = (): HTMLButtonElement => screen.getByRole('button', { name: 'Send' });

describe('composer', () => {
  it('Enter sends and Shift+Enter inserts a newline', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    await user.type(box(), 'hello{Shift>}{Enter}{/Shift}world');
    expect(box()).toHaveValue('hello\nworld');
    expect(sends(w)).toEqual([]);
    await user.keyboard('{Enter}');
    await act(settle);
    expect(sends(w)).toEqual([['bob', 'hello\nworld']]);
    expect(box()).toHaveValue('');
  });

  it('on a touch screen Enter inserts a newline and the Send button sends', async () => {
    pointer('coarse');
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    // No autofocus on a phone: the keyboard would pop up over the history.
    expect(box()).not.toHaveFocus();
    await user.type(box(), 'one{Enter}two');
    expect(box()).toHaveValue('one\ntwo');
    expect(sends(w)).toEqual([]);
    await user.click(sendButton());
    await act(settle);
    expect(sends(w)).toEqual([['bob', 'one\ntwo']]);
  });

  it('autofocuses on a fine pointer and keeps focus in the composer after sending', async () => {
    pointer('fine');
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    expect(box()).toHaveFocus();
    await user.type(box(), 'by click');
    await user.click(sendButton());
    await act(settle);
    expect(sends(w)).toEqual([['bob', 'by click']]);
    expect(box()).toHaveFocus();
  });

  it('empty and whitespace-only text cannot be sent', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    expect(sendButton()).toBeDisabled();
    await user.click(box());
    await user.keyboard('{Enter}');
    await user.type(box(), '   ');
    expect(sendButton()).toBeDisabled();
    await user.keyboard('{Enter}');
    fireEvent.change(box(), { target: { value: ' \n\t \n ' } });
    expect(sendButton()).toBeDisabled();
    await user.keyboard('{Enter}');
    await act(settle);
    expect(sends(w)).toEqual([]);
  });

  it('trailing whitespace is trimmed; leading spaces and inner newlines are kept', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    fireEvent.change(box(), { target: { value: '  indented\n\nline  \n\n ' } });
    await user.click(sendButton());
    await act(settle);
    expect(sends(w)).toEqual([['bob', '  indented\n\nline']]);
  });

  it('8000 units sends and 8001 is blocked with the counter message and no request', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    // Quiet below 7 500.
    fireEvent.change(box(), { target: { value: 'a'.repeat(7499) } });
    expect(screen.queryByText(/characters left/)).not.toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'a'.repeat(7500) } });
    expect(screen.getByText('500 characters left')).toBeInTheDocument();

    fireEvent.change(box(), { target: { value: 'a'.repeat(8001) } });
    expect(screen.getByText('1 character too long. Shorten the message to send it.')).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    box().focus();
    await user.keyboard('{Enter}');
    await act(settle);
    expect(sends(w)).toEqual([]);
    expect(box()).toHaveValue('a'.repeat(8001));

    // Trailing whitespace does not count: it is trimmed before sending.
    fireEvent.change(box(), { target: { value: `${'a'.repeat(8000)}   ` } });
    expect(screen.getByText('0 characters left')).toBeInTheDocument();
    await user.click(sendButton());
    await act(settle);
    expect(sends(w)).toEqual([['bob', 'a'.repeat(8000)]]);
  });

  it('counts UTF-16 units, as client-core does', async () => {
    const w = await boot();
    await showConversation(w);
    // 4 000 emoji of two units each = 8 000 units: allowed; one more is over.
    fireEvent.change(box(), { target: { value: '😀'.repeat(4000) } });
    expect(screen.getByText('0 characters left')).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: '😀'.repeat(4001) } });
    expect(screen.getByText('2 characters too long. Shorten the message to send it.')).toBeInTheDocument();
    expect(sends(w)).toEqual([]);
  });

  it('a lone surrogate is blocked with a clear message', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    fireEvent.change(box(), { target: { value: 'broken \uD83D text' } });
    await user.click(sendButton());
    await act(settle);
    // client-core refused it (invalid_request); nothing was queued and the text stays for the user to fix.
    expect(w.client.calls.filter((c) => c.method === 'send')).toHaveLength(1);
    expect(w.session.messages('bob').getSnapshot().messages).toEqual([]);
    expect(screen.getByRole('alert')).toHaveTextContent(describeError(new OrbitError('invalid_request')));
    expect(box()).toHaveValue('broken \uD83D text');
    // Editing clears the message.
    await user.type(box(), '!');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('the draft survives navigating away and back and is cleared after send', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    await user.type(box(), 'half a thought');
    await user.click(screen.getByRole('link', { name: 'Go elsewhere' }));
    expect(screen.getByText('Somewhere else')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Go to carol' }));
    expect(box('carol')).toHaveValue('');
    await user.type(box('carol'), 'for carol');
    await user.click(screen.getByRole('link', { name: 'Go to bob' }));
    expect(box()).toHaveValue('half a thought');
    await user.click(screen.getByRole('link', { name: 'Go to carol' }));
    expect(box('carol')).toHaveValue('for carol');
    await user.click(screen.getByRole('link', { name: 'Go to bob' }));
    await user.type(box(), ', finished{Enter}');
    await act(settle);
    expect(sends(w)).toEqual([['bob', 'half a thought, finished']]);
    await user.click(screen.getByRole('link', { name: 'Go elsewhere' }));
    await user.click(screen.getByRole('link', { name: 'Go to bob' }));
    expect(box()).toHaveValue('');
    // Drafts may hold private text: never in web storage.
    expect(JSON.stringify({ ...localStorage })).not.toContain('for carol');
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('for carol');
  });

  it('send errors (not_signed_in, invalid_request) show a toast', async () => {
    const user = userEvent.setup();
    const w = await boot();
    await showConversation(w);
    w.client.failNext('send', 'not_signed_in');
    await user.type(box(), 'first{Enter}');
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(describeError(new OrbitError('not_signed_in')));
    // The text is kept, so nothing is lost.
    expect(box()).toHaveValue('first');
    w.client.failNext('send', 'invalid_request');
    await user.keyboard('{Enter}');
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(describeError(new OrbitError('invalid_request')));
    await user.keyboard('{Enter}');
    await act(settle);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(box()).toHaveValue('');
  });

  it('the textarea grows with its content up to a limit', async () => {
    const w = await boot();
    await showConversation(w);
    const el = box();
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 96 });
    fireEvent.change(el, { target: { value: 'a\nb\nc\nd' } });
    expect(el.style.height).toBe('96px');
  });
});
