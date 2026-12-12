import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
    expect(screen.queryByText(/coming later/i)).toBeNull();
    expect(screen.queryByText('Waiting to link')).toBeNull();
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

describe('devices: waiting and linking', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a device the signed list does not name reads "Waiting to link"; a listed one does not', async () => {
    await show((c) => {
      c.addDevice();
      c.addDevice({ listed: false });
    });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(within(items[1] as HTMLElement).queryByText('Waiting to link')).toBeNull();
    expect(within(items[2] as HTMLElement).getByText('Waiting to link')).toBeInTheDocument();
  });

  it('the code field is for typing a code: autocomplete off, characters capitalised', async () => {
    await show();
    const field = screen.getByLabelText('Code from the new browser');
    expect(field).toHaveAttribute('autocomplete', 'off');
    expect(field).toHaveAttribute('autocapitalize', 'characters');
  });

  it('Link sends the code, clears the field and says Sent', async () => {
    const user = userEvent.setup();
    const w = await show((c) => {
      c.addDevice({ listed: false });
      c.scriptApproveLink({ deviceId: 2 });
    });
    await user.type(screen.getByLabelText('Code from the new browser'), 'abcd-efgh-jkmn');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    expect(w.client.calls.filter((c) => c.method === 'devices.approveLink')).toEqual([{ method: 'devices.approveLink', args: ['abcd-efgh-jkmn'] }]);
    expect(screen.getByRole('status')).toHaveTextContent('Sent. The new browser finishes on its own.');
    expect(screen.getByLabelText('Code from the new browser')).toHaveValue('');
  });

  it('re-reads the list every 2.5 s and says Linked once the new device is listed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const w = await show((c) => {
      c.addDevice({ listed: false });
      c.scriptApproveLink({ deviceId: 2 });
    });
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    const lists = (): number => w.client.calls.filter((c) => c.method === 'devices.list').length;
    const before = lists();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(lists()).toBe(before + 1);
    expect(screen.queryByText('Linked')).toBeNull();
    expect(screen.getByText('Waiting to link')).toBeInTheDocument();
    w.client.listDevice(2);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(screen.getByText('Linked')).toBeInTheDocument();
    expect(screen.queryByText('Waiting to link')).toBeNull();
    const after = lists();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(lists()).toBe(after);
  });

  it('gives up after 60 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const w = await show((c) => {
      c.addDevice({ listed: false });
      c.scriptApproveLink({ deviceId: 2 });
    });
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    const before = w.client.calls.filter((c) => c.method === 'devices.list').length;
    await act(() => vi.advanceTimersByTimeAsync(70_000));
    expect(w.client.calls.filter((c) => c.method === 'devices.list').length - before).toBe(24);
    expect(screen.queryByText('Linked')).toBeNull();
  });

  it('link_not_found shows the calm message and keeps the code to correct', async () => {
    const user = userEvent.setup();
    await show();
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent('No device is waiting with that code. Check it and try again.');
    expect(screen.getByLabelText('Code from the new browser')).toHaveValue('ABCD-EFGH-JKMN');
  });

  it('another failure uses the generic error text', async () => {
    const user = userEvent.setup();
    const w = await show();
    w.client.failNext('devices.approveLink', 'network');
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    expect(screen.getByRole('alert')).toHaveTextContent(ERROR_TEXTS.network);
  });

  it('never puts the code in storage or the address', async () => {
    const user = userEvent.setup();
    await show((c) => c.scriptApproveLink({ deviceId: 2 }));
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain('JKMN');
    expect(location.href).not.toContain('JKMN');
  });

  it('Link again while a poll is in flight runs one chain and never says Linked for the earlier device', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const w = await show((c) => {
      c.addDevice({ listed: false });
      c.addDevice({ listed: false });
      c.scriptApproveLink({ deviceId: 2 }, { deviceId: 3 });
    });
    const lists = (): number => w.client.calls.filter((c) => c.method === 'devices.list').length;
    // Hold the first poll's list call.
    const realList = w.client.devices.list;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(w.client.devices, 'list').mockImplementationOnce(async () => {
      const listing = await realList();
      await held;
      return { ...listing, list: { version: 9, deviceIds: [1, 2] } };
    });
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    // Second link while the first poll is held.
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMP');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    release();
    await act(settle);
    // The old poll said device 2 is listed: that must not show Linked for the new link (device 3).
    expect(screen.queryByText('Linked')).toBeNull();
    const base = lists();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(lists()).toBe(base + 1);
  });

  it('leaving the screen mid-poll stops polling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const w = await show((c) => {
      c.addDevice({ listed: false });
      c.scriptApproveLink({ deviceId: 2 });
    });
    await user.type(screen.getByLabelText('Code from the new browser'), 'ABCD-EFGH-JKMN');
    await user.click(screen.getByRole('button', { name: 'Link' }));
    await act(settle);
    await act(() => vi.advanceTimersByTimeAsync(2500));
    const count = w.client.calls.filter((c) => c.method === 'devices.list').length;
    w.unmount();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(w.client.calls.filter((c) => c.method === 'devices.list').length).toBe(count);
  });
});
