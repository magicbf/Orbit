import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type JSX } from 'react';
import { useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../src/app/App';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession, type RenderWithSessionOptions } from '../src/test-support/render';
import { mockViewport } from '../src/test-support/viewport';

type User = ReturnType<typeof userEvent.setup>;

function Where(): JSX.Element {
  const { pathname, search, hash } = useLocation();
  return <p data-testid="where">{`${pathname}${search}${hash}`}</p>;
}

/** The whole app below the boot (shell and routes) on `route`, the session booted. */
async function open(opts: RenderWithSessionOptions = {}) {
  const view = renderWithSession(
    <>
      <AppShell />
      <Where />
    </>,
    opts,
  );
  await act(() => view.session.boot());
  return view;
}

const where = (): string => screen.getByTestId('where').textContent ?? '';
const h1 = (name: string | RegExp) => screen.findByRole('heading', { level: 1, name });
const codeBoxes = (): HTMLInputElement[] => within(screen.getByRole('group', { name: 'Authenticator code' })).getAllByRole('textbox');

async function signIn(user: User, username?: string): Promise<void> {
  if (username !== undefined) await user.type(screen.getByLabelText('Username'), username);
  await user.type(screen.getByLabelText('Password'), 'password');
  await user.click(codeBoxes()[0]!);
  await user.keyboard('123456');
  await user.click(screen.getByRole('button', { name: 'Continue' }));
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.title = '';
});

describe('the assembled app', () => {
  it('signed-out user reaches sign-in; after login the chat list shows', async () => {
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'maya', state: 'signed_out' }) });
    expect(await h1('Welcome back')).toBeInTheDocument();
    await signIn(user);
    expect(await h1('Chats')).toBeInTheDocument();
    expect(where()).toBe('/');
    // The chat list sits in the frame, with the navigation of the three destinations.
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getAllByRole('link').map((l) => l.textContent)).toEqual(['Chats', 'Devices', 'Settings']);
  });

  it('create account then land in the chat list', async () => {
    const user = userEvent.setup();
    await open({ client: new FakeClient(), route: '/create' });
    await user.type(await screen.findByLabelText('Username'), 'maya');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.type(screen.getByLabelText('Repeat password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await h1('Set up two-step login');
    await user.click(codeBoxes()[0]!);
    await user.keyboard('123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await h1('Save your recovery code');
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    expect(await h1('Chats')).toBeInTheDocument();
    expect(where()).toBe('/');
  });

  it('new chat to bob opens an empty conversation and sending shows the bubble', async () => {
    const user = userEvent.setup();
    const { client } = await open({ client: new FakeClient({ username: 'alice' }) });
    await user.click((await screen.findAllByRole('button', { name: 'New chat' }))[0]!);
    await user.type(screen.getByLabelText('Username'), 'bob');
    await user.click(screen.getByRole('button', { name: 'Start chat' }));
    expect(await screen.findByRole('region', { name: 'bob' })).toBeInTheDocument();
    expect(where()).toBe('/chats/bob');
    await user.type(screen.getByRole('textbox', { name: 'Message bob' }), 'hello bob');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await within(screen.getByRole('main')).findByText('hello bob')).toBeInTheDocument();
    expect(client.calls.filter((c) => c.method === 'send').map((c) => c.args)).toEqual([['bob', 'hello bob']]);
    // One h1 on the page: the list's.
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('an incoming message raises the badge and the title', async () => {
    const { client } = await open({ client: new FakeClient({ username: 'alice' }) });
    expect(await h1('Chats')).toBeInTheDocument();
    expect(document.title).toBe('Orbit');
    await act(async () => {
      client.receive('bob', 'are you there');
      await settle();
    });
    expect(document.title).toBe('(1) Orbit');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('link', { name: /Chats/ })).toHaveTextContent('1');
    expect(screen.getByRole('link', { name: /bob/ })).toBeInTheDocument();
  });

  it('signing out returns to sign-in', async () => {
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'alice' }), route: '/settings' });
    expect(await h1('Settings')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await h1('Welcome back')).toBeInTheDocument();
    expect(where()).toBe('/');
    expect(screen.getByText('alice')).toBeInTheDocument();
  });

  it('a signedOut event while in a conversation returns to sign-in with the revoked notice', async () => {
    const { client } = await open({ client: new FakeClient({ username: 'alice' }), route: '/chats/bob' });
    expect(await screen.findByRole('region', { name: 'bob' })).toBeInTheDocument();
    act(() => client.revoke());
    expect(await h1('Welcome back')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/signed out from another device/i);
  });

  it('phone layout: list, conversation, back', async () => {
    mockViewport(390);
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'alice' });
    client.seed('bob', [{ direction: 'in', body: 'hi alice' }]);
    await open({ client });
    // Only the list; the tab bar is the navigation.
    expect(await h1('Chats')).toBeInTheDocument();
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: /bob/ }));
    const main = await screen.findByRole('main');
    expect(within(main).getByRole('region', { name: 'bob' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 1, name: 'Chats' })).not.toBeInTheDocument();
    // The list is hidden from assistive technology: the conversation title is the one exposed h1.
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['bob']);
    // Contact details open as a sheet and close again.
    await user.click(within(main).getByRole('button', { name: 'Contact details' }));
    const sheet = await screen.findByRole('dialog', { name: 'Contact details' });
    await user.click(within(sheet).getByRole('button', { name: /close/i }));
    expect(screen.queryByRole('dialog', { name: 'Contact details' })).not.toBeInTheDocument();
    await user.click(within(main).getByRole('link', { name: 'Back to chats' }));
    expect(await h1('Chats')).toBeInTheDocument();
    expect(where()).toBe('/');
  });

  it('phone: Devices and Settings expose exactly one h1', async () => {
    mockViewport(390);
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'alice' }) });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('link', { name: 'Devices' }));
    await h1('Devices');
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Devices']);
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: 'Settings' }));
    await h1('Settings');
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Settings']);
  });

  it('tablet with a conversation open: the list h1 stays the only h1', async () => {
    mockViewport(900);
    await open({ client: new FakeClient({ username: 'alice' }), route: '/chats/bob' });
    await screen.findByRole('region', { name: 'bob' });
    expect(screen.getAllByRole('heading', { level: 1 }).map((h) => h.textContent)).toEqual(['Chats']);
  });

  it('desktop layout shows the contact details column beside the conversation', async () => {
    mockViewport(1400);
    await open({ client: new FakeClient({ username: 'alice' }), route: '/chats/bob' });
    const details = await screen.findByRole('complementary', { name: 'Details' });
    expect(within(details).getByText('@bob')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('devices and settings open inside the frame with one h1', async () => {
    mockViewport(1400);
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'alice' }) });
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('link', { name: 'Devices' }));
    expect(await h1('Devices')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await user.click(within(nav).getByRole('link', { name: 'Settings' }));
    expect(await h1('Settings')).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(where()).toBe('/settings');
  });

  it('deep link /chats/bob while signed out goes to sign-in and, after login, to the conversation', async () => {
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'alice', state: 'signed_out' }), route: '/chats/bob' });
    expect(await h1('Welcome back')).toBeInTheDocument();
    // Nothing but the path: no secrets and no query in the URL.
    expect(where()).toBe('/');
    await signIn(user);
    expect(await screen.findByRole('region', { name: 'bob' })).toBeInTheDocument();
    await waitFor(() => expect(where()).toBe('/chats/bob'));
  });

  it('a deep link that is not a page of the app is not remembered', async () => {
    const user = userEvent.setup();
    await open({ client: new FakeClient({ username: 'alice', state: 'signed_out' }), route: '/nowhere' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Back to Orbit' }));
    expect(await h1('Welcome back')).toBeInTheDocument();
    await signIn(user);
    expect(await h1('Chats')).toBeInTheDocument();
    expect(where()).toBe('/');
  });

  it('asks the browser to keep the data once after a sign-in and after creating an account', async () => {
    const user = userEvent.setup();
    const persist = vi.fn(() => Promise.resolve(true));
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator) as Navigator, { storage: { persisted: () => Promise.resolve(false), persist } }));
    const first = await open({ client: new FakeClient({ username: 'maya', state: 'signed_out' }) });
    await signIn(user);
    await h1('Chats');
    await waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    first.unmount();

    persist.mockClear();
    await open({ client: new FakeClient(), route: '/create' });
    await user.type(await screen.findByLabelText('Username'), 'maya');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.type(screen.getByLabelText('Repeat password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await h1('Set up two-step login');
    expect(persist).not.toHaveBeenCalled();
    await user.click(codeBoxes()[0]!);
    await user.keyboard('123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await h1('Save your recovery code');
    await waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
  });

  it('a login that stored the token before a network error in its setup continues as signed in', async () => {
    const user = userEvent.setup();
    const { client } = await open({ client: new FakeClient({ username: 'maya', state: 'signed_out' }) });
    client.failNextLoginAfterToken('network');
    await signIn(user);
    expect(await h1('Chats')).toBeInTheDocument();
    // One login call only: a second would be refused as `invalid_state`.
    expect(client.calls.filter((c) => c.method === 'account.login')).toHaveLength(1);
  });
});
