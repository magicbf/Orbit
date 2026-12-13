import type { ClientEvents, Conversation, Message, OrbitClient, OrbitErrorCode } from '@orbit/client-core';
import { normalizeUsername } from '@orbit/protocol';
import { StorageUnreadableError } from '../storage/errors';
import type { LastReadStore } from './last-read';

export type { LastReadStore } from './last-read';

export type Phase = 'booting' | 'signed_out' | 'pending_signup' | 'awaiting_identity' | 'signed_in' | 'other_tab' | 'storage_unreadable';

export interface ConversationView {
  username: string;
  last: Message | null;
  unread: number;
  identity: 'trusted' | 'changed';
  failed: number;
}

export interface SessionState {
  phase: Phase;
  username?: string;
  connection: 'connecting' | 'online' | 'offline';
  conversations: ConversationView[];
  unreadTotal: number;
  signedOutReason?: 'revoked' | 'replaced' | 'signed_out' | 'link_expired';
  unreadableReason?: 'missing_key' | 'decrypt_failed' | 'unavailable';
  /** Why the last `client.start()` was refused; absent once a start succeeds or the connection reports a state. */
  startError?: OrbitErrorCode;
}

export interface MessageListState {
  /** Ascending (oldest first), each id once. */
  messages: readonly Message[];
  /** Older messages may exist before the first one. */
  hasMore: boolean;
  /** The first page has been read. */
  loaded: boolean;
}

/** One conversation's messages: the newest page, older pages on demand, live updates from the client's events. */
export interface MessageList {
  getSnapshot(): MessageListState;
  subscribe(fn: () => void): () => void;
  /** Prepends the page before the first message (`before: cursor`); does nothing without `hasMore`. */
  loadEarlier(): Promise<void>;
  readonly hasMore: boolean;
}

export interface Session {
  getSnapshot(): SessionState;
  subscribe(fn: () => void): () => void;
  readonly client: OrbitClient;
  /**
   * `client.init()`, `account.status()`; when signed in, loads the conversations and then `start()`s the client.
   * Called again after a sign-in or a finished sign-up to enter the signed-in state.
   */
  boot(): Promise<void>;
  /** Used by the boot and tab-lock code. */
  setPhase(p: Phase, extra?: Partial<SessionState>): void;
  /**
   * The conversation on screen: marks it read, and its incoming messages stay read, while the page is visible (see
   * `Visibility`). `markRead` is the explicit form and is never held back.
   */
  open(username: string | null): void;
  messages(username: string): MessageList;
  markRead(username: string): Promise<void>;
  /**
   * `client.send`, then the new message is read into the open list and the conversation list. client-core emits no
   * event for a message it has just queued (README "Events": `sent` reports status changes only).
   */
  send(username: string, text: string): Promise<{ id: string }>;
  /** `client.sendPhoto`, then the new message is read into the lists, as `send` does. */
  sendPhoto(username: string, photo: { bytes: Uint8Array; width: number; height: number }, caption: string): Promise<{ id: string }>;
  /** `client.discard`, then the message leaves the lists: client-core emits nothing for a discard. */
  discard(id: string): Promise<void>;
  /** The clock rows and bubbles format times against. */
  now(): number;
  /** Whether the user can see the page now (the open conversation announces new messages only then). */
  isVisible(): boolean;
  dispose(): void;
}

export interface SessionDeps {
  client: OrbitClient;
  lastRead: LastReadStore;
  now?: () => number;
  /** Runs `fn` at the next animation frame; refreshes of the conversation list are coalesced to one per frame. */
  schedule?: (fn: () => void) => void;
  /** Runs `fn` after `ms`; returns a cancel function. Default `setTimeout`. Used for the start retries. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Whether the user can see the page. Default: the document's `visibilityState`. */
  visibility?: Visibility;
}

/**
 * The page's visibility. The open conversation is marked read only while the page is visible (a message arriving in a
 * hidden tab stays unread, so the title count shows it); it is marked read when the page shows again.
 */
export interface Visibility {
  isVisible(): boolean;
  /** `fn` runs each time the page becomes visible; returns an unsubscribe function. */
  onVisible(fn: () => void): () => void;
}

const documentVisibility: Visibility = {
  isVisible: () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  onVisible: (fn) => {
    if (typeof document === 'undefined') return () => {};
    const handler = (): void => {
      if (document.visibilityState !== 'hidden') fn();
    };
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  },
};

/** The page size of a conversation (spec §4.5). */
export const PAGE_SIZE = 50;
/** A refused `start()` is tried again after 1 s, doubling up to this bound. */
const START_RETRY_BASE_MS = 1000;
const START_RETRY_MAX_MS = 60_000;
/** How many recent messages of a conversation are read to count its unread and failed messages. */
const SCAN_LIMIT = 500;

/**
 * The next animation frame; a hidden tab gets no frames, so there a short timer keeps the unread count (and the
 * document title) current.
 */
function defaultSchedule(fn: () => void): void {
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (!hidden && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fn());
  else setTimeout(fn, 50);
}

const nameOf = (username: string): string => normalizeUsername(username) ?? username;

const sameMessage = (a: Message | null, b: Message | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.id === b.id &&
    a.cursor === b.cursor &&
    a.status === b.status &&
    a.reason === b.reason &&
    a.body === b.body &&
    a.direction === b.direction);

const signature = (m: Message | null): string => (m === null ? '' : `${m.cursor}|${m.status}|${m.reason ?? ''}`);

function withoutStartError(s: SessionState): SessionState {
  const { startError: _gone, ...rest } = s;
  return rest;
}

const byCursor = (a: Message, b: Message): number => (a.cursor < b.cursor ? -1 : a.cursor > b.cursor ? 1 : 0);

function withStatus(m: Message, status: Message['status'], reason: string | undefined): Message {
  const { reason: _old, ...rest } = m;
  return reason === undefined ? { ...rest, status } : { ...rest, status, reason };
}

type SentEvent = ClientEvents['sent'];

interface ListInternals extends MessageList {
  readonly username: string;
  add(m: Message): void;
  applySent(e: SentEvent): void;
  /** Our messages `ids` were read: they show "Read" (never goes back). */
  applyRead(ids: readonly string[]): void;
  /** Reads the newest page again and adds what is new. */
  reloadNewest(): Promise<void>;
  /** Photo `id` changed state (downloaded or failed): its message is read again. */
  applyPhoto(id: string): void;
  /** True when the id was listed. */
  remove(id: string): boolean;
  newestCursor(): string | undefined;
  /** Empties the list and reads it again (another account's store); reads still in flight are ignored. */
  reset(): void;
}

function createMessageList(client: OrbitClient, username: string): ListInternals {
  let snap: MessageListState = { messages: [], hasMore: false, loaded: false };
  const subscribers = new Set<() => void>();
  /** `sent` events for ids not listed yet: a read already in flight may return the older status. */
  const pendingStatus = new Map<string, SentEvent>();
  /** Ids reported read before they were listed: a read in flight may return an older status. */
  const readIds = new Set<string>();
  let earlier: Promise<void> | null = null;
  /** Bumped by `reset`: a read started before it no longer applies. */
  let generation = 0;

  const set = (next: MessageListState): void => {
    if (next === snap) return;
    snap = next;
    for (const fn of [...subscribers]) fn();
  };

  /** Adds the messages not listed yet (a listed one is newer or equal: events keep it current). */
  const merge = (page: readonly Message[]): readonly Message[] => {
    const ids = new Set(snap.messages.map((m) => m.id));
    const added: Message[] = [];
    for (const m of page) {
      if (ids.has(m.id)) continue;
      ids.add(m.id);
      const pending = pendingStatus.get(m.id);
      pendingStatus.delete(m.id);
      const settled = pending === undefined || m.status === 'read' ? m : withStatus(m, pending.status, pending.reason);
      added.push(readIds.has(m.id) && m.direction === 'out' && settled.status !== 'read' ? withStatus(settled, 'read', undefined) : settled);
    }
    return added.length === 0 ? snap.messages : [...snap.messages, ...added].sort(byCursor);
  };

  const list: ListInternals = {
    username,
    getSnapshot: () => snap,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    get hasMore() {
      return snap.hasMore;
    },
    loadEarlier: () => {
      if (earlier !== null) return earlier;
      const first = snap.messages[0];
      if (!snap.hasMore || first === undefined) return Promise.resolve();
      const g = generation;
      earlier = client
        .messages(username, { before: first.cursor, limit: PAGE_SIZE })
        .then((page) => {
          if (g !== generation) return;
          set({ ...snap, messages: merge(page), hasMore: page.length === PAGE_SIZE });
        })
        .finally(() => {
          earlier = null;
        });
      return earlier;
    },
    add: (m) => {
      if (snap.messages.some((x) => x.id === m.id)) return;
      set({ ...snap, messages: [...snap.messages, m].sort(byCursor) });
    },
    applySent: (e) => {
      const i = snap.messages.findIndex((m) => m.id === e.id);
      const current = snap.messages[i];
      if (current === undefined) {
        pendingStatus.set(e.id, e);
        void list.reloadNewest().catch(() => {});
        return;
      }
      if (current.status === 'read' || (current.status === e.status && current.reason === e.reason)) return;
      const messages = [...snap.messages];
      messages[i] = withStatus(current, e.status, e.reason);
      set({ ...snap, messages });
    },
    applyRead: (ids) => {
      const wanted = new Set(ids);
      const missing = ids.some((id) => !snap.messages.some((m) => m.id === id));
      if (missing) for (const id of ids) readIds.add(id);
      const messages = snap.messages.map((m) => (wanted.has(m.id) && m.direction === 'out' && m.status !== 'read' ? withStatus(m, 'read', undefined) : m));
      if (messages.some((m, i) => m !== snap.messages[i])) set({ ...snap, messages });
      if (missing) void list.reloadNewest().catch(() => {});
    },
    reloadNewest: async () => {
      const g = generation;
      // The statuses waiting now are settled by this read: one it does not find is outside the page (or stray).
      const waiting = [...pendingStatus.keys()];
      const page = await client.messages(username, { limit: PAGE_SIZE });
      if (g !== generation) return;
      const messages = merge(page);
      for (const id of waiting) pendingStatus.delete(id);
      set(snap.loaded ? (messages === snap.messages ? snap : { ...snap, messages }) : { messages, hasMore: page.length === PAGE_SIZE, loaded: true });
    },
    applyPhoto: (id) => {
      const g = generation;
      const at = snap.messages.findIndex((m) => m.id === id);
      if (at === -1) return;
      // The message sits in whatever loaded page holds it: read just the one before its successor (or the newest page).
      const next = snap.messages[at + 1];
      void client
        .messages(username, next === undefined ? { limit: PAGE_SIZE } : { before: next.cursor, limit: 1 })
        .then((page) => {
          const fresh = page.find((m) => m.id === id);
          if (g !== generation || fresh === undefined) return;
          const i = snap.messages.findIndex((m) => m.id === id);
          if (i === -1) return;
          const messages = [...snap.messages];
          messages[i] = fresh;
          set({ ...snap, messages });
        })
        .catch(() => {});
    },
    remove: (id) => {
      if (!snap.messages.some((m) => m.id === id)) return false;
      set({ ...snap, messages: snap.messages.filter((m) => m.id !== id) });
      return true;
    },
    newestCursor: () => snap.messages.at(-1)?.cursor,
    reset: () => {
      generation += 1;
      pendingStatus.clear();
      earlier = null;
      set({ messages: [], hasMore: false, loaded: false });
      loadFirst();
    },
  };

  // The first page; a conversation that cannot be read (an invalid name) shows as empty.
  const loadFirst = (): void => {
    const g = generation;
    list.reloadNewest().catch(() => {
      if (g === generation && !snap.loaded) set({ ...snap, loaded: true });
    });
  };
  loadFirst();
  return list;
}

export function createSession(deps: SessionDeps): Session {
  const { client, lastRead } = deps;
  const schedule = deps.schedule ?? defaultSchedule;
  const now = deps.now ?? Date.now;
  const visibility = deps.visibility ?? documentVisibility;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number): (() => void) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });

  let state: SessionState = { phase: 'booting', connection: 'connecting', conversations: [], unreadTotal: 0 };
  const subscribers = new Set<() => void>();
  let disposed = false;
  let openName: string | null = null;

  const lists = new Map<string, ListInternals>();
  /** Last-read cursors read from (or written to) the store. */
  const readCursors = new Map<string, string | undefined>();
  /** Per conversation: the last message's signature when counted, and the counts. */
  const counts = new Map<string, { sig: string; unread: number; failed: number }>();
  /** Conversations whose counts must be read again. */
  const dirty = new Set<string>();
  /** Bumped when the caches are dropped (another account, or none): reads started before no longer apply. */
  let epoch = 0;

  /** Forgets everything read for the previous account; the lists already handed out empty and read again. */
  const resetCaches = (): void => {
    epoch += 1;
    readCursors.clear();
    counts.clear();
    dirty.clear();
    openName = null;
    for (const list of lists.values()) list.reset();
  };

  const setState = (next: SessionState): void => {
    if (disposed || next === state) return;
    state = next;
    for (const fn of [...subscribers]) fn();
  };

  const patch = (p: Partial<SessionState>): void => {
    const changed = (Object.keys(p) as (keyof SessionState)[]).some((k) => state[k] !== p[k]);
    if (changed) setState({ ...state, ...p });
  };

  const withConversations = (conversations: ConversationView[]): void => {
    const unreadTotal = conversations.reduce((n, c) => n + c.unread, 0);
    setState({ ...state, conversations, unreadTotal });
  };

  const readCursorOf = async (u: string): Promise<string | undefined> => {
    if (!readCursors.has(u)) {
      const e = epoch;
      const stored = await lastRead.get(u);
      if (e === epoch && !readCursors.has(u)) readCursors.set(u, stored);
    }
    return readCursors.get(u);
  };

  // ---- the conversation list ---------------------------------------------------------------

  const refreshOnce = async (): Promise<void> => {
    const e = epoch;
    const conversations: Conversation[] = await client.conversations();
    // The reads first; the views are built after the last await, from the counts as they are then (a conversation
    // marked read meanwhile keeps its 0).
    for (const c of conversations) {
      const u = c.username;
      const sig = signature(c.last);
      const counted = counts.get(u);
      if (counted !== undefined && counted.sig === sig && !dirty.has(u)) continue;
      // Cleared before the reads: an event during them marks the conversation again for the next refresh.
      dirty.delete(u);
      await readCursorOf(u);
      const recent = await client.messages(u, { limit: SCAN_LIMIT });
      if (e !== epoch) return;
      const read = readCursors.get(u);
      counts.set(u, {
        sig,
        unread: recent.filter((m) => m.direction === 'in' && (read === undefined || m.cursor > read)).length,
        failed: recent.filter((m) => m.direction === 'out' && m.status === 'failed').length,
      });
    }
    if (disposed || e !== epoch) return;
    const views = conversations.map((c): ConversationView => {
      const u = c.username;
      const counted = counts.get(u) ?? { unread: 0, failed: 0 };
      // The open conversation is read, also when it was opened before the list knew it.
      if (u === openName && counted.unread > 0 && c.last !== null && visibility.isVisible()) {
        void markReadUpTo(u, c.last.cursor).catch(() => {});
        counted.unread = 0;
      }
      const previous = state.conversations.find((v) => v.username === u);
      const view: ConversationView = { username: u, last: c.last, unread: counted.unread, identity: c.identity, failed: counted.failed };
      const same =
        previous !== undefined &&
        sameMessage(previous.last, view.last) &&
        previous.unread === view.unread &&
        previous.identity === view.identity &&
        previous.failed === view.failed;
      return same ? previous : view;
    });
    const unchanged = views.length === state.conversations.length && views.every((v, i) => v === state.conversations[i]);
    if (!unchanged) withConversations(views);
  };

  let refreshing: Promise<void> | null = null;
  let again = false;
  const refresh = (): Promise<void> => {
    if (refreshing !== null) {
      again = true;
      return refreshing;
    }
    refreshing = (async () => {
      do {
        again = false;
        await refreshOnce();
      } while (again && !disposed);
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  };

  let frameQueued = false;
  const scheduleRefresh = (): void => {
    if (frameQueued || disposed) return;
    frameQueued = true;
    schedule(() => {
      frameQueued = false;
      if (disposed) return;
      refresh().catch((e: unknown) => {
        if (e instanceof StorageUnreadableError) patch({ phase: 'storage_unreadable', unreadableReason: e.reason });
        // Anything else: the list keeps its last state; the next event refreshes again.
      });
    });
  };

  // ---- read positions ----------------------------------------------------------------------

  /**
   * Everything up to the newest message known for `u` (or `cursor`) is read: the count drops to 0 at once and the
   * cursor is saved. The promise is the store write.
   */
  const markReadUpTo = (u: string, cursor?: string): Promise<void> => {
    const candidates = [cursor, state.conversations.find((c) => c.username === u)?.last?.cursor, lists.get(u)?.newestCursor()];
    let newest: string | undefined;
    for (const c of candidates) if (c !== undefined && (newest === undefined || c > newest)) newest = c;
    if (newest === undefined) return Promise.resolve();
    const counted = counts.get(u);
    if (counted !== undefined) counted.unread = 0;
    const i = state.conversations.findIndex((c) => c.username === u);
    const view = state.conversations[i];
    if (view !== undefined && view.unread !== 0) {
      const conversations = [...state.conversations];
      conversations[i] = { ...view, unread: 0 };
      withConversations(conversations);
    }
    const previous = readCursors.get(u);
    if (previous !== undefined && previous >= newest) return Promise.resolve();
    // Not read from the store yet: `newest` is the newest message known, so it is never behind the stored cursor.
    readCursors.set(u, newest);
    void sendReceipt(u, previous, newest).catch(() => {});
    return lastRead.set(u, newest);
  };

  /** Tells client-core the newest incoming message read (receipt to the contact, sync to own devices). */
  const sendReceipt = async (u: string, after: string | undefined, upTo: string): Promise<void> => {
    const e = epoch;
    const listed = lists.get(u)?.getSnapshot();
    const messages = listed !== undefined && listed.loaded ? listed.messages : await client.messages(u, { limit: SCAN_LIMIT });
    if (e !== epoch || disposed) return;
    let newest: Message | undefined;
    for (const m of messages) if (m.direction === 'in' && m.cursor <= upTo && (newest === undefined || m.cursor > newest.cursor)) newest = m;
    if (newest === undefined || (after !== undefined && newest.cursor <= after)) return;
    await client.markRead(u, { id: newest.id, at: newest.at });
  };

  /** Another own device read up to message `id` (or, unknown here, up to time `at`): the marker moves, never back. */
  const readElsewhere = async (u: string, id: string, at: number): Promise<void> => {
    const e = epoch;
    const messages = await client.messages(u, { limit: SCAN_LIMIT });
    const previous = await readCursorOf(u);
    if (e !== epoch || disposed) return;
    let target = messages.find((m) => m.id === id);
    if (target === undefined) for (const m of messages) if (m.at <= at && (target === undefined || m.cursor > target.cursor)) target = m;
    if (target === undefined || (previous !== undefined && previous >= target.cursor)) return;
    readCursors.set(u, target.cursor);
    dirty.add(u);
    scheduleRefresh();
    await lastRead.set(u, target.cursor);
  };

  // ---- client events -----------------------------------------------------------------------

  const offs = [
    client.on('message', ({ message }) => {
      const u = message.conversation;
      lists.get(u)?.add(message);
      dirty.add(u);
      if (u === openName && message.direction === 'in' && visibility.isVisible()) {
        void markReadUpTo(u, message.cursor).catch(() => {});
      }
      scheduleRefresh();
    }),
    client.on('sent', (e) => {
      lists.get(e.conversation)?.applySent(e);
      dirty.add(e.conversation);
      scheduleRefresh();
    }),
    client.on('photo', ({ conversation, id }) => {
      lists.get(conversation)?.applyPhoto(id);
      dirty.add(conversation);
      scheduleRefresh();
    }),
    client.on('read', ({ conversation, ids }) => {
      lists.get(conversation)?.applyRead(ids);
      dirty.add(conversation);
      scheduleRefresh();
    }),
    client.on('readElsewhere', ({ username, id, at }) => void readElsewhere(username, id, at).catch(() => {})),
    client.on('connection', ({ state: connection }) => {
      // A connection state means the start went through.
      if (state.startError !== undefined) setState(withoutStartError({ ...state, connection }));
      else patch({ connection });
    }),
    client.on('identityChanged', ({ username }) => {
      dirty.add(username);
      const i = state.conversations.findIndex((c) => c.username === username);
      const view = state.conversations[i];
      if (view !== undefined && view.identity !== 'changed') {
        const conversations = [...state.conversations];
        conversations[i] = { ...view, identity: 'changed' };
        withConversations(conversations);
      }
      scheduleRefresh();
    }),
    // A request accepted, deleted or blocked (here or on another device) changes the chats.
    client.on('requestChanged', () => scheduleRefresh()),
    client.on('signedOut', () => {
      // client-core has already removed the session and stopped; stop() makes sure nothing runs on (idempotent).
      stopRetrying();
      // A browser still waiting for its identity was swept (nobody approved in time), not removed by another device.
      patch({ phase: 'signed_out', signedOutReason: state.phase === 'awaiting_identity' ? 'link_expired' : 'revoked' });
      void client.stop().catch(() => {});
    }),
    client.on('replaced', () => {
      stopRetrying();
      patch({ phase: 'other_tab' });
    }),
    // The open conversation, unread while the page was hidden, is read once the user can see it.
    visibility.onVisible(() => {
      if (openName !== null) void markReadUpTo(openName).catch(() => {});
    }),
  ];

  // ---- starting the client -----------------------------------------------------------------

  let cancelRetry: (() => void) | null = null;
  let startFailures = 0;
  const stopRetrying = (): void => {
    cancelRetry?.();
    cancelRetry = null;
    startFailures = 0;
  };

  /**
   * `client.start()`. A refusal before any connection exists (a setup step the server refused) emits no `connection`
   * event (client-core client.ts `start`), so the pill would stay on "Connecting": the state goes `offline` with
   * `startError`, and the start is tried again with a doubling delay up to `START_RETRY_MAX_MS`. `not_signed_in`
   * means the account is gone: signed out, no retry.
   */
  const startClient = (): void => {
    cancelRetry = null;
    client.start().then(
      () => {
        if (disposed) return;
        startFailures = 0;
        if (state.startError !== undefined) setState(withoutStartError(state));
      },
      (e: unknown) => {
        if (disposed || state.phase !== 'signed_in') return;
        const raw = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
        const code = (typeof raw === 'string' ? raw : 'internal') as OrbitErrorCode;
        if (code === 'not_signed_in') {
          patch({ phase: 'signed_out' });
          return;
        }
        patch({ connection: 'offline', startError: code });
        const delay = Math.min(START_RETRY_MAX_MS, START_RETRY_BASE_MS * 2 ** startFailures);
        startFailures += 1;
        cancelRetry = setTimer(() => {
          if (!disposed && state.phase === 'signed_in') startClient();
        }, delay);
      },
    );
  };

  // ---- the session -------------------------------------------------------------------------

  const session: Session = {
    client,
    getSnapshot: () => state,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },

    async boot() {
      await client.init();
      const status = await client.account.status();
      if (disposed) return;
      stopRetrying();
      // Another account, or none: nothing read for the previous one may show (an erase then a new sign-up).
      const sameAccount = status.state === 'signed_in' && status.username === state.username;
      if (!sameAccount) resetCaches();
      // A fresh state for the phase: no reason left over from an earlier sign-out or failure.
      const enter = (phase: Phase, username?: string): void => {
        const conversations = phase === 'signed_in' ? state.conversations : [];
        const next: SessionState = {
          phase,
          connection: state.connection,
          conversations: conversations.length === 0 && state.conversations.length === 0 ? state.conversations : conversations,
          unreadTotal: phase === 'signed_in' ? state.unreadTotal : 0,
          ...(username === undefined ? {} : { username }),
        };
        const same = (Object.keys(next) as (keyof SessionState)[]).every((k) => next[k] === state[k]) && Object.keys(state).length === Object.keys(next).length;
        if (!same) setState(next);
      };
      if (status.state === 'signed_in') {
        // The list first, so the signed-in screen does not open empty.
        await refresh();
        enter('signed_in', status.username);
        startClient();
      } else if (status.state === 'pending_signup') {
        enter('pending_signup');
      } else if (status.state === 'awaiting_identity') {
        // Signed in on this device, the identity still to come (a link or the recovery code): nothing is started.
        enter('awaiting_identity', status.username);
      } else {
        enter('signed_out', status.username);
      }
    },

    setPhase(p, extra = {}) {
      patch({ ...extra, phase: p });
    },

    open(username) {
      openName = username === null ? null : nameOf(username);
      if (openName !== null && visibility.isVisible()) void markReadUpTo(openName).catch(() => {});
    },

    messages(username) {
      const u = nameOf(username);
      let list = lists.get(u);
      if (list === undefined) {
        list = createMessageList(client, u);
        lists.set(u, list);
      }
      return list;
    },

    markRead: (username) => markReadUpTo(nameOf(username)),

    async send(username, text) {
      const sent = await client.send(username, text);
      const u = nameOf(username);
      dirty.add(u);
      scheduleRefresh();
      // The message is queued either way; a failed read-back shows it at the next event or reload.
      await lists.get(u)?.reloadNewest().catch(() => {});
      return sent;
    },

    async sendPhoto(username, photo, caption) {
      const sent = await client.sendPhoto(username, photo, caption);
      const u = nameOf(username);
      dirty.add(u);
      scheduleRefresh();
      await lists.get(u)?.reloadNewest().catch(() => {});
      return sent;
    },

    async discard(id) {
      await client.discard(id);
      let found = false;
      for (const list of lists.values()) {
        if (list.remove(id)) {
          dirty.add(list.username);
          found = true;
        }
      }
      // Not on screen: its conversation is unknown here, so every count is read again.
      if (!found) for (const c of state.conversations) dirty.add(c.username);
      scheduleRefresh();
    },

    now,

    isVisible: () => visibility.isVisible(),

    dispose() {
      disposed = true;
      stopRetrying();
      for (const off of offs) off();
    },
  };
  return session;
}
