import {
  createInitiatorSession,
  fromBase64Url,
  initCrypto,
  randomBytes,
  sealSender,
  sessionEncrypt,
  toBase64Url,
  type Bytes,
  type PreKeyBundle,
} from '@orbit/crypto';
import { encodeContent, normalizeUsername, type DevicesResponse, type SendMessagesRequest } from '@orbit/protocol';
import { verifiedList } from './account';
import type { SendOutcome } from './api';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import { nextMessageAt } from './history';
import { storedIdentity } from './prekeys';
import { verifyBundle } from './recipients';
import {
  del,
  keys,
  loadSessions,
  newContact,
  put,
  putSessions,
  readJson,
  requireSignedIn,
  type AccountRecord,
  type ContactRecord,
  type DeviceSessions,
  type MessageRecord,
  type OutboxLeg,
  type OutboxRecord,
} from './state';
import type { StoreOp } from './types';

/** A message id: 16 random bytes, `CONTENT.idLength` characters of unpadded base64url. */
const CONTENT_ID_BYTES = 16;

// ---- send(): validation and the queued record --------------------------------------------

/** Every high surrogate followed by a low one, and no lone low surrogate. */
function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** The normalised recipient and the text, or `invalid_request`; needs neither the store nor the network. */
export function validateSend(username: unknown, text: unknown): { to: string; text: string } {
  const to = normalizeUsername(username);
  if (to === null) throw new OrbitError('invalid_request');
  if (typeof text !== 'string' || text.length < 1 || text.length > TIMING.maxTextUnits || !isWellFormed(text)) {
    throw new OrbitError('invalid_request');
  }
  return { to, text };
}

/**
 * Writes a new outgoing message (`queued`), its outbox entry and the contact in one batch. Runs inside `core.queue`.
 * The caller wakes the outbox afterwards.
 */
export async function enqueueMessage(core: Core, to: string, text: string): Promise<{ id: string }> {
  const { store } = core;
  const account = await requireSignedIn(store);
  if (to === account.username) throw new OrbitError('invalid_request');
  const contact = (await readJson<ContactRecord>(store, keys.contact(to))) ?? newContact(to);
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const at = nextMessageAt(contact, core.clock.now());
  const message: MessageRecord = { v: 1, id, conversation: to, direction: 'out', body: text, at, status: 'queued', reason: null };
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to,
    legs: [{ target: to, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  await store.batch([
    put(keys.message(to, at, id), message),
    put(keys.outbox(at, id), entry),
    put(keys.contact(to), { ...contact, lastMessage: { at, id } } satisfies ContactRecord),
  ]);
  return { id };
}

// ---- the loop ----------------------------------------------------------------------------

/** What the next step for one entry is, decided inside the queue. */
type Step =
  /** The entry is finished or gone. */
  | { kind: 'gone' }
  /** A leg finished without a request (dropped): look at the entry again. */
  | { kind: 'next' }
  /** Nothing more for this entry now; later entries for `target` must wait too. */
  | { kind: 'wait'; target: string }
  | { kind: 'fetch'; target: string }
  /** The own device list is needed to know whether a sync copy goes anywhere. */
  | { kind: 'devices'; target: string }
  | { kind: 'post'; target: string; leg: number; sync: boolean; request: SendMessagesRequest };

interface Input {
  /** A `GET /v1/bundles/:target` body to verify and use. */
  bundle?: unknown;
  /** A `GET /v1/devices` answer (sync legs only). */
  devices?: DevicesResponse;
  /** The cached set is known to be stale (a 409): fetch first. */
  refetch?: boolean;
}

/** Guards against a step sequence that never ends (it cannot with the rules below; a bug must not spin). */
const MAX_STEPS = 32;

/**
 * Delivers the outbox (spec §4.5, §4.7). Entries go in `at` order, and an entry never overtakes an earlier one to the
 * same target. Encryption and network are separate: envelopes are encrypted on in-memory session copies and stored
 * together with the advanced sessions in one batch, and only then POSTed; a retry re-sends the stored bytes. Store
 * work runs in `core.queue`; network requests run outside it.
 */
export class Outbox {
  private running = false;
  private loop: Promise<void> | null = null;
  private rerun = false;

  constructor(private readonly core: Core) {}

  start(): void {
    this.running = true;
  }

  /** No further request is started; resolves when the loop in progress has finished. */
  stop(): Promise<void> {
    this.running = false;
    this.rerun = false;
    return this.loop ?? Promise.resolve();
  }

  /** Runs the loop now; a call while it runs makes it go round once more. No-op while stopped. */
  wake(): void {
    if (!this.running) return;
    if (this.loop !== null) {
      this.rerun = true;
      return;
    }
    this.loop = this.drain().finally(() => {
      this.loop = null;
      if (this.rerun && this.running) this.wake();
    });
  }

  private async drain(): Promise<void> {
    do {
      this.rerun = false;
      try {
        await this.pass();
      } catch {
        // A store failure: everything stays as it was and the next wake tries again.
      }
    } while (this.rerun && this.running);
  }

  private async pass(): Promise<void> {
    const entries = await this.core.queue.run(() => this.core.store.list(keys.outboxPrefix));
    const blocked = new Set<string>();
    for (const { key } of entries) {
      if (!this.running) return;
      await this.deliver(key, blocked);
    }
  }

  /**
   * Takes one entry as far as it goes now. Throws only when the entry could not even be read (the pass then stops,
   * so no later entry overtakes it).
   */
  private async deliver(key: string, blocked: Set<string>): Promise<void> {
    const { api, queue } = this.core;
    let input: Input = {};
    let stale = 0;
    let target: string | undefined;
    for (let n = 0; n < MAX_STEPS; n++) {
      if (!this.running) return;
      const current = input;
      input = {};
      const step = await queue.run(() => this.prepare(key, blocked, current));
      if (step.kind !== 'gone' && step.kind !== 'next') target = step.target;
      // Stopped meanwhile: no request starts (stored envelopes are sent by the next run).
      if (!this.running && (step.kind === 'fetch' || step.kind === 'devices' || step.kind === 'post')) return;
      switch (step.kind) {
        case 'gone':
          return;
        case 'next':
          continue;
        case 'wait':
          blocked.add(step.target);
          return;
        case 'fetch':
          try {
            input = { bundle: await api.bundle(step.target) };
          } catch {
            // Unclassified here (network, rate limit, 404): the entry stays as it is.
            blocked.add(step.target);
            return;
          }
          continue;
        case 'devices':
          try {
            input = { devices: await api.devices() };
          } catch {
            blocked.add(step.target);
            return;
          }
          continue;
        case 'post': {
          const outcome = await api.send(step.target, step.request);
          const exhausted = outcome.kind === 'stale' && stale + 1 >= TIMING.staleRetries;
          try {
            await queue.run(() => this.finish(key, step, outcome, exhausted));
          } catch {
            // The outcome is not recorded; the next wake sends the same stored envelopes again.
            blocked.add(step.target);
            return;
          }
          if (outcome.kind === 'ok') continue;
          if (outcome.kind === 'stale' && !exhausted) {
            stale += 1;
            input = { refetch: true };
            continue;
          }
          // A refused sync leg was dropped by `finish`: go on with the entry. Anything else waits.
          if (step.sync && (outcome.kind === 'not_found' || outcome.kind === 'rejected')) continue;
          blocked.add(step.target);
          return;
        }
      }
    }
    if (target !== undefined) blocked.add(target);
  }

  /** Inside the queue: decides the next step and, before a POST, stores the envelopes it needs. */
  private async prepare(key: string, blocked: Set<string>, input: Input): Promise<Step> {
    const { store } = this.core;
    await initCrypto();
    const account = await requireSignedIn(store);
    const entry = await readJson<OutboxRecord>(store, key);
    if (entry === undefined) return { kind: 'gone' };
    const index = entry.legs.findIndex((l) => !l.done);
    const leg = entry.legs[index];
    if (leg === undefined) {
      await store.batch([del(key)]);
      return { kind: 'gone' };
    }
    const target = leg.target;
    const message = await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
    if (message === undefined) {
      // The message is gone (nothing in this plan deletes one alone); its entry has nothing left to send.
      await store.batch([del(key)]);
      return { kind: 'gone' };
    }
    // Nothing goes to a contact whose identity changed until the user decides (spec §4.8); every message to it says so.
    if (leg.syncTo === undefined && (await readJson<ContactRecord>(store, keys.contact(target)))?.state === 'changed') {
      return this.waitWith(key, entry, message, 'identity_changed', target);
    }
    if (blocked.has(target)) return { kind: 'wait', target };
    try {
      return await this.prepareLeg(account, key, entry, index, leg, message, input);
    } catch {
      // A bad bundle, a damaged session or a failed write: this entry waits for the next wake.
      return { kind: 'wait', target };
    }
  }

  private async prepareLeg(
    account: AccountRecord & { deviceId: number },
    key: string,
    entry: OutboxRecord,
    index: number,
    leg: OutboxLeg,
    message: MessageRecord,
    input: Input,
  ): Promise<Step> {
    const { store } = this.core;
    const target = leg.target;
    const sync = leg.syncTo !== undefined;
    const self = account.deviceId;
    const ours = storedIdentity(account.identityPrivateKey);
    const stored = await readJson<ContactRecord>(store, keys.contact(target));
    let contact = stored ?? newContact(target);

    // The own account's key is known; a contact's is the pin (absent before the first bundle).
    const pinned: Bytes | undefined = sync
      ? ours.signing.publicKey
      : contact.identityKey === null
        ? undefined
        : fromBase64Url(contact.identityKey);

    const bundles = new Map<number, PreKeyBundle>();
    if (input.bundle !== undefined) {
      const verdict = verifyBundle(target, pinned, contact.listVersion, input.bundle);
      if (verdict.kind === 'changed') {
        // The own identity never changes under this device; such a bundle is simply not used.
        if (sync) return { kind: 'wait', target };
        const transition = contact.state !== 'changed';
        contact = { ...contact, state: 'changed', changedKey: toBase64Url(verdict.identityKey) };
        return this.waitWith(key, entry, message, 'identity_changed', target, [put(keys.contact(target), contact)], () => {
          if (transition) this.core.events.emit('identityChanged', { username: target });
        });
      }
      contact = {
        ...contact,
        identityKey: contact.identityKey ?? toBase64Url(verdict.identityKey),
        listVersion: verdict.list.version,
        deviceIds: verdict.devices.map((d) => d.deviceId),
      };
      for (const d of verdict.devices) bundles.set(d.deviceId, d.bundle);
    } else if (sync && leg.envelopes.length === 0 && others(contact, self).length === 0) {
      // Whether the account has another device is learnt from the own list, which costs no bundle fetch.
      if (input.devices === undefined) return { kind: 'devices', target };
      const list = verifiedList(account.username, ours, input.devices);
      if (list.ids.every((id) => id === self)) return this.dropLeg(key, entry, index);
      return { kind: 'fetch', target };
    }

    const set = sync ? others(contact, self) : contact.deviceIds;
    const kept = leg.envelopes.filter((e) => set.includes(e.deviceId));
    const need = set.filter((id) => !kept.some((e) => e.deviceId === id));
    const sessions = new Map<number, DeviceSessions>();
    for (const id of need) {
      const existing = await loadSessions(store, target, id);
      if (existing !== undefined) sessions.set(id, existing);
    }

    if (input.bundle === undefined) {
      const recipientKnown = sync || contact.identityKey !== null;
      if (input.refetch === true || set.length === 0 || !recipientKnown || need.some((id) => !sessions.has(id))) {
        return { kind: 'fetch', target };
      }
    } else {
      for (const id of need) {
        if (sessions.has(id)) continue;
        const bundle = bundles.get(id);
        if (bundle === undefined) throw new OrbitError('invalid_state');
        sessions.set(id, { current: createInitiatorSession(ours, bundle), previous: [] });
      }
    }

    if (set.length === 0) {
      if (sync) return this.dropLeg(key, entry, index, contact);
      return this.waitWith(key, entry, message, 'no_devices', target, contactOps(stored, contact));
    }

    const recipientKey = sync ? ours.signing.publicKey : fromBase64Url(contact.identityKey as string);
    const envelopes = [...kept];
    const ops: StoreOp[] = [];
    if (need.length > 0) {
      const plaintext = encodeContent({
        id: entry.id,
        t: entry.at,
        kind: 'text',
        body: message.body,
        ...(sync ? { syncTo: leg.syncTo } : {}),
      });
      for (const id of need) {
        const s = sessions.get(id) as DeviceSessions;
        const r = sessionEncrypt(s.current, plaintext);
        ops.push(putSessions(target, id, { current: r.session, previous: s.previous }));
        const sealed = sealSender(recipientKey, {
          senderUsername: account.username,
          senderDeviceId: self,
          type: r.type,
          body: r.body,
        });
        envelopes.push({ deviceId: id, envelope: toBase64Url(sealed) });
      }
    }
    envelopes.sort((x, y) => x.deviceId - y.deviceId);
    const nextLeg: OutboxLeg = { ...leg, version: contact.listVersion, envelopes };
    const nextEntry: OutboxRecord = { ...entry, legs: entry.legs.map((l, i) => (i === index ? nextLeg : l)) };
    ops.push(...contactOps(stored, contact));
    if (JSON.stringify(nextEntry) !== JSON.stringify(entry)) ops.push(put(key, nextEntry));
    // Sessions, contact and envelopes together: a ratchet step is never taken without its envelope being kept.
    if (ops.length > 0) await store.batch(ops);
    return {
      kind: 'post',
      target,
      leg: index,
      sync,
      request: { deviceListVersion: nextLeg.version, messages: envelopes.map((e) => ({ ...e })) },
    };
  }

  /** The message stays `queued` with `reason`; written (and reported) only when it changes. */
  private async waitWith(
    key: string,
    entry: OutboxRecord,
    message: MessageRecord,
    reason: string,
    target: string,
    extra: StoreOp[] = [],
    after: () => void = () => {},
  ): Promise<Step> {
    const ops = [...extra];
    const changed = message.reason !== reason;
    if (changed) ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, reason } satisfies MessageRecord));
    if (entry.reason !== reason) ops.push(put(key, { ...entry, reason } satisfies OutboxRecord));
    if (ops.length > 0) await this.core.store.batch(ops);
    after();
    if (changed) this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'queued', reason });
    return { kind: 'wait', target };
  }

  /** A sync leg with nowhere to go (or refused) is dropped; the entry goes when no leg is left. */
  private async dropLeg(key: string, entry: OutboxRecord, index: number, contact?: ContactRecord): Promise<Step> {
    const legs = entry.legs.map((l, i) => (i === index ? { ...l, envelopes: [], done: true } : l));
    const ops: StoreOp[] = [legs.every((l) => l.done) ? del(key) : put(key, { ...entry, legs } satisfies OutboxRecord)];
    if (contact !== undefined) ops.push(put(keys.contact(contact.username), contact));
    await this.core.store.batch(ops);
    return { kind: 'next' };
  }

  /** Inside the queue: records the answer to a POST. */
  private async finish(key: string, step: Extract<Step, { kind: 'post' }>, outcome: SendOutcome, staleExhausted: boolean): Promise<void> {
    const { store } = this.core;
    const entry = await readJson<OutboxRecord>(store, key);
    const leg = entry?.legs[step.leg];
    if (entry === undefined || leg === undefined || leg.done || leg.target !== step.target) return;
    const sync = leg.syncTo !== undefined;
    const message = await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));

    if (outcome.kind === 'ok') {
      const account = await requireSignedIn(store);
      const legs: OutboxLeg[] = entry.legs.map((l, i) => (i === step.leg ? { ...l, envelopes: [], done: true } : l));
      const ops: StoreOp[] = [];
      let sent = false;
      if (!sync) {
        // Whether the account has another device is settled by the sync leg itself (spec §4.7, own devices).
        legs.push({ target: account.username, syncTo: entry.to, version: 0, envelopes: [], done: false });
        if (message !== undefined && message.status !== 'sent') {
          ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'sent', reason: null } satisfies MessageRecord));
          sent = true;
        }
      }
      ops.push(legs.every((l) => l.done) ? del(key) : put(key, { ...entry, legs, reason: null } satisfies OutboxRecord));
      await store.batch(ops);
      if (sent) this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'sent' });
      return;
    }
    if (sync && (outcome.kind === 'not_found' || outcome.kind === 'rejected')) {
      await this.dropLeg(key, entry, step.leg);
      return;
    }
    if (outcome.kind === 'stale' && staleExhausted && !sync && message !== undefined) {
      await this.waitWith(key, entry, message, 'stale_device_list', step.target);
    }
    // Anything else (network, server, rate limit, ...) leaves the entry as it is.
  }
}

/** The account's other deliverable devices, from the own-username contact cache. */
function others(contact: ContactRecord, self: number): number[] {
  return contact.deviceIds.filter((id) => id !== self);
}

function contactOps(stored: ContactRecord | undefined, contact: ContactRecord): StoreOp[] {
  return stored !== undefined && JSON.stringify(stored) === JSON.stringify(contact) ? [] : [put(keys.contact(contact.username), contact)];
}
