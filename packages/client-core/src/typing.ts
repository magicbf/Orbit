import { randomBytes, sealSender, sessionEncrypt, toBase64Url, deriveDeliveryToken, fromBase64Url } from '@orbit/crypto';
import { encodeContent, normalizeUsername, type SendMessagesRequest } from '@orbit/protocol';
import type { Core } from './core';
import { currentSettings } from './settings';
import { keys, loadAccount, loadSessions, putSessions, readJson, type ContactRecord, type DeviceSessions } from './state';

// Typing signals (spec 5): one ephemeral `typing` to a trusted contact's devices, never queued, never retried.

/** At most one signal per conversation in this window. */
const THROTTLE_MS = 5_000;
const CONTENT_ID_BYTES = 16;

const lastSent = new WeakMap<Core, Map<string, number>>();

/** Inside the queue. Encrypts one `typing` per device (only when every device already has a session) and keeps the sessions. */
async function prepare(core: Core, to: string): Promise<{ request: SendMessagesRequest; profileKey: string | undefined } | null> {
  const account = await loadAccount(core.store);
  if (account === undefined || account.deviceId === null || to === account.username || !currentSettings(account).typing) return null;
  const contact = await readJson<ContactRecord>(core.store, keys.contact(to));
  if (contact === undefined || contact.state !== 'trusted' || contact.identityKey === null || contact.deviceIds.length === 0) return null;
  const sent = lastSent.get(core) ?? new Map<string, number>();
  lastSent.set(core, sent);
  const now = core.clock.now();
  const before = sent.get(to);
  if (before !== undefined && now - before < THROTTLE_MS) return null;
  const sessions = new Map<number, DeviceSessions>();
  for (const id of contact.deviceIds) {
    const s = await loadSessions(core.store, to, id);
    if (s === undefined) return null;
    sessions.set(id, s);
  }
  const plaintext = encodeContent({ id: toBase64Url(randomBytes(CONTENT_ID_BYTES)), t: now, kind: 'typing' });
  const recipientKey = fromBase64Url(contact.identityKey);
  const messages: { deviceId: number; envelope: string }[] = [];
  const ops = [];
  for (const id of [...contact.deviceIds].sort((x, y) => x - y)) {
    const s = sessions.get(id) as DeviceSessions;
    const r = sessionEncrypt(s.current, plaintext);
    ops.push(putSessions(to, id, { current: r.session, previous: s.previous }));
    const sealed = sealSender(recipientKey, { senderUsername: account.username, senderDeviceId: account.deviceId, type: r.type, body: r.body });
    messages.push({ deviceId: id, envelope: toBase64Url(sealed) });
  }
  // The ratchet has moved whether or not the send arrives: the sessions are kept either way.
  await core.store.batch(ops);
  sent.set(to, now);
  return { request: { deviceListVersion: contact.listVersion, messages, ephemeral: true }, profileKey: contact.profileKey };
}

/** The send goes outside the queue. Never rejects for a send failure. */
export async function sendTyping(core: Core, username: string, inQueue: <T>(f: () => Promise<T>) => Promise<T>): Promise<void> {
  const to = normalizeUsername(username);
  if (to === null) return;
  try {
    const p = await inQueue(() => prepare(core, to));
    if (p === null) return;
    if (p.profileKey !== undefined) await core.api.sealedSend(to, deriveDeliveryToken(fromBase64Url(p.profileKey)), p.request);
    else await core.api.send(to, p.request);
  } catch {
    // A typing signal is dropped on any failure.
  }
}
