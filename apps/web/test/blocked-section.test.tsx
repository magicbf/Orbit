import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryStore } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { Settings } from '../src/screens/Settings';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function show(blocked: string[]) {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  client.seedBlocked(...blocked);
  const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  await act(() => session.boot());
  const view = renderWithSession(<Settings />, { session });
  await act(settle);
  return { ...view, client };
}

describe('Settings: Blocked people', () => {
  it('is hidden when nobody is blocked', async () => {
    await show([]);
    expect(screen.queryByRole('heading', { name: 'Blocked people' })).not.toBeInTheDocument();
  });

  it('lists the blocked names, each with Unblock', async () => {
    await show(['zed', 'bob']);
    const section = screen.getByRole('heading', { name: 'Blocked people' }).closest('section')!;
    const items = within(section).getAllByRole('listitem');
    expect(items.map((li) => within(li).getByText(/^(bob|zed)$/).textContent)).toEqual(['bob', 'zed']);
    expect(within(section).getByRole('button', { name: 'Unblock bob' })).toBeInTheDocument();
  });

  it('Unblock calls contacts.unblock and removes the name (the section goes with the last one)', async () => {
    const user = userEvent.setup();
    const { client } = await show(['bob']);
    await user.click(screen.getByRole('button', { name: 'Unblock bob' }));
    await act(settle);
    expect(client.calls.filter((c) => c.method === 'contacts.unblock').map((c) => c.args)).toEqual([['bob']]);
    expect(screen.queryByRole('heading', { name: 'Blocked people' })).not.toBeInTheDocument();
  });

  it('shows a failed unblock and keeps the name', async () => {
    const user = userEvent.setup();
    const { client } = await show(['bob']);
    client.failNext('contacts.unblock', 'network');
    await user.click(screen.getByRole('button', { name: 'Unblock bob' }));
    await act(settle);
    expect(screen.getByText('bob')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('picks up a block made elsewhere', async () => {
    const { client } = await show([]);
    await act(async () => {
      await client.contacts.block('mallory');
    });
    await act(settle);
    expect(screen.getByText('mallory')).toBeInTheDocument();
  });
});
