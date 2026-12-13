import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryStore } from '@orbit/client-core';
import { describe, expect, it, vi } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { Settings } from '../src/screens/Settings';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function show() {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  await act(() => session.boot());
  renderWithSession(<Settings />, { session });
  await act(settle);
  return client;
}

describe('Settings: Privacy', () => {
  it('shows the two switches and the help line between Appearance and Account', async () => {
    await show();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings.indexOf('Privacy')).toBe(headings.indexOf('Appearance') + 1);
    expect(headings.indexOf('Account')).toBe(headings.indexOf('Privacy') + 1);
    expect(screen.getByRole('switch', { name: 'Send read receipts' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Show typing' })).toBeChecked();
    expect(screen.getByText("When this is off, you don't see when others read your messages either.")).toBeInTheDocument();
  });

  it('toggling a switch calls settings.set', async () => {
    const client = await show();
    const set = vi.spyOn(client.settings, 'set');
    await userEvent.click(screen.getByRole('switch', { name: 'Send read receipts' }));
    await act(settle);
    expect(set).toHaveBeenCalledWith({ readReceipts: false });
    expect(screen.getByRole('switch', { name: 'Send read receipts' })).not.toBeChecked();
    await userEvent.click(screen.getByRole('switch', { name: 'Show typing' }));
    expect(set).toHaveBeenCalledWith({ typing: false });
  });

  it('a settingsChanged refreshes the switches', async () => {
    const client = await show();
    await act(async () => {
      await client.settings.set({ typing: false });
    });
    await act(settle);
    expect(screen.getByRole('switch', { name: 'Show typing' })).not.toBeChecked();
  });
});
