import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ERROR_TEXTS } from '../src/app/errors';
import { Devices } from '../src/screens/Devices';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const DAY = 24 * 60 * 60 * 1000;

async function show(setup: (c: FakeClient) => void = () => {}) {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  setup(client);
  const w = renderWithSession(<Devices />, { client });
  await act(settle);
  return w;
}

const rowOf = (name: RegExp | string): HTMLElement => screen.getByRole('listitem', { name });

describe('devices', () => {
  it('lists this device and others with dates; self cannot be removed', async () => {
    await show((c) => {
      c.addDevice({ createdAt: new Date(2026, 5, 3, 12).getTime() });
    });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    const self = items[0] as HTMLElement;
    expect(within(self).getByText('This device')).toBeInTheDocument();
    expect(within(self).queryByRole('button', { name: /remove/i })).toBeNull();
    const other = items[1] as HTMLElement;
    expect(within(other).queryByText('This device')).toBeNull();
    expect(other).toHaveTextContent(/June.*2026|2026.*June|2026/);
    expect(within(other).getByRole('button', { name: /remove device 2/i })).toBeInTheDocument();
    expect(screen.getByText(/linking another device/i)).toBeInTheDocument();
  });

  it('Remove asks to confirm, calls devices.remove, and the row disappears', async () => {
    const user = userEvent.setup();
    const w = await show((c) => {
      c.addDevice();
    });
    await user.click(screen.getByRole('button', { name: /remove device 2/i }));
    const dialog = screen.getByRole('dialog');
    expect(w.client.calls.filter((c) => c.method === 'devices.remove')).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await act(settle);
    expect(w.client.calls.filter((c) => c.method === 'devices.remove')).toEqual([{ method: 'devices.remove', args: [2] }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
  });

  it('Cancel in the confirmation removes nothing', async () => {
    const user = userEvent.setup();
    const w = await show((c) => {
      c.addDevice();
    });
    await user.click(screen.getByRole('button', { name: /remove device 2/i }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(w.client.calls.some((c) => c.method === 'devices.remove')).toBe(false);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('a failed removal shows the text and keeps the row', async () => {
    const user = userEvent.setup();
    const w = await show((c) => {
      c.addDevice();
      c.failNext('devices.remove', 'network');
    });
    await user.click(screen.getByRole('button', { name: /remove device 2/i }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(ERROR_TEXTS.network);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    // Try again from the same confirmation.
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await act(settle);
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(w.client.calls.filter((c) => c.method === 'devices.remove')).toHaveLength(2);
  });

  it('a list that cannot be verified (bad_response) shows an error state, not an empty list', async () => {
    const user = userEvent.setup();
    const w = await show((c) => {
      c.addDevice({ createdAt: Date.now() - DAY });
      c.failNext('devices.list', 'bad_response');
    });
    expect(screen.getByRole('alert')).toHaveTextContent(ERROR_TEXTS.bad_response);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(/no devices/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await act(settle);
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(w.client.calls.filter((c) => c.method === 'devices.list')).toHaveLength(2);
  });
});
