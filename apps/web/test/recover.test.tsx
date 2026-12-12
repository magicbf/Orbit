import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { AppRoutes } from '../src/app/routes';
import { ERROR_TEXTS } from '../src/app/errors';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession, type RenderWithSessionOptions } from '../src/test-support/render';

type User = ReturnType<typeof userEvent.setup>;

const RECOVERY = 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R';
const SECRET = 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU';
const NEW_PASSWORD = 'a brand new password';
const WARNING = 'Every other device signed in to this account will be signed out.';

let urls: string[] = [];
function LocationProbe(): null {
  const loc = useLocation();
  const url = `${loc.pathname}${loc.search}${loc.hash}`;
  if (urls[urls.length - 1] !== url) urls.push(url);
  return null;
}

async function open(opts: RenderWithSessionOptions = {}) {
  urls = [];
  const client = opts.client ?? new FakeClient({ username: 'maya', state: 'signed_out' });
  const view = renderWithSession(
    <>
      <AppRoutes />
      <LocationProbe />
    </>,
    { route: '/recover', ...opts, client },
  );
  await act(() => view.session.boot());
  return view;
}

const codeBoxes = (): HTMLInputElement[] => within(screen.getByRole('group', { name: 'Authenticator code' })).getAllByRole('textbox');
const callsOf = (client: FakeClient, method: string) => client.calls.filter((c) => c.method === method);

function expectNowhere(secret: string): void {
  expect(document.body.innerHTML).not.toContain(secret);
  for (const s of [localStorage, sessionStorage]) {
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i) ?? '';
      expect(`${k}=${s.getItem(k) ?? ''}`).not.toContain(secret);
    }
  }
  expect(window.location.href).not.toContain(secret);
  for (const u of urls) expect(u).not.toContain(secret);
}

async function beginStep(user: User, code = RECOVERY): Promise<void> {
  await user.type(screen.getByLabelText('Username'), 'maya');
  await user.type(screen.getByLabelText('Recovery code'), code);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
}

async function toStep2(user: User): Promise<void> {
  await beginStep(user);
  await screen.findByRole('heading', {
    level: 1,
    name: 'Set up a new authenticator and password',
  });
}

async function fillStep2(user: User, f: { password?: string; repeat?: string; code?: string } = {}): Promise<void> {
  await user.type(screen.getByLabelText('New password'), f.password ?? NEW_PASSWORD);
  await user.type(screen.getByLabelText('Repeat new password'), f.repeat ?? f.password ?? NEW_PASSWORD);
  await user.click(codeBoxes()[0]!);
  await user.keyboard(f.code ?? '123456');
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

describe('recover', () => {
  it('the sign-in screen links to /recover', async () => {
    const user = userEvent.setup();
    await open({ route: '/' });
    await user.click(
      screen.getByRole('link', {
        name: 'Forgot your password or lost your authenticator?',
      }),
    );
    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'Recover your account',
      }),
    ).toBeInTheDocument();
    expect(urls[urls.length - 1]).toBe('/recover');
  });

  it('a refused recovery code shows the error and stays on step 1', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await beginStep(user, 'ORBT-AAAA-AAAA-AAAA-AAAA-AAAA');
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_recovery_code);
    expect(screen.getByRole('heading', { level: 1, name: 'Recover your account' })).toBeInTheDocument();
    expect(callsOf(client, 'account.recoverFinish')).toHaveLength(0);
  });

  it('another account in this browser offers to erase it', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'signed_out' });
    client.failNext('account.recoverBegin', 'identity_required');
    await open({ client });
    await beginStep(user);
    expect(await screen.findByRole('alert')).toHaveTextContent(/another account/);
    expect(screen.getByRole('button', { name: 'Erase this browser' })).toBeInTheDocument();
  });

  it('shows the sign-out warning before the button, and a successful reset ends on the chat list', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await toStep2(user);
    expect(screen.getByRole('img', { name: 'QR code for your authenticator app' })).toBeInTheDocument();
    expect(screen.getByText('KRSX G5CT MVRX EZLU KRSX G5CT MVRX EZLU')).toBeInTheDocument();
    const warning = screen.getByText(WARNING);
    const button = screen.getByRole('button', { name: 'Reset and sign in' });
    expect(warning.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expectNowhere(SECRET);
    expectNowhere(RECOVERY);

    await fillStep2(user);
    await user.click(button);
    await screen.findByRole('heading', {
      level: 1,
      name: 'Your account is back',
    });
    expect(screen.getByText('Your recovery code still works. Make a new one in Settings.')).toBeInTheDocument();
    expect(callsOf(client, 'account.recoverFinish')[0]?.args).toEqual([{ password: NEW_PASSWORD, code: '123456' }]);
    expectNowhere(SECRET);
    expectNowhere(RECOVERY);
    expectNowhere(NEW_PASSWORD);

    await user.click(screen.getByRole('button', { name: 'Open Orbit' }));
    await waitFor(() => expect(urls[urls.length - 1]).toBe('/'));
    expect(await screen.findByRole('heading', { level: 1, name: /chats/i })).toBeInTheDocument();
  });

  it('checks the new password locally, without a request', async () => {
    const user = userEvent.setup();
    const { client } = await open();
    await toStep2(user);
    await fillStep2(user, { password: 'short', repeat: 'shorter' });
    await user.click(screen.getByRole('button', { name: 'Reset and sign in' }));
    expect(screen.getByLabelText('New password')).toHaveAttribute('aria-invalid', 'true');
    expect(callsOf(client, 'account.recoverFinish')).toHaveLength(0);
  });

  it('a wrong authenticator code keeps step 2 and clears the code', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'signed_out' });
    await open({ client });
    await toStep2(user);
    client.failNext('account.recoverFinish', 'invalid_credentials');
    await fillStep2(user);
    await user.click(screen.getByRole('button', { name: 'Reset and sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(ERROR_TEXTS.invalid_credentials);
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Set up a new authenticator and password',
      }),
    ).toBeInTheDocument();
    expect(
      codeBoxes()
        .map((b) => b.value)
        .join(''),
    ).toBe('');
    // The recovery is kept: typing the code again finishes it.
    await user.click(codeBoxes()[0]!);
    await user.keyboard('654321');
    await user.click(screen.getByRole('button', { name: 'Reset and sign in' }));
    await screen.findByRole('heading', {
      level: 1,
      name: 'Your account is back',
    });
  });

  it('a failure that ends the recovery sends the user back to step 1 with an explanation', async () => {
    const user = userEvent.setup();
    const client = new FakeClient({ username: 'maya', state: 'signed_out' });
    await open({ client });
    await toStep2(user);
    client.failNext('account.recoverFinish', 'network');
    await fillStep2(user);
    await user.click(screen.getByRole('button', { name: 'Reset and sign in' }));
    await screen.findByRole('heading', {
      level: 1,
      name: 'Recover your account',
    });
    expect(screen.getByRole('status')).toHaveTextContent(/did not go through/);
    expect(screen.getByLabelText('Recovery code')).toHaveValue('');
    expectNowhere(SECRET);
    // The next finish would be invalid_state (client-core), so starting again at begin works.
    await beginStep(user);
    await screen.findByRole('heading', {
      level: 1,
      name: 'Set up a new authenticator and password',
    });
    expect(callsOf(client, 'account.recoverBegin')).toHaveLength(2);
  });

  it('Back on step 2 stays and explains', async () => {
    const user = userEvent.setup();
    await open();
    await toStep2(user);
    act(() => window.history.back());
    expect(await screen.findByText(/going back would lose/i)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', {
        level: 1,
        name: 'Set up a new authenticator and password',
      }),
    ).toBeInTheDocument();
  });

  it('a signed-in visit to /recover opens the chat list instead', async () => {
    await open({ client: new FakeClient({ username: 'maya' }) });
    await waitFor(() => expect(urls[urls.length - 1]).toBe('/'));
  });
});
