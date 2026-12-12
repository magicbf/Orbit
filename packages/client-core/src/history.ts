import { OrbitError } from './errors';
import { keys, listJson, readJson, toMessage, type ContactRecord, type MessageRecord } from './state';
import type { Message, Store } from './types';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

/**
 * The time of a new message in a conversation: the clock, but strictly after the conversation's last message, so
 * messages stored within one clock tick (sent or received) keep their order.
 */
export function nextMessageAt(contact: ContactRecord, now: number): number {
  return Math.max(now, (contact.lastMessage?.at ?? -1) + 1);
}

export interface Conversation {
  username: string;
  last: Message | null;
  identity: 'trusted' | 'changed';
}

/** Contacts with at least one message (requests and blocked contacts are not conversations), newest last message first. */
export async function conversationsOf(store: Store): Promise<Conversation[]> {
  const contacts = (await listJson<ContactRecord>(store, keys.contactPrefix))
    .map((e) => e.value)
    .filter(
      (c): c is ContactRecord & { lastMessage: { at: number; id: string } } =>
        c.lastMessage !== null && c.state !== 'request' && c.state !== 'blocked',
    );
  contacts.sort((a, b) => b.lastMessage.at - a.lastMessage.at || (a.username < b.username ? -1 : 1));
  const out: Conversation[] = [];
  for (const c of contacts) {
    const record = await readJson<MessageRecord>(store, keys.message(c.username, c.lastMessage.at, c.lastMessage.id));
    out.push({ username: c.username, last: record === undefined ? null : toMessage(record), identity: c.state === 'changed' ? 'changed' : 'trusted' });
  }
  return out;
}

/**
 * The newest `limit` messages of a conversation strictly older than the cursor `before`, in ascending order.
 * `username` must be normalised. `limit` is an integer from 1 to 500 (default 50).
 */
export async function messagesOf(store: Store, username: string, o: { before?: string; limit?: number } = {}): Promise<Message[]> {
  const limit = o.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new OrbitError('invalid_request');
  if (o.before !== undefined && typeof o.before !== 'string') throw new OrbitError('invalid_request');
  const prefix = keys.messagePrefix(username);
  let entries = await listJson<MessageRecord>(store, prefix);
  if (o.before !== undefined) {
    const bound = prefix + o.before;
    entries = entries.filter((e) => e.key < bound);
  }
  return entries.slice(-limit).map((e) => toMessage(e.value));
}
