import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type JSX } from 'react';
import { useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../src/app/App';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import { mockViewport } from '../src/test-support/viewport';

const PHONE = 390;
const DESKTOP = 1280;

function Where(): JSX.Element {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

const where = (): string => screen.getByTestId('where').textContent ?? '';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function open(route: string, width: number, seed: (c: FakeClient) => void = () => {}) {
  mockViewport(width);
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  seed(client);
  const view = renderWithSession(
    <>
      <AppShell />
      <Where />
    </>,
    { client, route },
  );
  await act(() => view.session.boot());
  await act(settle);
  return { ...view, client };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.title = '';
});

describe('requests on a phone', () => {
  it('lists a request on the Requests page and not among the chats', async () => {
    const { client } = await open('/requests', PHONE, (c) => {
      c.receiveRequest('stranger', 'hello, you do not know me');
      c.seed('maya', [{ direction: 'in', body: 'hi from a contact' }]);
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Requests' })).toBeInTheDocument();
    const row = screen.getByRole('link', { name: /stranger/ });
    expect(row).toHaveAttribute('href', '/requests/stranger');
    expect(within(row).getByText('hello, you do not know me')).toBeInTheDocument();
    expect(screen.queryByText('maya')).not.toBeInTheDocument();
    expect(client.calls.some((c) => c.method === 'requests.list')).toBe(true);
  });

  it('keeps a request out of the chat list', async () => {
    await open('/', PHONE, (c) => c.receiveRequest('stranger', 'hello'));
    expect(screen.getByRole('heading', { level: 1, name: 'Chats' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /stranger/ })).not.toBeInTheDocument();
  });

  it('shows the count on the Requests tab, between Chats and Devices', async () => {
    await open('/', PHONE, (c) => {
      c.receiveRequest('stranger', 'one');
      c.receiveRequest('other', 'two');
      c.receiveRequest('other', 'three');
    });
    const tabs = screen.getByRole('navigation', { name: 'Main' });
    expect(within(tabs).getAllByRole('link').map((a) => a.textContent?.replace(/\d+ waiting|\d+$/, '').trim())).toEqual([
      'Chats',
      'Requests',
      'Devices',
      'Settings',
    ]);
    const tab = within(tabs).getByRole('link', { name: /^Requests/ });
    expect(tab).toHaveTextContent('2');
    expect(within(tab).getByText('2 waiting')).toBeInTheDocument();
  });

  it('shows no badge without requests and updates live', async () => {
    const { client } = await open('/', PHONE);
    const tabs = screen.getByRole('navigation', { name: 'Main' });
    expect(within(tabs).getByRole('link', { name: 'Requests' })).toBeInTheDocument();
    act(() => void client.receiveRequest('stranger', 'hi'));
    await act(settle);
    expect(within(tabs).getByText('1 waiting')).toBeInTheDocument();
  });

  it('shows an empty state on the Requests page', async () => {
    await open('/requests', PHONE);
    expect(await screen.findByText('No message requests.')).toBeInTheDocument();
  });

  it('accepting a request from its page moves it to the chats', async () => {
    const user = userEvent.setup();
    const { client } = await open('/requests/stranger', PHONE, (c) => c.receiveRequest('stranger', 'hello there'));
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await act(settle);
    expect(client.calls.filter((c) => c.method === 'requests.accept')).toEqual([{ method: 'requests.accept', args: ['stranger'] }]);
    expect(where()).toBe('/');
    expect(await screen.findByRole('link', { name: /stranger/ })).toHaveAttribute('href', '/chats/stranger');
    expect(within(screen.getByRole('navigation', { name: 'Main' })).queryByText(/waiting/)).not.toBeInTheDocument();
  });
});

describe('requests on a wide layout', () => {
  it('shows a Requests section above the chats only when requests exist, and no rail item', async () => {
    const { client, container } = await open('/', DESKTOP, (c) => c.seed('maya', [{ direction: 'in', body: 'hi' }]));
    expect(screen.queryByRole('heading', { name: 'Requests' })).not.toBeInTheDocument();
    act(() => void client.receiveRequest('stranger', 'let me in'));
    await act(settle);
    const heading = await screen.findByRole('heading', { name: 'Requests' });
    const section = heading.closest('section')!;
    expect(within(section).getByRole('link', { name: /stranger/ })).toHaveAttribute('href', '/requests/stranger');
    // Above the chat rows.
    const chats = screen.getByRole('list', { name: 'Chats' });
    expect(section.compareDocumentPosition(chats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The rail has no Requests item.
    const rail = container.querySelector('.frame__rail')!;
    expect(within(rail as HTMLElement).queryByRole('link', { name: /Requests/ })).not.toBeInTheDocument();
    expect(within(rail as HTMLElement).getAllByRole('link')).toHaveLength(3);
  });

  it('opens a request beside the list and the section goes once it is decided', async () => {
    const user = userEvent.setup();
    await open('/', DESKTOP, (c) => c.receiveRequest('stranger', 'let me in'));
    await user.click(await screen.findByRole('link', { name: /stranger/ }));
    expect(where()).toBe('/requests/stranger');
    expect(await screen.findByText('let me in', { selector: 'p, li, div' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Requests' })).not.toBeInTheDocument());
    expect(where()).toBe('/');
  });
});
