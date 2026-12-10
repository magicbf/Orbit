import type { ClientEvents, Conversation, Message, OrbitClient } from '@orbit/client-core';
import { normalizeUsername } from '@orbit/protocol';
import { StorageUnreadableError } from '../storage/errors';
import type { LastReadStore } from './last-read';

export type { LastReadStore } from './last-read';

export type Phase = 'booting' | 'signed_out' | 'pending_signup' | 'signed_in' | 'other_tab' | 'storage_unreadable';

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
  signedOutReason?: 'revoked' | 'replaced' | 'signed_out';
  unreadableReason?: 'missing_key' | 'decrypt_failed' | 'unavailable';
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
  /** The conversation on screen (marks it read; its incoming messages stay read). */
  open(username: string | null): void;
  messages(username: string): MessageList;
  markRead(username: string): Promise<void>;
  /**
   * `client.send`, then the new message is read into the open list and the conversation list. client-core emits no
   * event for a message it has just queued (README "Events": `sent` reports status changes only).
   */
  send(username: string, text: string): Promise<{ id: string }>;
  /** `client.discard`, then the message leaves the lists: client-core emits nothing for a discard. */
  discard(id: string): Promise<void>;
  /** The clock rows and bubbles format times against. */
  now(): number;
  dispose(): void;
}

export interface SessionDeps {
  client: OrbitClient;
  lastRead: LastReadStore;
  now?: () => number;
  /** Runs `fn` at the next animation frame; refreshes of the conversation list are coalesced to one per frame. */
  schedule?: (fn: () => void) => void;
}

/** The page size of a conversation (spec §4.5). */
export const PAGE_SIZE = 50;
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
  /** Reads the newest page again and adds what is new. */
  reloadNewest(): Promise<void>;
  /** True when the id was listed. */
  remove(id: string): boolean;
  newestCursor(): string | undefined;
}

function createMessageList(client: OrbitClient, username: string): ListInternals {
  let snap: MessageListState = { messages: [], hasMore: false, loaded: false };
  const subscribers = new Set<() => void>();
  /** `sent` events for ids not listed yet: a read already in flight may return the older status. */
  const pendingStatus = new Map<string, SentEvent>();
  let earlier: Promise<void> | null = null;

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
      added.push(pending === undefined ? m : withStatus(m, pending.status, pending.reason));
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
      earlier = client
        .messages(username, { before: first.cursor, limit: PAGE_SIZE })
        .then((page) => {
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
      if (current.status === e.status && current.reason === e.reason) return;
      const messages = [...snap.messages];
      messages[i] = withStatus(current, e.status, e.reason);
      set({ ...snap, messages });
    },
    reloadNewest: async () => {
      const page = await client.messages(username, { limit: PAGE_SIZE });
      const messages = merge(page);
      set(snap.loaded ? (messages === snap.messages ? snap : { ...snap, messages }) : { messages, hasMore: page.length === PAGE_SIZE, loaded: true });
    },
    remove: (id) => {
      if (!snap.messages.some((m) => m.id === id)) return false;
      set({ ...snap, messages: snap.messages.filter((m) => m.id !== id) });
      return true;
    },
    newestCursor: () => snap.messages.at(-1)?.cursor,
  };

  // The first page; a conversation that cannot be read (an invalid name) shows as empty.
  list.reloadNewest().catch(() => {
    if (!snap.loaded) set({ ...snap, loaded: true });
  });
  return list;
}

export function createSession(deps: SessionDeps): Session {
  const { client, lastRead } = deps;
  const schedule = deps.schedule ?? defaultSchedule;
  const now = deps.now ?? Date.now;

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
      const stored = await lastRead.get(u);
      if (!readCursors.has(u)) readCursors.set(u, stored);
    }
    return readCursors.get(u);
  };

  // ---- the conversation list ---------------------------------------------------------------

  const refreshOnce = async (): Promise<void> => {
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
      const read = readCursors.get(u);
      counts.set(u, {
        sig,
        unread: recent.filter((m) => m.direction === 'in' && (read === undefined || m.cursor > read)).length,
        failed: recent.filter((m) => m.direction === 'out' && m.status === 'failed').length,
      });
    }
    if (disposed) return;
    const views = conversations.map((c): ConversationView => {
      const u = c.username;
      const counted = counts.get(u) ?? { unread: 0, failed: 0 };
      // The open conversation is read, also when it was opened before the list knew it.
      if (u === openName && counted.unread > 0 && c.last !== null) {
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
    return lastRead.set(u, newest);
  };

  // ---- client events -----------------------------------------------------------------------

  const offs = [
    client.on('message', ({ message }) => {
      const u = message.conversation;
      lists.get(u)?.add(message);
      dirty.add(u);
      if (u === openName && message.direction === 'in') void markReadUpTo(u, message.cursor).catch(() => {});
      scheduleRefresh();
    }),
    client.on('sent', (e) => {
      lists.get(e.conversation)?.applySent(e);
      dirty.add(e.conversation);
      scheduleRefresh();
    }),
    client.on('connection', ({ state: connection }) => patch({ connection })),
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
    client.on('signedOut', () => {
      // client-core has already removed the session and stopped; stop() makes sure nothing runs on (idempotent).
      patch({ phase: 'signed_out', signedOutReason: 'revoked' });
      void client.stop().catch(() => {});
    }),
    client.on('replaced', () => patch({ phase: 'other_tab' })),
  ];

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
      // A fresh state for the phase: no reason left over from an earlier sign-out or failure.
      const enter = (phase: Phase, username?: string): void =>
        setState({
          phase,
          connection: state.connection,
          conversations: state.conversations,
          unreadTotal: state.unreadTotal,
          ...(username === undefined ? {} : { username }),
        });
      if (status.state === 'signed_in') {
        // The list first, so the signed-in screen does not open empty.
        await refresh();
        enter('signed_in', status.username);
        client.start().catch((e: unknown) => {
          // The account went away meanwhile; any other refusal leaves the client stopped and the history readable.
          if (typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'not_signed_in') patch({ phase: 'signed_out' });
        });
      } else if (status.state === 'pending_signup') {
        enter('pending_signup');
      } else {
        enter('signed_out', status.username);
      }
    },

    setPhase(p, extra = {}) {
      patch({ ...extra, phase: p });
    },

    open(username) {
      openName = username === null ? null : nameOf(username);
      if (openName !== null) void markReadUpTo(openName).catch(() => {});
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
      await lists.get(u)?.reloadNewest();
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

    dispose() {
      disposed = true;
      for (const off of offs) off();
    },
  };
  return session;
}
