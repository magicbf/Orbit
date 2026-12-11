import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { IdentityStatus, Message } from '@orbit/client-core';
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

export interface IdentityView {
  /** null until the first read. */
  status: IdentityStatus | null;
  /** Reads `identity.status` again; resolves with the fresh status (null when the read failed). */
  refresh(): Promise<IdentityStatus | null>;
}

/**
 * A contact's key status (`identity.status`): read on mount and again whenever `identityChanged` fires for the
 * username. Nothing is polled; callers call `refresh` after accept or reject.
 */
export function useIdentity(username: string): IdentityView {
  const session = useSession();
  const [status, setStatus] = useState<IdentityStatus | null>(null);
  const alive = useRef(true);
  const latest = useRef(0);
  const refresh = useCallback(async (): Promise<IdentityStatus | null> => {
    const n = ++latest.current;
    try {
      const next = await session.client.identity.status(username);
      // Only the newest read counts, and nothing after unmount.
      if (alive.current && n === latest.current) setStatus(next);
      return next;
    } catch {
      return null;
    }
  }, [session, username]);

  useEffect(() => {
    alive.current = true;
    setStatus(null);
    void refresh();
    const off = session.client.on('identityChanged', (e) => {
      if (e.username === username) void refresh();
    });
    return () => {
      alive.current = false;
      off();
    };
  }, [session, username, refresh]);

  return useMemo(() => ({ status, refresh }), [status, refresh]);
}
