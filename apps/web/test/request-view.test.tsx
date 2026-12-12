import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type JSX } from 'react';
import { Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { RequestView } from '../src/screens/RequestView';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

function Where(): JSX.Element {
  return <p data-testid="where">{useLocation().pathname}</p>;
}
const where = (): string => screen.getByTestId('where').textContent ?? '';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function open(seed: (c: FakeClient) => void = (c) => void c.receiveRequest('stranger', 'first words')) {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  seed(client);
  const view = renderWithSession(
    <>
      <Routes>
        <Route path="/requests/:username" element={<RequestView />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </>,
    { client, route: '/requests/stranger' },
  );
  await act(() => view.session.boot());
  await act(settle);
  return { ...view, client };
}

const calls = (c: FakeClient, method: string) => c.calls.filter((x) => x.method === method);

describe('RequestView', () => {
  it('shows the full messages read only, with the explanation under them', async () => {
    const long = 'x'.repeat(300);
    await open((c) => {
      c.receiveRequest('stranger', 'first words');
      c.receiveRequest('stranger', long);
    });
    expect(screen.getByRole('heading', { name: 'stranger' })).toBeInTheDocument();
    expect(screen.getByText('first words')).toBeInTheDocument();
    expect(screen.getByText(long)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByText('Accepting lets stranger message you like a contact.')).toBeInTheDocument();
  });

  it('renders message text as text, not markup', async () => {
    const { container } = await open((c) => void c.receiveRequest('stranger', '<img src=x onerror=alert(1)> <b>hi</b>'));
    expect(screen.getByText('<img src=x onerror=alert(1)> <b>hi</b>')).toBeInTheDocument();
    expect(container.querySelector('img, b')).toBeNull();
  });

  it('Accept calls requests.accept and goes to /', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await act(settle);
    expect(calls(client, 'requests.accept')).toHaveLength(1);
    expect(calls(client, 'requests.accept')[0]?.args).toEqual(['stranger']);
    expect(where()).toBe('/');
  });

  it('Delete calls requests.delete and goes to /', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await act(settle);
    expect(calls(client, 'requests.delete')[0]?.args).toEqual(['stranger']);
    expect(where()).toBe('/');
  });

  it('Block asks first: Cancel leaves everything as it was', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(screen.getByRole('button', { name: 'Block' }));
    const dialog = screen.getByRole('dialog', { name: 'Block stranger?' });
    expect(within(dialog).getByText("They won't be able to message you. They aren't told.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(calls(client, 'contacts.block')).toHaveLength(0);
    expect(where()).toBe('/requests/stranger');
  });

  it('Escape closes the block dialog without blocking', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(screen.getByRole('button', { name: 'Block' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(calls(client, 'contacts.block')).toHaveLength(0);
  });

  it('confirming Block calls contacts.block and goes to /', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await user.click(screen.getByRole('button', { name: 'Block' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Block' }));
    await act(settle);
    expect(calls(client, 'contacts.block')[0]?.args).toEqual(['stranger']);
    expect(await client.contacts.blocked()).toEqual(['stranger']);
    expect(where()).toBe('/');
  });

  it('a failed action stays on the page and says so', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    client.failNext('requests.accept', 'network');
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await act(settle);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(where()).toBe('/requests/stranger');
  });

  it('leaves for / when there is no such request', async () => {
    await open(() => {});
    expect(where()).toBe('/');
  });

  it('a further message of the sender appears live', async () => {
    const { client } = await open();
    act(() => void client.receiveRequest('stranger', 'second message'));
    await act(settle);
    expect(screen.getByText('second message')).toBeInTheDocument();
  });
});
