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

const verificationListeners = new Set<(username: string) => void>();

/**
 * Tells every `useIdentity` of `username` to read again. client-core emits no event for `verify` and `unverify`, so
 * the screen that called them says so: the pill in the details and in the conversation header then agree.
 */
export function notifyVerificationChanged(username: string): void {
  for (const listener of verificationListeners) listener(username);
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
    // A request decided here or on another device (accept, delete, block) changes what the name is.
    const offRequest = session.client.on('requestChanged', (e) => {
      if (e.username === username) void refresh();
    });
    const onVerification = (name: string): void => {
      if (name === username) void refresh();
    };
    verificationListeners.add(onVerification);
    return () => {
      alive.current = false;
      off();
      offRequest();
      verificationListeners.delete(onVerification);
    };
  }, [session, username, refresh]);

  return useMemo(() => ({ status, refresh }), [status, refresh]);
}

export interface RequestEntry {
  username: string;
  /** Messages waiting from this name. */
  count: number;
  last: Message | null;
}

export interface RequestsView {
  /** Open message requests, newest first. */
  requests: readonly RequestEntry[];
  /** The first read has finished (or failed). */
  loaded: boolean;
}

const NO_REQUESTS: RequestsView = { requests: [], loaded: false };

/**
 * The open message requests (`requests.list`): read on mount and again on `requestReceived` and `requestChanged`.
 * Tolerates a missing session (navigation chrome in previews and layout tests): no requests there.
 */
export function useRequests(): RequestsView {
  const session = useContext(SessionContext);
  const [view, setView] = useState<RequestsView>(NO_REQUESTS);
  useEffect(() => {
    if (session === null) return;
    let alive = true;
    let latest = 0;
    const read = (): void => {
      const n = ++latest;
      session.client.requests.list().then(
        (requests) => {
          if (alive && n === latest) setView({ requests, loaded: true });
        },
        () => {
          // A failed read keeps what was shown; the next event reads again.
          if (alive && n === latest) setView((v) => (v.loaded ? v : { requests: [], loaded: true }));
        },
      );
    };
    read();
    const offs = [session.client.on('requestReceived', read), session.client.on('requestChanged', read)];
    return () => {
      alive = false;
      for (const off of offs) off();
    };
  }, [session]);
  return session === null ? NO_REQUESTS : view;
}

export interface BlockedView {
  /** Blocked usernames, as the client lists them. */
  names: readonly string[];
  /** Reads the list again (after an unblock). */
  refresh(): Promise<void>;
}

/** The blocked usernames (`contacts.blocked`): read on mount and again on `requestChanged` (a block of a request). */
export function useBlocked(): BlockedView {
  const session = useSession();
  const [names, setNames] = useState<readonly string[]>([]);
  const alive = useRef(true);
  const latest = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const n = ++latest.current;
    try {
      const next = await session.client.contacts.blocked();
      if (alive.current && n === latest.current) setNames(next);
    } catch {
      // The list shown stays; the next event or action reads again.
    }
  }, [session]);
  useEffect(() => {
    alive.current = true;
    void refresh();
    const off = session.client.on('requestChanged', () => void refresh());
    return () => {
      alive.current = false;
      off();
    };
  }, [session, refresh]);
  return useMemo(() => ({ names, refresh }), [names, refresh]);
}

/** How long "typing…" stays after the last typing signal. */
const TYPING_SHOWN_MS = 6_000;

/** Whether `username` is typing: on for 6 s after each signal, off at once when a message from them arrives. */
export function useTyping(username: string): boolean {
  const session = useSession();
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      clearTimeout(timer);
      timer = undefined;
      setTyping(false);
    };
    stop();
    const offs = [
      session.client.on('typing', (e) => {
        if (e.username !== username) return;
        clearTimeout(timer);
        setTyping(true);
        timer = setTimeout(stop, TYPING_SHOWN_MS);
      }),
      session.client.on('message', ({ message }) => {
        if (message.conversation === username && message.direction === 'in') stop();
      }),
    ];
    return () => {
      clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [session, username]);
  return typing;
}

/**
 * An object URL for the photo of message `ref` once it is `ready`, else null. The bytes are read from the client (never stored in
 * state longer than the URL needs them); the URL is revoked when the photo changes and on unmount.
 */
export function usePhotoUrl(ref: { conversation: string; id: string; direction: 'in' | 'out' }, state: 'downloading' | 'ready' | 'failed' | 'request' | undefined): string | null {
  const session = useSession();
  const { conversation, id, direction } = ref;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (state !== 'ready') {
      setUrl(null);
      return;
    }
    let made: string | null = null;
    let cancelled = false;
    void session.client
      .photo({ conversation, id, direction })
      .then((bytes) => {
        if (cancelled || bytes === null) return;
        made = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
        setUrl(made);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (made !== null) URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [session, conversation, id, direction, state]);
  return url;
}
