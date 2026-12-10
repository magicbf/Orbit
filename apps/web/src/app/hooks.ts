import { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import type { Message } from '@orbit/client-core';
import type { Session, SessionState } from './session';

/** The app's one session; `AppProviders` supplies it. */
export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === null) throw new Error('useSession needs a SessionContext provider');
  return session;
}

/** The session state; re-renders only when the session publishes a new snapshot. */
export function useSessionState(): SessionState {
  const session = useSession();
  return useSyncExternalStore(session.subscribe, session.getSnapshot);
}

export interface MessagesView {
  messages: readonly Message[];
  hasMore: boolean;
  loaded: boolean;
  loadEarlier(): Promise<void>;
}

/** One conversation's messages, live. */
export function useMessages(username: string): MessagesView {
  const session = useSession();
  const list = useMemo(() => session.messages(username), [session, username]);
  const snap = useSyncExternalStore(list.subscribe, list.getSnapshot);
  return useMemo(() => ({ ...snap, loadEarlier: list.loadEarlier }), [snap, list]);
}

const noSubscribe = (): (() => void) => () => {};

/**
 * The unread total for chrome that may render without a session (the navigation in previews and layout tests): 0
 * there; otherwise it follows the session like `useSessionState`.
 */
export function useUnreadTotal(): number {
  const session = useContext(SessionContext);
  return useSyncExternalStore(session?.subscribe ?? noSubscribe, () => session?.getSnapshot().unreadTotal ?? 0);
}
