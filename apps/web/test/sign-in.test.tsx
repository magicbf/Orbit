import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ERROR_TEXTS } from '../src/app/errors';
import { AppRoutes } from '../src/app/routes';
import { SignIn } from '../src/screens/SignIn';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession, type RenderWithSessionOptions } from '../src/test-support/render';

type User = ReturnType<typeof userEvent.setup>;

/** The sign-in as the route table shows it; the session is booted first when `boot` (a remembered account). */
async function open({ boot = false, state = 'signed_out', ...opts }: RenderWithSessionOptions & { boot?: boolean; state?: 'signed_out' | 'signed_in' } = {}) {
  const client = opts.client ?? new FakeClient({ username: 'maya', state });
  const view = renderWithSession(<AppRoutes />, { ...opts, client });
  if (boot) await act(() => view.session.boot());
  return view;
}

const usernameField = (): HTMLInputElement => screen.getByLabelText('Username');
const passwordField = (): HTMLInputElement => screen.getByLabelText('Password');
const codeBoxes = (): HTMLInputElement[] => within(screen.getByRole('group', { name: 'Authenticator code' })).getAllByRole('textbox');
const codeValue = (): string => codeBoxes().map((b) => b.value).join('');
const submit = (): HTMLElement => screen.getByRole('button', { name: /^(Continue|Signing in)/ });

async function type(user: User, f: { username?: string; password?: string; code?: string }): Promise<void> {
  if (f.username !== undefined) await user.type(usernameField(), f.username);
  if (f.password !== undefined) await user.type(passwordField(), f.password);
  if (f.code !== undefined) {
    await user.click(codeBoxes()[0]!);
    await user.keyboard(f.code);
  }
}

const loginCalls = (client: FakeClient) => client.calls.filter((c) => c.method === 'account.login');

describe('sign-in screen', () => {
  it('signing in calls login with the typed username, password and code, then shows the chat list', async () => {
    const user = userEvent.setup();
    const { client, session } = await open();
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeInTheDocument();
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    await user.click(submit());
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(loginCalls(client)).toEqual([{ method: 'account.login', args: [{ username: 'maya', password: 'password', code: '123456' }] }]);
    expect(session.getSnapshot().phase).toBe('signed_in');
    expect(screen.queryByRole('heading', { name: 'Welcome back' })).not.toBeInTheDocument();
  });

  it('username is trimmed and lowercased for display and login', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await type(user, { username: '  MaYa  ', password: 'password', code: '123456' });
    await user.tab();
    expect(usernameField()).toHaveValue('maya');
    await user.click(submit());
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(loginCalls(client)[0]?.args).toEqual([{ username: 'maya', password: 'password', code: '123456' }]);
  });

  it('Continue is disabled until all three fields are filled and the code has 6 digits', async () => {
    const user = userEvent.setup();
    await open();
    expect(submit()).toBeDisabled();
    await type(user, { username: 'maya' });
    expect(submit()).toBeDisabled();
    await type(user, { password: 'password' });
    expect(submit()).toBeDisabled();
    await type(user, { code: '12345' });
    expect(submit()).toBeDisabled();
    await user.keyboard('6');
    expect(submit()).toBeEnabled();
    await user.clear(passwordField());
    expect(submit()).toBeDisabled();
    await type(user, { password: 'x' });
    expect(submit()).toBeEnabled();
    await user.clear(usernameField());
    expect(submit()).toBeDisabled();
  });

  it('invalid_credentials shows the text, clears the code and the password and keeps the username', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    client.failNext('account.login', 'invalid_credentials');
    await type(user, { username: 'maya', password: 'wrong-one', code: '123456' });
    await user.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_credentials);
    expect(usernameField()).toHaveValue('maya');
    expect(passwordField()).toHaveValue('');
    expect(codeValue()).toBe('');
    expect(submit()).toBeDisabled();
    // Focus lands on the first field to fill again, and typing there works.
    expect(passwordField()).toHaveFocus();
  });

  it('invalid_totp (use the server code) keeps the password out of the DOM after the failure', async () => {
    // A wrong authenticator code comes back from the server as invalid_credentials too (there is no separate code).
    const user = userEvent.setup();
    const { client, container } = await open();
    client.failNext('account.login', 'invalid_credentials');
    await type(user, { username: 'maya', password: 'sekret-pass-1', code: '000000' });
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(passwordField()).toHaveAttribute('type', 'text');
    await user.click(submit());
    await screen.findByRole('alert');
    const field = passwordField();
    expect(field.value).toBe('');
    expect(container.innerHTML).not.toContain('sekret-pass-1');
    expect(document.body.innerHTML).not.toContain('sekret-pass-1');
    for (const input of document.querySelectorAll('input')) expect(input.value).not.toContain('sekret');
  });

  it('rate_limited shows the wait and disables submit until it passes', async () => {
    // Real time: Testing Library's waiters cannot run under fake timers outside Jest. One second keeps it short.
    const user = userEvent.setup();
    const { client } = await open();
    client.failNext('account.login', 'rate_limited', 1);
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    await user.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent('Wait 1 second');
    await type(user, { password: 'password', code: '123456' });
    expect(submit()).toBeDisabled();
    await waitFor(() => expect(submit()).toBeEnabled(), { timeout: 3000 });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(submit());
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
  });

  it('network shows the offline text and keeps the fields', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    client.failNext('account.login', 'network');
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    await user.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.network);
    expect(usernameField()).toHaveValue('maya');
    expect(passwordField()).toHaveValue('password');
    expect(codeValue()).toBe('123456');
    expect(submit()).toBeEnabled();
    // Trying again works.
    await user.click(submit());
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
  });

  it("identity_required (a different account's data is here) shows the erase explanation", async () => {
    const user = userEvent.setup();
    const erase = vi.fn(() => Promise.resolve());
    // Not booted: the screen does not know the stored account, as when the store was opened by another sign-up.
    const { client } = await open({ actions: { erase } });
    await type(user, { username: 'bob', password: 'password', code: '123456' });
    await user.click(submit());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/another account/i);
    expect(alert).toHaveTextContent(/erase this browser/i);
    expect(passwordField()).toHaveValue('');
    expect(codeValue()).toBe('');
    expect(usernameField()).toHaveValue('bob');
    expect(loginCalls(client)).toHaveLength(1);
    await user.click(within(alert).getByRole('button', { name: 'Erase this browser' }));
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'erase');
    await user.click(within(dialog).getByRole('button', { name: 'Erase this browser' }));
    expect(erase).toHaveBeenCalledTimes(1);
  });

  it('a remembered account fixes the username and offers erase', async () => {
    const user = userEvent.setup();
    const erase = vi.fn(() => Promise.resolve());
    const { client } = await open({ boot: true, actions: { erase } });
    expect(screen.getByText(/Signed out as/)).toHaveTextContent('Signed out as maya');
    expect(screen.queryByRole('textbox', { name: 'Username' })).not.toBeInTheDocument();
    // Only the password and the code are asked for.
    await type(user, { password: 'password', code: '123456' });
    await user.click(submit());
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(loginCalls(client)[0]?.args).toEqual([{ username: 'maya', password: 'password', code: '123456' }]);
  });

  it('a remembered account: "Not you? Erase this browser" opens the erase dialog and erases through the app action', async () => {
    const user = userEvent.setup();
    const erase = vi.fn(() => Promise.resolve());
    await open({ boot: true, actions: { erase } });
    await user.click(screen.getByRole('button', { name: 'Not you? Erase this browser' }));
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    expect(erase).not.toHaveBeenCalled();
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'erase');
    await user.click(within(dialog).getByRole('button', { name: 'Erase this browser' }));
    expect(erase).toHaveBeenCalledTimes(1);
  });

  it('a remembered account shows why the user was signed out', async () => {
    const { session } = await open({ boot: true });
    act(() => session.setPhase('signed_out', { username: 'maya', signedOutReason: 'revoked' }));
    expect(screen.getByRole('status')).toHaveTextContent(/signed out/i);
  });

  it('a browser that was not linked in time says so, not that another device signed it out', async () => {
    const { session } = await open({ boot: true });
    act(() => session.setPhase('signed_out', { username: 'maya', signedOutReason: 'link_expired' }));
    expect(screen.getByRole('status')).toHaveTextContent("This browser wasn't linked in time. Sign in again to get a new code.");
    expect(screen.getByRole('status')).not.toHaveTextContent(/another device/i);
  });

  it('Enter submits', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    await user.click(passwordField());
    await user.keyboard('{Enter}');
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(loginCalls(client)).toHaveLength(1);
  });

  it('autocomplete attributes: username, current-password, one-time-code', async () => {
    await open();
    expect(usernameField()).toHaveAttribute('autocomplete', 'username');
    expect(passwordField()).toHaveAttribute('autocomplete', 'current-password');
    expect(codeBoxes()[0]).toHaveAttribute('autocomplete', 'one-time-code');
    expect(usernameField()).toHaveAttribute('autocapitalize', 'none');
    expect(usernameField()).toHaveAttribute('spellcheck', 'false');
  });

  it('Create account link goes to /create', async () => {
    await open();
    expect(screen.getByRole('link', { name: 'Create account' })).toHaveAttribute('href', '/create');
  });

  it('while submitting the button shows progress and a second submit is ignored', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    let release: () => void = () => {};
    const original = client.account.login.bind(client.account);
    const spy = vi.spyOn(client.account, 'login').mockImplementation(async (args) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(args);
    });
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    await user.click(submit());
    const busy = screen.getByRole('button', { name: /Signing in/ });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    await user.click(busy);
    await user.click(passwordField());
    await user.keyboard('{Enter}');
    expect(spy).toHaveBeenCalledTimes(1);
    // The fields cannot be edited while the request runs.
    expect(passwordField()).toHaveAttribute('readonly');
    release();
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('an invalid username shows an inline message and sends no request', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await type(user, { username: 'ma ya!', password: 'password', code: '123456' });
    await user.click(submit());
    expect(usernameField()).toHaveAccessibleDescription(/3 to 32 letters, digits or underscores/);
    expect(usernameField()).toHaveAttribute('aria-invalid', 'true');
    expect(usernameField()).toHaveFocus();
    expect(loginCalls(client)).toHaveLength(0);
    // The password and the code stay: nothing was sent.
    expect(passwordField()).toHaveValue('password');
    expect(codeValue()).toBe('123456');
  });

  it('a sign-in that succeeds but cannot load the account says so and does not claim success', async () => {
    const user = userEvent.setup();
    const { client, session } = await open();
    await type(user, { username: 'maya', password: 'password', code: '123456' });
    vi.spyOn(session, 'boot').mockRejectedValue(new Error('boom'));
    await user.click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(/signed in, but Orbit could not load/i);
    expect(loginCalls(client)).toHaveLength(1);
    expect(passwordField()).toHaveValue('');
  });

  it('renders on its own with the brand and the card, the card holding the form', async () => {
    renderWithSession(<SignIn />);
    const card = screen.getByRole('region', { name: 'Welcome back' });
    expect(card).toContainElement(usernameField());
    expect(card).toContainElement(passwordField());
    expect(card).toContainElement(screen.getByRole('group', { name: 'Authenticator code' }));
    expect(screen.getByText(/Private by design/)).toBeInTheDocument();
    await waitFor(() => expect(submit()).toBeDisabled());
  });
});
