import { MemoryStore } from '@orbit/client-core';
import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { AppProviders, type AppActions } from '../app/AppProviders';
import { createLastReadStore } from '../app/last-read';
import { createSession, type Session } from '../app/session';
import { FakeClient } from './fake-client';

export interface RenderWithSessionOptions {
  /** The initial URL (default `/`). */
  route?: string;
  /** The client of the session built here (default: a new `FakeClient`, an empty store). */
  client?: FakeClient;
  /** A session to use as is (built over a `FakeClient`); `client`, if given too, must be its client. */
  session?: Session;
  /** App actions (erase, use here, retry); unspecified ones do nothing. */
  actions?: Partial<AppActions>;
}

export interface RenderWithSessionResult extends RenderResult {
  session: Session;
  client: FakeClient;
}

/**
 * Renders `ui` as the app does below the boot: inside a `MemoryRouter` at `route` and `AppProviders` with a session.
 * Without `session`, one is built over `client` (not booted: call `session.boot()` inside `act` for a booted state, or
 * pass a session booted beforehand); its conversation-list refreshes run on a zero timer instead of animation frames.
 */
export function renderWithSession(ui: ReactElement, opts: RenderWithSessionOptions = {}): RenderWithSessionResult {
  let client: FakeClient;
  if (opts.session !== undefined) {
    const own = opts.session.client;
    if (!(own instanceof FakeClient)) throw new Error('renderWithSession: the session must run over a FakeClient');
    if (opts.client !== undefined && opts.client !== own) throw new Error('renderWithSession: client is not the session client');
    client = own;
  } else {
    client = opts.client ?? new FakeClient();
  }
  const session =
    opts.session ??
    createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  const actions: AppActions = {
    erase: () => Promise.resolve(),
    useHere: () => {},
    retry: () => {},
    ...opts.actions,
  };
  const result = render(
    <MemoryRouter initialEntries={[opts.route ?? '/']}>
      <AppProviders session={session} actions={actions}>
        {ui}
      </AppProviders>
    </MemoryRouter>,
  );
  return { ...result, session, client };
}
