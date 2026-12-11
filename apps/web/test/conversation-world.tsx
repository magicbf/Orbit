import { MemoryStore } from '@orbit/client-core';
import { act } from '@testing-library/react';
import type { JSX } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router';
import { vi } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';
import { createSession, type Session, type Visibility } from '../src/app/session';
import { Conversation, type ConversationProps } from '../src/screens/Conversation';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';

// Shared set-up of the conversation, composer and message-edge tests.

/** "Now" of every test: 10 Dec 2026, 18:40 local. */
export const NOW = new Date(2026, 11, 10, 18, 40, 0).getTime();
export const MINUTE = 60_000;

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

export interface World {
  client: FakeClient;
  session: Session;
  /** Sets the clock the FakeClient stamps its next messages with. */
  at(t: number): void;
  /** Whether the page counts as visible (default true). */
  visible: { value: boolean };
}

/** A signed-in `alice` whose FakeClient clock the test steers; `seed` runs before the session boots. */
export async function boot(
  seed: (w: Pick<World, 'client' | 'at'>) => void = () => {},
  o: { autoConnect?: boolean; autoDeliver?: boolean } = {},
): Promise<World> {
  const clock = { t: NOW - 60 * MINUTE };
  const client = new FakeClient({ username: 'alice', state: 'signed_in', now: () => clock.t, ...o });
  const at = (t: number): void => {
    clock.t = t;
  };
  seed({ client, at });
  const visible = { value: true };
  const visibility: Visibility = { isVisible: () => visible.value, onVisible: () => () => {} };
  const session = createSession({
    client,
    lastRead: createLastReadStore(new MemoryStore()),
    schedule: (fn) => setTimeout(fn, 0),
    now: () => NOW,
    visibility,
  });
  await act(() => session.boot());
  await act(settle);
  // Later messages (sends, receives) are stamped "now".
  at(NOW);
  return { client, session, at, visible };
}

function Where(): JSX.Element {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** Links to move between conversations (as the chat list does) and away from them. */
function Nav(): JSX.Element {
  return (
    <nav aria-label="Test navigation">
      <Link to="/chats/bob">Go to bob</Link>
      <Link to="/chats/carol">Go to carol</Link>
      <Link to="/devices">Go elsewhere</Link>
    </nav>
  );
}

/** The conversation at `/chats/:username` as the frame mounts it, with test navigation; resolves once the history is read. */
export async function showConversation(w: World, route = '/chats/bob', props: ConversationProps = {}) {
  const view = renderWithSession(
    <>
      <Nav />
      <Where />
      <Routes>
        <Route path="/chats/:username" element={<Conversation {...props} />} />
        <Route path="*" element={<p>Somewhere else</p>} />
      </Routes>
    </>,
    { session: w.session, route },
  );
  // The history is read asynchronously (the list loads after the first render).
  await act(settle);
  return view;
}

/** The time of day a bubble shows, in the test's locale. */
export const clock = (t: number): string => new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(t);

/**
 * jsdom lays nothing out: gives the message scroller a height (`clientHeight`), a content height of `rowHeight` per
 * bubble and a settable `scrollTop` (clamped to the content as a browser does).
 */
export function layOut(scroller: HTMLElement, o: { clientHeight?: number; rowHeight?: number } = {}): { readonly max: number } {
  const clientHeight = o.clientHeight ?? 300;
  const rowHeight = o.rowHeight ?? 50;
  let top = 0;
  const height = (): number => scroller.querySelectorAll('article').length * rowHeight + 100;
  const max = (): number => Math.max(0, height() - clientHeight);
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => clientHeight });
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: height });
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.min(Math.max(0, v), max());
    },
  });
  return {
    get max() {
      return max();
    },
  };
}

/** `matchMedia` where only `(pointer: coarse)` matches (a phone or touch tablet), or nothing matches. */
export function pointer(kind: 'coarse' | 'fine'): void {
  vi.stubGlobal('matchMedia', (query: string): MediaQueryList => {
    const matches = kind === 'coarse' && query.includes('pointer: coarse');
    return {
      media: query,
      matches,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  });
}
