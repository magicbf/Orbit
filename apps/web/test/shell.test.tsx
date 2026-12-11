import { MemoryStore } from '@orbit/client-core';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { App, AppShell } from '../src/app/App';
import type { Boot, BootState } from '../src/app/boot';
import { createLastReadStore } from '../src/app/last-read';
import { AppRoutes } from '../src/app/routes';
import { createSession, type Session } from '../src/app/session';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function booted(client: FakeClient): Promise<Session> {
  const session = createSession({
    client,
    lastRead: createLastReadStore(new MemoryStore()),
    schedule: (fn) => setTimeout(fn, 0),
  });
  await session.boot();
  return session;
}

const heading = (name: string | RegExp) => screen.getByRole('heading', { level: 1, name });

afterEach(() => {
  document.title = '';
});

describe('routes', () => {
  it.each([
    ['/', 'Chats'],
    ['/devices', 'Devices'],
    ['/settings', 'Settings'],
  ])('signed in, %s renders %s', async (route, name) => {
    const session = await booted(new FakeClient({ username: 'alice' }));
    renderWithSession(<AppRoutes />, { route, session });
    expect(heading(name)).toBeInTheDocument();
  });

  it('signed in, /chats/bob renders the conversation beside the chat list', async () => {
    const session = await booted(new FakeClient({ username: 'alice' }));
    renderWithSession(<AppRoutes />, { route: '/chats/bob', session });
    expect(heading('Chats')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'bob' })).toBeInTheDocument();
  });

  it.each([
    ['/', 'Welcome back'],
    ['/create', 'Create your account'],
  ])('signed out, %s renders %s', async (route, name) => {
    const session = await booted(new FakeClient());
    renderWithSession(<AppRoutes />, { route, session });
    expect(heading(name)).toBeInTheDocument();
  });

  it('signed out, a signed-in page goes to sign-in', async () => {
    const session = await booted(new FakeClient({ username: 'alice', state: 'signed_out' }));
    renderWithSession(<AppRoutes />, { route: '/devices', session });
    expect(heading('Welcome back')).toBeInTheDocument();
  });

  it('a pending sign-up resumes on the create-account page', async () => {
    const session = await booted(new FakeClient({ username: 'alice', state: 'pending_signup' }));
    renderWithSession(<AppRoutes />, { route: '/', session });
    expect(heading('Set up two-step login')).toBeInTheDocument();
  });

  it('signed in, the create-account page goes to the chats', async () => {
    const session = await booted(new FakeClient({ username: 'alice' }));
    renderWithSession(<AppRoutes />, { route: '/create', session });
    expect(heading('Chats')).toBeInTheDocument();
  });

  it('an unknown path renders NotFound', async () => {
    const session = await booted(new FakeClient({ username: 'alice' }));
    renderWithSession(<AppRoutes />, { route: '/no/such/page', session });
    expect(heading('Page not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Orbit' })).toHaveAttribute('href', '/');
  });

  it('renderWithSession builds a session over a FakeClient when none is given', () => {
    const { session, client } = renderWithSession(<AppRoutes />);
    expect(session.client).toBe(client);
    expect(client).toBeInstanceOf(FakeClient);
  });
});

describe('shell', () => {
  it('shows the splash while booting and the phase screens', async () => {
    const client = new FakeClient({ username: 'alice' });
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()) });
    renderWithSession(<AppShell />, { session });
    expect(screen.getByRole('status')).toHaveTextContent('Opening Orbit');
    act(() => session.setPhase('other_tab'));
    expect(heading('Orbit is open in another tab')).toBeInTheDocument();
    act(() => session.setPhase('storage_unreadable', { unreadableReason: 'decrypt_failed' }));
    expect(heading("Orbit can't read its data in this browser")).toBeInTheDocument();
  });

  it('the document title follows unreadTotal', async () => {
    const client = new FakeClient({ username: 'alice' });
    client.seed('bob', [
      { direction: 'in', body: 'one' },
      { direction: 'in', body: 'two' },
    ]);
    const session = await booted(client);
    renderWithSession(<AppShell />, { session });
    expect(document.title).toBe('(2) Orbit');
    await act(async () => {
      client.receive('carol', 'hello');
      await settle();
    });
    expect(document.title).toBe('(3) Orbit');
    await act(async () => {
      await session.markRead('bob');
      await session.markRead('carol');
    });
    expect(document.title).toBe('Orbit');
  });

  it('a visibilitychange sets and clears html[data-hidden]', () => {
    const client = new FakeClient({ username: 'alice' });
    const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()) });
    const state: BootState = { status: 'ready', session };
    const boot: Boot = {
      getSnapshot: () => state,
      subscribe: () => () => {},
      start: () => {},
      retry: () => {},
      useHere: () => {},
      erase: () => Promise.resolve(),
    };
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      render(
        <MemoryRouter>
          <App boot={boot} />
        </MemoryRouter>,
      );
      const html = document.documentElement;
      expect(html).not.toHaveAttribute('data-hidden');
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(html).toHaveAttribute('data-hidden');
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      expect(html).not.toHaveAttribute('data-hidden');
    } finally {
      // The own property goes; Document.prototype's getter shows through again.
      delete (document as { hidden?: boolean }).hidden;
    }
  });
});

describe('<StateScreen />', () => {
  it('labels its card by its own title, with ids that two screens do not share', async () => {
    const { StateScreen } = await import('../src/screens/StateScreen');
    render(
      <>
        <StateScreen title="First">
          <p>one</p>
        </StateScreen>
        <StateScreen title="Second">
          <p>two</p>
        </StateScreen>
      </>,
    );
    expect(screen.getByRole('region', { name: 'First' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Second' })).toBeInTheDocument();
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
