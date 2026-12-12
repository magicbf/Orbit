import { MemoryStore } from '@orbit/client-core';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders } from '../src/app/AppProviders';
import { ERROR_TEXTS } from '../src/app/errors';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { AppRoutes } from '../src/app/routes';
import { CreateAccount } from '../src/screens/CreateAccount';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession, type RenderWithSessionOptions } from '../src/test-support/render';

type User = ReturnType<typeof userEvent.setup>;

// What the FakeClient's signUpBegin returns.
const RECOVERY = 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R';
const RECOVERY_GROUPS = RECOVERY.split('-');
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const SECRET_GROUPED = 'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP';
const PASSWORD = 'correct horse battery';
const QR_NAME = 'QR code for your authenticator app';

/** Every URL the router showed, in order (the probe renders beside the routes). */
let urls: string[] = [];
function LocationProbe(): null {
  const loc = useLocation();
  const url = `${loc.pathname}${loc.search}${loc.hash}`;
  if (urls[urls.length - 1] !== url) urls.push(url);
  return null;
}

async function open(opts: RenderWithSessionOptions & { boot?: boolean } = {}) {
  urls = [];
  const { boot = true, ...rest } = opts;
  const view = renderWithSession(
    <>
      <AppRoutes />
      <LocationProbe />
    </>,
    { route: '/create', ...rest },
  );
  if (boot) await act(() => view.session.boot());
  return view;
}

const usernameField = (): HTMLInputElement => screen.getByLabelText('Username');
const passwordField = (): HTMLInputElement => screen.getByLabelText('Password');
const repeatField = (): HTMLInputElement => screen.getByLabelText('Repeat password');
const codeBoxes = (): HTMLInputElement[] => within(screen.getByRole('group', { name: 'Authenticator code' })).getAllByRole('textbox');
const codeValue = (): string => codeBoxes().map((b) => b.value).join('');
const callsOf = (client: FakeClient, method: string) => client.calls.filter((c) => c.method === method);

function storageDump(): string {
  let out = '';
  for (const s of [localStorage, sessionStorage]) {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i) ?? '';
      out += `${k}=${s.getItem(k) ?? ''}\n`;
    }
  }
  return out;
}

/** No trace of a secret anywhere the page could keep it. */
function expectNowhere(secret: string): void {
  expect(document.body.innerHTML).not.toContain(secret);
  expect(storageDump()).not.toContain(secret);
  expect(window.location.href).not.toContain(secret);
  expect(document.title).not.toContain(secret);
  for (const u of urls) expect(u).not.toContain(secret);
}

async function fillAccount(user: User, f: { username?: string; password?: string; repeat?: string } = {}): Promise<void> {
  await user.type(usernameField(), f.username ?? 'maya');
  await user.type(passwordField(), f.password ?? PASSWORD);
  await user.type(repeatField(), f.repeat ?? f.password ?? PASSWORD);
}

async function toAuthenticator(user: User): Promise<void> {
  await fillAccount(user);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
}

async function enterCode(user: User, code: string): Promise<void> {
  await user.click(codeBoxes()[0]!);
  await user.keyboard(code);
}

async function toRecovery(user: User): Promise<void> {
  await toAuthenticator(user);
  await enterCode(user, '123456');
  await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
  await screen.findByRole('heading', { level: 1, name: 'Save your recovery code' });
}

const currentStep = (): string | null => {
  const list = screen.getByRole('list', { name: 'Sign-up steps' });
  const current = within(list)
    .getAllByRole('listitem')
    .find((li) => li.getAttribute('aria-current') === 'step');
  return current?.textContent ?? null;
};

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  const urlApi = URL as unknown as Record<string, unknown>;
  delete urlApi['createObjectURL'];
  delete urlApi['revokeObjectURL'];
  localStorage.clear();
  sessionStorage.clear();
});

describe('create account', () => {
  it('step 1 validates username, password length and repeat match without any request', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeInTheDocument();
    expect(currentStep()).toContain('Account');
    const before = client.calls.length;
    const continueButton = (): HTMLElement => screen.getByRole('button', { name: 'Continue' });

    await fillAccount(user, { username: 'no', password: 'short', repeat: 'shorter' });
    await user.click(continueButton());
    expect(usernameField()).toHaveAccessibleDescription(/3 to 32 letters, digits or underscores/);
    expect(usernameField()).toHaveAttribute('aria-invalid', 'true');
    expect(passwordField()).toHaveAttribute('aria-invalid', 'true');
    expect(passwordField()).toHaveAccessibleDescription(/at least 10 characters/);
    expect(repeatField()).toHaveAttribute('aria-invalid', 'true');
    expect(repeatField()).toHaveAccessibleDescription(/do not match/);
    expect(usernameField()).toHaveFocus();

    await user.clear(usernameField());
    await user.type(usernameField(), 'maya-chen');
    await user.click(continueButton());
    expect(usernameField()).toHaveAttribute('aria-invalid', 'true');

    await user.clear(usernameField());
    await user.type(usernameField(), 'maya_chen');
    await user.click(continueButton());
    expect(usernameField()).not.toHaveAttribute('aria-invalid');
    expect(passwordField()).toHaveAttribute('aria-invalid', 'true');
    expect(passwordField()).toHaveFocus();

    // Exactly 9 characters is too short; 10 is enough, but the repeat must match.
    await user.clear(passwordField());
    await user.type(passwordField(), '123456789');
    await user.clear(repeatField());
    await user.type(repeatField(), '123456789');
    await user.click(continueButton());
    expect(passwordField()).toHaveAttribute('aria-invalid', 'true');
    await user.type(passwordField(), '0');
    await user.click(continueButton());
    expect(passwordField()).not.toHaveAttribute('aria-invalid');
    expect(repeatField()).toHaveAttribute('aria-invalid', 'true');
    expect(repeatField()).toHaveFocus();

    expect(client.calls.slice(before)).toEqual([]);
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeInTheDocument();
  });

  it('step 1 has no beta notice and says the recovery code brings back the account and contacts', async () => {
    await open();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByText(/beta/i)).toBeNull();
    expect(screen.queryByText(/no account recovery/i)).toBeNull();
    expect(screen.getByText("If this browser's data is lost, your recovery code brings back your account and contacts.")).toBeInTheDocument();
  });

  it('step 3 says the code restores the account and contacts', async () => {
    const user = userEvent.setup();
    await open();
    await toRecovery(user);
    expect(screen.getByText(/restores your account and your contacts/i)).toBeInTheDocument();
    expect(screen.queryByText(/once account recovery arrives/i)).toBeNull();
  });

  it('submitting step 1 calls signUpBegin and moves to the authenticator step with the QR and the manual key', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await fillAccount(user, { username: '  MaYa  ' });
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
    expect(callsOf(client, 'account.signUpBegin')).toEqual([
      { method: 'account.signUpBegin', args: [{ username: 'maya', password: PASSWORD }] },
    ]);
    expect(currentStep()).toContain('Authenticator');
    const qr = screen.getByRole('img', { name: QR_NAME });
    expect(qr.tagName.toLowerCase()).toBe('svg');
    expect(screen.getByText(SECRET_GROUPED)).toBeInTheDocument();
    expect(codeBoxes()).toHaveLength(6);
    // The password fields are gone with step 1; nothing on the page holds the password.
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(PASSWORD);
    // The URL never carries the secret (it is not in the query, the hash or the path).
    expect(urls).toEqual(['/create']);
  });

  it('wrong code (invalid_totp) stays on step 2 and clears the code', async () => {
    // A wrong code is `invalid_credentials` from the server (there is no `invalid_totp` code in the protocol).
    const user = userEvent.setup();
    const { client } = await open();
    await toAuthenticator(user);
    client.failNext('account.signUpConfirm', 'invalid_credentials');
    await enterCode(user, '000000');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_credentials);
    expect(screen.getByRole('heading', { level: 1, name: 'Set up two-step login' })).toBeInTheDocument();
    expect(codeValue()).toBe('');
    expect(codeBoxes()[0]).toHaveFocus();
    expect(screen.getByRole('img', { name: QR_NAME })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Verify and continue' })).toBeDisabled();

    // The next try goes through with the same password.
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Save your recovery code' });
    expect(callsOf(client, 'account.signUpConfirm').map((c) => c.args)).toEqual([
      [{ password: PASSWORD, code: '000000' }],
      [{ password: PASSWORD, code: '123456' }],
    ]);
  });

  it('username_taken shows its text on step 1', async () => {
    // The protocol's code for a taken name is `username_unavailable`.
    const user = userEvent.setup();
    const { client } = await open();
    client.failNext('account.signUpBegin', 'username_unavailable');
    await fillAccount(user);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.username_unavailable);
    expect(screen.getByRole('heading', { level: 1, name: 'Create your account' })).toBeInTheDocument();
    expect(usernameField()).toHaveFocus();
    expect(screen.queryByRole('img', { name: QR_NAME })).not.toBeInTheDocument();
    // Another name works, with what was typed.
    await user.clear(usernameField());
    await user.type(usernameField(), 'maya2');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
    expect(callsOf(client, 'account.signUpBegin').at(-1)?.args).toEqual([{ username: 'maya2', password: PASSWORD }]);
  });

  it('signUpConfirm success moves to the recovery step showing the code from signUpBegin', async () => {
    const user = userEvent.setup();
    const { client, session } = await open();
    await toRecovery(user);
    expect(currentStep()).toContain('Recovery code');
    const box = screen.getByRole('group', { name: 'Recovery code' });
    expect(within(box).getAllByText(/^[A-Z0-9]{4}$/).map((e) => e.textContent)).toEqual(RECOVERY_GROUPS);
    expect(screen.getByText(/shown only once/i)).toBeInTheDocument();
    // The secret and the QR went with step 2.
    expect(screen.queryByRole('img', { name: QR_NAME })).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(SECRET);
    // Not signed in yet: the session enters `signed_in` only on Finish.
    expect(session.getSnapshot().phase).not.toBe('signed_in');
    expect(callsOf(client, 'start')).toEqual([]);
  });

  it('Finish is disabled until the checkbox is ticked', async () => {
    const user = userEvent.setup();
    await open();
    await toRecovery(user);
    const finish = screen.getByRole('button', { name: 'Finish and open Orbit' });
    const box = screen.getByRole('checkbox', { name: /I've stored my recovery code/ });
    expect(box).not.toBeChecked();
    expect(finish).toBeDisabled();
    await user.click(box);
    expect(finish).toBeEnabled();
    await user.click(box);
    expect(finish).toBeDisabled();
  });

  it('Copy writes the code to the clipboard and Download makes a file with it', async () => {
    const user = userEvent.setup();
    await open();
    await toRecovery(user);

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await navigator.clipboard.readText()).toBe(RECOVERY);
    expect(await screen.findByRole('status')).toHaveTextContent(/copied/i);

    const blobs: Blob[] = [];
    const created: string[] = [];
    const revoked: string[] = [];
    const urlApi = URL as unknown as { createObjectURL?: (b: Blob) => string; revokeObjectURL?: (u: string) => void };
    urlApi.createObjectURL = (b: Blob) => {
      blobs.push(b);
      const u = `blob:http://localhost/${blobs.length}`;
      created.push(u);
      return u;
    };
    urlApi.revokeObjectURL = (u: string) => {
      revoked.push(u);
    };
    const clicks: { download: string; href: string; attached: boolean }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ download: this.download, href: this.href, attached: this.isConnected });
    });
    // The URL is revoked 1 s after the click (fake timers; a synchronous click under them).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Download' }));
      expect(clicks).toEqual([{ download: 'orbit-recovery-code.txt', href: created[0], attached: true }]);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(999);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revoked).toEqual(created);
    } finally {
      vi.useRealTimers();
    }
    expect(blobs).toHaveLength(1);
    expect(blobs[0]!.type).toMatch(/^text\/plain/);
    expect(await blobs[0]!.text()).toContain(RECOVERY);
    // The link is gone from the page.
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('a clipboard failure shows a visible message', async () => {
    const user = userEvent.setup();
    await open();
    await toRecovery(user);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not copy/i);
    // The failure text never carries the code.
    expect(screen.getByRole('alert').textContent).not.toContain(RECOVERY_GROUPS[1]);
  });

  it('after Finish the recovery code is gone from the DOM and from every storage (localStorage, sessionStorage, the FakeClient\'s call log retains no copy in UI state)', async () => {
    const user = userEvent.setup();
    const { client, session } = await open();
    await toRecovery(user);
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(session.getSnapshot().phase).toBe('signed_in');
    expect(urls.at(-1)).toBe('/');
    for (const g of RECOVERY_GROUPS.slice(1)) expect(document.body.innerHTML).not.toContain(g);
    expectNowhere(RECOVERY);
    expectNowhere(SECRET);
    expectNowhere(PASSWORD);
    expect(JSON.stringify(session.getSnapshot())).not.toContain(RECOVERY);
    expect(JSON.stringify(client.calls)).not.toContain(RECOVERY);
    expect(JSON.stringify(client.calls)).not.toContain(SECRET);
  });

  it('the password never appears in storage, the URL or the page', async () => {
    const user = userEvent.setup();
    await open();
    await fillAccount(user);
    expectNowhere(PASSWORD);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
    expectNowhere(PASSWORD);
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Save your recovery code' });
    expectNowhere(PASSWORD);
  });

  it('leaving the step unmounts and drops the code and secret', async () => {
    const user = userEvent.setup();
    const client = new FakeClient();
    const first = await open({ client });
    await toAuthenticator(user);
    expect(screen.getByText(SECRET_GROUPED)).toBeInTheDocument();
    // Leaving the screen (the component unmounts) and coming back: the sign-up resumes without the secret.
    first.unmount();
    expectNowhere(SECRET);
    const second = await open({ client });
    expect(await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: QR_NAME })).not.toBeInTheDocument();
    expectNowhere(SECRET);
    expectNowhere(RECOVERY);

    // On the recovery step: unmounting drops the code, a new render cannot show it again.
    await user.type(passwordField(), PASSWORD);
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: /account is ready/i });
    second.unmount();

    const third = renderWithSession(<CreateAccount />, { client });
    expectNowhere(RECOVERY);
    third.unmount();

    // Within one render: the step that showed the code is replaced, and the code is no longer anywhere.
    const fresh = new FakeClient();
    await open({ client: fresh });
    await toRecovery(user);
    expect(screen.getByText(RECOVERY_GROUPS[1]!)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expectNowhere(RECOVERY);
  });

  it('a reload during step 2 (status pending_signup) asks for the password again and continues with signUpConfirm; the QR is not shown again', async () => {
    const user = userEvent.setup();
    // The FakeClient's pending sign-up was begun with the password "password".
    const client = new FakeClient({ username: 'maya', state: 'pending_signup' });
    const { session } = await open({ client, route: '/' });
    // `/` sends a pending sign-up to the create screen.
    await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
    expect(urls.at(-1)).toBe('/create');
    expect(currentStep()).toContain('Authenticator');
    expect(screen.queryByRole('img', { name: QR_NAME })).not.toBeInTheDocument();
    expect(screen.getByText(/cannot be shown again/i)).toBeInTheDocument();
    expect(callsOf(client, 'account.signUpBegin')).toEqual([]);

    const verify = (): HTMLElement => screen.getByRole('button', { name: 'Verify and continue' });
    await enterCode(user, '123456');
    expect(verify()).toBeDisabled();

    // A wrong password clears both.
    client.failNext('account.signUpConfirm', 'invalid_credentials');
    await user.type(passwordField(), 'wrong');
    await user.click(verify());
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_credentials);
    expect(passwordField()).toHaveValue('');
    expect(codeValue()).toBe('');

    await user.type(passwordField(), 'password');
    await enterCode(user, '654321');
    await user.click(verify());
    await screen.findByRole('heading', { level: 1, name: /account is ready/i });
    expect(callsOf(client, 'account.signUpConfirm').at(-1)?.args).toEqual([{ password: 'password', code: '654321' }]);
    expect(screen.getByText(/recovery code .* cannot be shown/i)).toBeInTheDocument();
    expect(session.getSnapshot().phase).toBe('pending_signup');

    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(session.getSnapshot().phase).toBe('signed_in');
    expectNowhere('password');
  });

  it('a store holding an account shows the block with erase', async () => {
    const user = userEvent.setup();
    const erase = vi.fn(() => Promise.resolve());
    const client = new FakeClient({ username: 'maya', state: 'signed_out' });
    await open({ client, actions: { erase } });
    expect(screen.getByRole('heading', { level: 1, name: 'This browser already has an account' })).toBeInTheDocument();
    expect(screen.getByText('maya')).toBeInTheDocument();
    expect(screen.getByText(/one account per browser/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('Repeat password')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/');

    await user.click(screen.getByRole('button', { name: 'Erase this browser' }));
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'erase');
    await user.click(within(dialog).getByRole('button', { name: 'Erase this browser' }));
    expect(erase).toHaveBeenCalledTimes(1);
    expect(callsOf(client, 'account.signUpBegin')).toEqual([]);
  });

  it('a signed-in account is sent from /create to /', async () => {
    await open({ client: new FakeClient({ username: 'maya' }) });
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(urls.at(-1)).toBe('/');
  });

  it('no secret appears in the URL at any step', async () => {
    const user = userEvent.setup();
    await open();
    await toRecovery(user);
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(urls).toEqual(['/create', '/']);
    for (const s of [RECOVERY, ...RECOVERY_GROUPS, SECRET, PASSWORD, encodeURIComponent(PASSWORD), '123456']) {
      for (const u of urls) expect(u).not.toContain(s);
    }
    expect(window.location.href).not.toMatch(/secret|recovery|password/i);
  });

  it('a failed boot after Finish keeps the screen and says to reload', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await toRecovery(user);
    client.failNext('account.status', 'internal');
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/reload/i);
  });

  // ---- fix round 1: history, a stale phase, a sign-up already finished --------------------------

  it('Back from step 2 keeps the QR and the secret', async () => {
    const user = userEvent.setup();
    await openInBrowser(new FakeClient());
    await user.click(screen.getByRole('link', { name: 'Create account' }));
    await toAuthenticator(user);
    await back();
    expect(await screen.findByText(/going back would lose/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/create');
    expect(screen.getByRole('heading', { level: 1, name: 'Set up two-step login' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: QR_NAME })).toBeInTheDocument();
    expect(screen.getByText(SECRET_GROUPED)).toBeInTheDocument();
    // A second Back is held as well.
    await back();
    expect(screen.getByRole('img', { name: QR_NAME })).toBeInTheDocument();
    // The step goes on as usual.
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Save your recovery code' });
  });

  it('Back from step 3 keeps the recovery code', async () => {
    const user = userEvent.setup();
    const { session } = await openInBrowser(new FakeClient());
    await user.click(screen.getByRole('link', { name: 'Create account' }));
    await toRecovery(user);
    await back();
    expect(await screen.findByText(/going back would lose/i)).toBeInTheDocument();
    expect(window.location.pathname).toBe('/create');
    expect(screen.getByText(RECOVERY_GROUPS[1]!)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(window.location.pathname).toBe('/');
    expect(session.getSnapshot().phase).toBe('signed_in');
    expectNowhere(RECOVERY);
  });

  it('while a secret or code is on screen, leaving the page asks first (beforeunload)', async () => {
    const user = userEvent.setup();
    await open();
    const unload = (): boolean => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(unload()).toBe(false);
    await toAuthenticator(user);
    expect(unload()).toBe(true);
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Save your recovery code' });
    expect(unload()).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(unload()).toBe(false);
  });

  it('resume with an already-signed-in store shows that the account is ready instead of the erase-only screen', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'pending_signup' });
    const { session } = await open({ client });
    // The confirm went through after the session last read the status (as when step 3 was left by Back).
    await act(() => client.account.signUpConfirm({ password: 'password', code: '123456' }));
    const view = renderWithSession(<AppRoutes />, { route: '/create', session });
    await within(view.container).findByRole('heading', { level: 1, name: 'Your account is ready' });
    expect(within(view.container).getByText(/recovery code .* cannot be shown/i)).toBeInTheDocument();
    expect(within(view.container).queryByRole('button', { name: /erase this browser/i })).not.toBeInTheDocument();
    await user.click(within(view.container).getByRole('button', { name: 'Finish and open Orbit' }));
    await within(view.container).findByRole('heading', { level: 1, name: 'Chats' });
    expect(session.getSnapshot().phase).toBe('signed_in');
  });

  it('a resumed confirm refused with invalid_state checks the status and continues when the account is ready', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'pending_signup' });
    await open({ client });
    await screen.findByRole('heading', { level: 1, name: 'Set up two-step login' });
    // Another path finished the sign-up meanwhile: the pending record is gone, the confirm is refused.
    await act(() => client.account.signUpConfirm({ password: 'password', code: '123456' }));
    await user.type(passwordField(), 'password');
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Verify and continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Your account is ready' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('resume: "Already finished signing up? Sign in" signs in and opens the chat list', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'pending_signup' });
    const { session } = await open({ client });
    await user.click(await screen.findByRole('button', { name: 'Already finished signing up? Sign in' }));
    expect(screen.queryByRole('button', { name: 'Verify and continue' })).not.toBeInTheDocument();
    await user.type(usernameField(), 'maya');
    await user.type(passwordField(), 'password');
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    expect(callsOf(client, 'account.login').map((c) => c.args)).toEqual([[{ username: 'maya', password: 'password', code: '123456' }]]);
    expect(callsOf(client, 'account.signUpConfirm')).toEqual([]);
    expect(session.getSnapshot().phase).toBe('signed_in');
  });

  it('resume: a failed sign-in shows its text and clears the password and code', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'pending_signup' });
    await open({ client });
    await user.click(await screen.findByRole('button', { name: 'Already finished signing up? Sign in' }));
    client.failNext('account.login', 'invalid_credentials');
    await user.type(usernameField(), 'maya');
    await user.type(passwordField(), 'password');
    await enterCode(user, '123456');
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_credentials);
    expect(passwordField()).toHaveValue('');
    expect(codeValue()).toBe('');
    expect(usernameField()).toHaveValue('maya');
    // Back to finishing the sign-up.
    await user.click(screen.getByRole('button', { name: 'Back to finishing sign-up' }));
    expect(screen.getByRole('button', { name: 'Verify and continue' })).toBeInTheDocument();
  });

  it('resume: the erase link also covers a sign-up that expired', async () => {
    const user = userEvent.setup();
    const erase = vi.fn(() => Promise.resolve());
    await open({ client: new FakeClient({ username: 'maya', state: 'pending_signup' }), actions: { erase } });
    const link = await screen.findByRole('button', {
      name: 'No authenticator set up, or began more than an hour ago? Erase this browser and start over',
    });
    await user.click(link);
    const dialog = screen.getByRole('dialog', { name: 'Erase this browser?' });
    await user.type(within(dialog).getByLabelText('Type erase to confirm'), 'erase');
    await user.click(within(dialog).getByRole('button', { name: 'Erase this browser' }));
    expect(erase).toHaveBeenCalledTimes(1);
  });

  it('Finish waits for the status read started after signUpBegin (it can never land after Finish)', async () => {
    const user = userEvent.setup();
    const client = new FakeClient();
    const original = client.account.status.bind(client.account);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let gated = false;
    const { session } = await open({ client });
    // The next status read (the one after signUpBegin) answers late, with what it read at the time.
    (client.account as { status: typeof original }).status = async () => {
      const r = await original();
      if (!gated) {
        gated = true;
        await gate;
      }
      return r;
    };
    await toRecovery(user);
    await user.click(screen.getByRole('checkbox', { name: /I've stored my recovery code/ }));
    await user.click(screen.getByRole('button', { name: 'Finish and open Orbit' }));
    await act(async () => {
      release();
      await gate;
    });
    await screen.findByRole('heading', { level: 1, name: 'Chats' });
    // Settle any late answer; the phase stays signed in.
    await act(() => new Promise<void>((r) => setTimeout(r, 20)));
    expect(session.getSnapshot().phase).toBe('signed_in');
    expect(screen.getByRole('heading', { level: 1, name: 'Chats' })).toBeInTheDocument();
  });
});

/** The app as main.tsx mounts it: a BrowserRouter over the window's history, starting at `/`. */
async function openInBrowser(client: FakeClient) {
  window.history.replaceState(null, '', '/');
  const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  await session.boot();
  const view = render(
    <BrowserRouter>
      <AppProviders session={session} actions={{ erase: () => Promise.resolve(), useHere: () => {}, retry: () => {} }}>
        <AppRoutes />
      </AppProviders>
    </BrowserRouter>,
  );
  return { ...view, session, client };
}

/** The browser's Back button: `history.back()` and its `popstate`. */
async function back(): Promise<void> {
  await act(async () => {
    const popped = new Promise<void>((r) => window.addEventListener('popstate', () => r(), { once: true }));
    window.history.back();
    await popped;
    await new Promise<void>((r) => setTimeout(r, 0));
  });
}
