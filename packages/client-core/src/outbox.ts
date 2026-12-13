import {
  createInitiatorSession,
  encryptAttachment,
  deriveDeliveryToken,
  fromBase64Url,
  initCrypto,
  randomBytes,
  sealSender,
  sessionEncrypt,
  toBase64Url,
  type Bytes,
  type PreKeyBundle,
} from '@orbit/crypto';
import { encodeContent, normalizeUsername, type DevicesResponse, type PhotoRef, type SendMessagesRequest } from '@orbit/protocol';
import { readOwnList } from './account';
import { backupDirtyOps } from './backup';
import type { SendOutcome } from './api';
import { TIMING } from './constants';
import type { Core } from './core';
import { OrbitError } from './errors';
import { nextMessageAt } from './history';
import { verifyPinnedBundle } from './identity';
import { photoValue, releaseRequestPhotos, REUPLOAD_AFTER_MS, validatePhoto } from './photos';
import { storedIdentity } from './prekeys';
import { currentSettings } from './settings';
import { canShareProfileKey, queueProfileKey } from './profile';
import { acceptedRecord } from './requests';
import { queueContactState } from './verify';
import {
  del,
  keys,
  listJson,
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
import type { Store, StoreOp } from './types';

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

/** The recipient, the caption (possibly empty) and the photo, or `invalid_request`; stores nothing. */
export function validatePhotoSend(
  username: unknown,
  photo: unknown,
  caption: unknown,
): { to: string; photo: { bytes: Uint8Array; width: number; height: number }; caption: string } {
  const to = normalizeUsername(username);
  if (to === null) throw new OrbitError('invalid_request');
  if (typeof caption !== 'string' || caption.length > TIMING.maxTextUnits || !isWellFormed(caption)) throw new OrbitError('invalid_request');
  return { to, photo: validatePhoto(photo), caption };
}

/**
 * Writes a new outgoing message (`queued`), its outbox entry and the contact in one batch. Runs inside `core.queue`.
 * The caller wakes the outbox afterwards.
 */
export async function enqueueMessage(
  core: Core,
  to: string,
  text: string,
  photo?: { bytes: Uint8Array; width: number; height: number },
): Promise<{ id: string }> {
  const { store } = core;
  const account = await requireSignedIn(store);
  if (to === account.username) throw new OrbitError('invalid_request');
  let contact = (await readJson<ContactRecord>(store, keys.contact(to))) ?? newContact(to);
  // Nothing is sent to a blocked name; sending to a request accepts it first.
  if (contact.state === 'blocked') throw new OrbitError('invalid_state');
  const accepting = contact.state === 'request';
  if (accepting) contact = acceptedRecord(contact, core.clock.now());
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const at = nextMessageAt(contact, core.clock.now());
  const message: MessageRecord = { v: 1, id, conversation: to, direction: 'out', body: text, at, status: 'queued', reason: null };
  if (photo !== undefined) message.photo = { width: photo.width, height: photo.height, state: 'ready' };
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to,
    ...(photo !== undefined ? { photo: { width: photo.width, height: photo.height } } : {}),
    legs: [{ target: to, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  const ops: StoreOp[] = [put(keys.message(to, at, id), message), put(keys.outbox(at, id), entry)];
  // The plain JPEG stays on the device for the bubble; it is encrypted only when it is uploaded.
  if (photo !== undefined) ops.push({ type: 'put', key: keys.photo(to, 'out', id), value: photoValue(photo.bytes) });
  // The first message to someone who does not hold our profile key yet is preceded by it (spec 6.5), once its token is
  // registered; before that the key is held back and queued when the registration succeeds (`ensureProfileKey`).
  const shareKey = contact.profileKeySent !== true && canShareProfileKey(account);
  if (shareKey) queueProfileKey(core, to, ops, at - 1);
  ops.push(put(keys.contact(to), { ...contact, lastMessage: { at, id }, ...(shareKey ? { profileKeySent: true } : {}) } satisfies ContactRecord));
  if (accepting) {
    ops.push(...(await backupDirtyOps(core)));
    await queueContactState(core, account, to, contact.identityKey, 'trusted', false, ops);
  }
  // Replying accepts the request, so the photos that waited for the decision are fetched now.
  const released = accepting ? await releaseRequestPhotos(core, to) : undefined;
  if (released !== undefined) ops.push(...released.ops);
  await store.batch(ops);
  if (accepting) core.events.emit('requestChanged', { username: to });
  released?.started();
  return { id };
}

/**
 * The write that queues the delivery of this account's backup key to its other devices: one entry of kind `backup_key`
 * addressed to the own username, whose only leg is the own-device sync leg. It has no message and no conversation.
 * The key itself is not stored in the entry; it is read from the account record when the envelopes are made. The caller
 * puts the op in a batch and wakes the outbox.
 */
export function backupKeyEntryOp(core: Core, account: AccountRecord): StoreOp {
  const id = toBase64Url(randomBytes(CONTENT_ID_BYTES));
  const at = core.clock.now();
  const entry: OutboxRecord = {
    v: 1,
    id,
    at,
    to: account.username,
    kind: 'backup_key',
    legs: [{ target: account.username, syncTo: account.username, version: 0, envelopes: [], done: false }],
    attempts: 0,
    nextAttemptAt: at,
    reason: null,
    staleStreak: 0,
  };
  return put(keys.outbox(at, id), entry);
}

// ---- the loop ----------------------------------------------------------------------------

/** Main legs (to the recipient) go in a first round over the outbox, own-device copies in a second. */
type Phase = 'main' | 'sync';
const PHASES: readonly Phase[] = ['main', 'sync'];

/** What the next step for one entry is, decided inside the queue. */
type Step =
  /** The entry is finished, gone, failed or has nothing for this phase; it holds nothing back. */
  | { kind: 'gone' }
  /** A leg finished without a request (dropped): look at the entry again. */
  | { kind: 'next' }
  /** Nothing more for this entry now; later entries for `target` must wait too. */
  | { kind: 'wait'; target: string }
  | { kind: 'fetch'; target: string; route: Route }
  /** The own device list is needed to know whether a sync copy goes anywhere. */
  | { kind: 'devices'; target: string }
  /** The photo of this entry is to be encrypted and uploaded before its first send. */
  | { kind: 'upload'; target: string }
  | { kind: 'post'; target: string; leg: number; sync: boolean; request: SendMessagesRequest; route: Route };

/** How a leg's requests go: with the session token, or sealed (the contact's delivery token only). */
type Route = { kind: 'auth' } | { kind: 'sealed'; token: Bytes };
const AUTH: Route = { kind: 'auth' };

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

/** The retry delay after `attempts` failed attempts in a row: 5 s, doubling, at most 5 minutes (spec §4.7). */
export function retryDelay(attempts: number): number {
  const n = Math.max(1, attempts);
  // 2^7 · 5 s is past the cap already; a larger exponent only risks overflow.
  return Math.min(TIMING.outboxRetryBaseMs * 2 ** Math.min(n - 1, 16), TIMING.outboxRetryMaxMs);
}

/** A failed `GET` (bundle or own device list) in the terms of a POST answer, for the same transitions. */
function fetchOutcome(e: unknown): SendOutcome {
  const code = e instanceof OrbitError ? e.code : 'network';
  switch (code) {
    case 'network':
      return { kind: 'network' };
    case 'unknown_recipient':
      return { kind: 'not_found' };
    case 'rate_limited':
      return { kind: 'rate_limited', retryAfterSeconds: (e as OrbitError).retryAfterSeconds ?? 1 };
    case 'busy':
      return { kind: 'busy' };
    case 'invalid_credentials':
      // A 401: the api has already reported it (`onUnauthorized`).
      return { kind: 'unauthorized' };
    default:
      // A 5xx, an unreadable or unverifiable answer, a local token read failure: all transient.
      return { kind: 'server' };
  }
}

/** The reason a `queued` message shows after a transient failure. */
const TRANSIENT_REASON: Partial<Record<SendOutcome['kind'], string>> = {
  network: 'network',
  server: 'server',
  busy: 'busy',
  rate_limited: 'rate_limited',
  queue_full: 'queue_full',
  stale: 'stale_device_list',
};

/**
 * Delivers the outbox (spec §4.5, §4.7). Entries go in `at` order, and an entry never overtakes an earlier one to the
 * same target. Each pass first takes every entry's main leg as far as it goes, then the own-device copies, so a burst
 * of messages does not wait behind extra own-device round trips. Encryption and network are separate: envelopes are
 * encrypted on in-memory session copies and stored together with the advanced sessions in one batch, and only then
 * POSTed; a retry re-sends the stored bytes. Store work runs in `core.queue`; network requests run outside it.
 *
 * A transient failure (network, `5xx`, `busy`, `429`, `queue_full`, three `409`s, no devices) keeps the message
 * `queued` and delays its entry (`attempts`, `nextAttemptAt`); one clock timer wakes the loop for the earliest delayed
 * entry. A plain `wake()` skips delayed entries; `online()` (the connection is up) ends the delays of network
 * failures. A `429` also pauses the whole loop for its `Retry-After`. A refusal (`404`, other `4xx`) makes the message
 * `failed` until `retryMessage`; a failed entry holds nothing back.
 */
export class Outbox {
  private running = false;
  private loop: Promise<void> | null = null;
  private rerun = false;
  /** Cancels the retry timer; null when none is set. */
  private cancelTimer: (() => void) | null = null;
  /** The earliest time something delayed in the current pass becomes due. */
  private earliest: number | null = null;
  /** The current pass ends early (a `429` or a `401`). */
  private halted = false;
  /** No request before this time (the server's `Retry-After`). In memory: each entry's own delay is stored. */
  private pausedUntil = 0;

  constructor(private readonly core: Core) {}

  /** Allows the loop to run; the caller wakes it, which re-arms the timer from the stored delays. */
  start(): void {
    this.running = true;
  }

  /** No further request is started and the timer is cancelled; resolves when the loop in progress has finished. */
  stop(): Promise<void> {
    this.running = false;
    this.rerun = false;
    this.disarm();
    return this.loop ?? Promise.resolve();
  }

  /**
   * Runs the loop now (entries still delayed stay delayed); a call while it runs makes it go round once more. No-op
   * while stopped.
   */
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

  /**
   * The connection is up: entries delayed by a network failure become due now (their `attempts` stay, so the backoff
   * keeps growing if they fail again), then the loop runs. Other delays and a `429` pause stand. No-op while stopped;
   * never rejects.
   */
  online(): void {
    if (!this.running) return;
    const { clock, queue, store } = this.core;
    void queue
      .run(async () => {
        const now = clock.now();
        const ops: StoreOp[] = [];
        for (const { key, value } of await listJson<OutboxRecord>(store, keys.outboxPrefix)) {
          if (value.reason === 'network' && value.attempts > 0 && value.nextAttemptAt > now) {
            ops.push(put(key, { ...value, nextAttemptAt: now } satisfies OutboxRecord));
          }
        }
        if (ops.length > 0) await store.batch(ops);
      })
      .catch(() => {
        // A store failure: the stored delays stand and the timer still fires.
      })
      .finally(() => this.wake());
  }

  private async drain(): Promise<void> {
    let unauthorized = false;
    do {
      this.rerun = false;
      this.earliest = null;
      this.halted = false;
      try {
        unauthorized = await this.pass();
      } catch {
        // A store failure: everything stays as it was and the timer tries again.
        this.retrySoon();
      }
    } while (this.rerun && this.running && !unauthorized);
    if (unauthorized) {
      // The session is over (the client's sign-out handling stops the loop); nothing is scheduled.
      this.rerun = false;
      this.disarm();
      return;
    }
    if (this.running) this.arm();
  }

  /** One round over the outbox; true when the server answered 401. */
  private async pass(): Promise<boolean> {
    const { clock, queue, store } = this.core;
    if (clock.now() < this.pausedUntil) {
      this.note(this.pausedUntil);
      return false;
    }
    for (const phase of PHASES) {
      const entries = await queue.run(() => store.list(keys.outboxPrefix));
      const blocked = new Set<string>();
      for (const { key } of entries) {
        if (!this.running) return false;
        const r = await this.deliver(key, blocked, phase);
        if (r === 'unauthorized') return true;
        if (this.halted) return false;
      }
    }
    return false;
  }

  /** The timer must fire no later than `at`. */
  private note(at: number): void {
    if (this.earliest === null || at < this.earliest) this.earliest = at;
  }

  /** Something could not even be recorded: look again after the base delay. */
  private retrySoon(): void {
    this.note(this.core.clock.now() + TIMING.outboxRetryBaseMs);
  }

  private arm(): void {
    this.disarm();
    const at = this.earliest;
    if (at === null) return;
    const cancel = this.core.clock.setTimeout(
      () => {
        if (this.cancelTimer !== cancel) return;
        this.cancelTimer = null;
        this.wake();
      },
      Math.max(0, at - this.core.clock.now()),
    );
    this.cancelTimer = cancel;
  }

  private disarm(): void {
    const cancel = this.cancelTimer;
    this.cancelTimer = null;
    cancel?.();
  }

  private due(entry: OutboxRecord): boolean {
    return entry.attempts === 0 || entry.nextAttemptAt <= this.core.clock.now();
  }

  /**
   * Takes one entry's leg for `phase` as far as it goes now. Throws when the entry could not even be read or the
   * account is no longer signed in (the pass then stops, so no later entry overtakes it).
   */
  private async deliver(key: string, blocked: Set<string>, phase: Phase): Promise<'unauthorized' | undefined> {
    const { api, queue } = this.core;
    let input: Input = {};
    let stale = 0;
    let target: string | undefined;
    // A sealed answer of bad_delivery_token ends sealed attempts for the rest of this step.
    let authOnly = false;
    for (let n = 0; n < MAX_STEPS; n++) {
      if (!this.running) return undefined;
      const current = input;
      input = {};
      const step = await queue.run(() => this.prepare(key, blocked, current, phase, authOnly));
      if (step.kind !== 'gone' && step.kind !== 'next') target = step.target;
      // Stopped meanwhile: no request starts (stored envelopes are sent by the next run).
      if (!this.running && (step.kind === 'fetch' || step.kind === 'devices' || step.kind === 'post')) return undefined;
      switch (step.kind) {
        case 'gone':
          return undefined;
        case 'next':
          continue;
        case 'wait':
          blocked.add(step.target);
          return undefined;
        case 'fetch':
          try {
            const got = step.route.kind === 'sealed' ? await api.sealedBundle(step.target, step.route.token) : await api.bundle(step.target);
            if ('kind' in got) {
              if (got.kind === 'bad_delivery_token' && step.route.kind === 'sealed') {
                await this.tokenRefused(step.target);
                authOnly = true;
                continue;
              }
              return this.failed(key, step.target, blocked, got.kind === 'rejected' ? got : { kind: 'server' });
            }
            input = { bundle: got };
          } catch (e) {
            return this.failed(key, step.target, blocked, fetchOutcome(e));
          }
          continue;
        case 'devices':
          try {
            input = { devices: await api.devices() };
          } catch (e) {
            return this.failed(key, step.target, blocked, fetchOutcome(e));
          }
          continue;
        case 'upload': {
          const uploaded = await this.upload(key, step.target);
          if (uploaded === 'ok') continue;
          if (uploaded === 'failed') return undefined;
          // A rate limit on the upload backs off this entry only; texts and receipts keep going.
          return this.failed(key, step.target, blocked, uploaded, true);
        }
        case 'post': {
          const outcome =
            step.route.kind === 'sealed' ? await api.sealedSend(step.target, step.route.token, step.request) : await api.send(step.target, step.request);
          if (outcome.kind === 'bad_delivery_token') {
            // The stored envelopes do not depend on the route: the same step goes on the authenticated route.
            await this.tokenRefused(step.target);
            authOnly = true;
            continue;
          }
          if (outcome.kind === 'stale' && stale + 1 < TIMING.staleRetries) {
            stale += 1;
            input = { refetch: true };
            continue;
          }
          const dropped = step.sync && (outcome.kind === 'not_found' || outcome.kind === 'rejected');
          if (outcome.kind === 'ok' || dropped) {
            try {
              await queue.run(() => (outcome.kind === 'ok' ? this.finish(key, step) : this.setback(key, step.target, outcome)));
            } catch {
              // The outcome is not recorded; the retry sends the same stored envelopes again.
              blocked.add(step.target);
              this.retrySoon();
              return undefined;
            }
            // Delivered, or a refused sync leg was dropped: go on with the entry.
            continue;
          }
          return this.failed(key, step.target, blocked, outcome);
        }
      }
    }
    if (target !== undefined) blocked.add(target);
    this.retrySoon();
    return undefined;
  }

  /**
   * Encrypts the stored photo of an entry, uploads it and records `ref` and `uploadedAt` on the entry in one batch.
   * 'ok': recorded; 'failed': the message failed for good (`too_large` or `invalid_request`); else the outcome to back off on.
   */
  private async upload(key: string, target: string): Promise<'ok' | 'failed' | SendOutcome> {
    const { api, queue, store } = this.core;
    let entry: OutboxRecord | undefined;
    let plain: string | undefined;
    try {
      ({ entry, plain } = await queue.run(async () => {
        const e = await readJson<OutboxRecord>(store, key);
        return { entry: e, plain: e === undefined ? undefined : await store.get(keys.photo(e.to, 'out', e.id)) };
      }));
    } catch {
      return { kind: 'server' };
    }
    if (entry?.photo === undefined) return 'ok';
    if (plain === undefined) {
      // The bytes are gone (the message was discarded meanwhile): nothing to send.
      return { kind: 'rejected' } as SendOutcome;
    }
    const { width, height } = entry.photo;
    let blob: string;
    let ref: PhotoRef;
    try {
      await initCrypto();
      const sealed = encryptAttachment(fromBase64Url(plain));
      blob = await api.uploadBlob(sealed.ciphertext);
      ref = { blob, key: toBase64Url(sealed.key), digest: toBase64Url(sealed.digest), size: sealed.ciphertext.length, width, height };
    } catch (e) {
      // A refused upload (too large, or not a valid request) fails the message for good (spec 5.3).
      if (e instanceof OrbitError && (e.code === 'too_large' || e.code === 'invalid_request')) {
        const reason = e.code;
        try {
          await queue.run(() => this.failUpload(key, reason));
        } catch {
          this.retrySoon();
        }
        return 'failed';
      }
      return fetchOutcome(e);
    }
    try {
      await queue.run(async () => {
        const now = await readJson<OutboxRecord>(store, key);
        // The entry went meanwhile (discarded): the blob is left to expire.
        if (now?.photo === undefined) return;
        // Stored envelopes (of any leg still to go) carry the old pointer: they are made again with the new one.
        const legs = now.legs.map((l) => (l.done ? l : { ...l, envelopes: [] }));
        await store.batch([put(key, { ...now, legs, photo: { ...now.photo, ref, uploadedAt: this.core.clock.now() }, attempts: 0, nextAttemptAt: this.core.clock.now(), reason: null } satisfies OutboxRecord)]);
      });
    } catch {
      // Not recorded: the next attempt uploads again.
      return { kind: 'server' };
    }
    return 'ok';
  }

  /** Inside the queue: the message of `key` becomes `failed` with `reason` (kept, so that the user can discard it). */
  private async failUpload(key: string, reason: 'too_large' | 'invalid_request'): Promise<void> {
    const { store } = this.core;
    const entry = await readJson<OutboxRecord>(store, key);
    if (entry === undefined) return;
    const message = await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
    if (message === undefined || message.status === 'read') return;
    await store.batch([
      put(key, { ...entry, reason } satisfies OutboxRecord),
      put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'failed', reason } satisfies MessageRecord),
    ]);
    this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'failed', reason });
  }

  /**
   * A sealed request was refused for its delivery token: the contact's profile key is deleted (it no longer opens
   * his door). Nothing else is dropped.
   */
  private async tokenRefused(target: string): Promise<void> {
    const { queue, store } = this.core;
    try {
      await queue.run(async () => {
        const contact = await readJson<ContactRecord>(store, keys.contact(target));
        if (contact?.profileKey === undefined) return;
        const { profileKey: _gone, ...rest } = contact;
        await store.batch([put(keys.contact(target), rest satisfies ContactRecord)]);
      });
    } catch {
      // Not recorded: this attempt still goes authenticated, and a later one finds the refusal again.
    }
  }

  /**
   * Records a failed request for the entry's current leg (to `target`). A transient failure blocks `target` for the
   * rest of the pass; a refusal (the message becomes `failed`) holds nothing back. A `429` pauses the loop and raises
   * `rateLimited`; a `401` ends the loop.
   */
  private async failed(key: string, target: string, blocked: Set<string>, outcome: SendOutcome, entryOnly = false): Promise<'unauthorized' | undefined> {
    if (outcome.kind !== 'not_found' && outcome.kind !== 'rejected') blocked.add(target);
    if (outcome.kind === 'unauthorized') {
      // The entry stays as it is; the client signs out (`onUnauthorized`).
      this.halted = true;
      return 'unauthorized';
    }
    try {
      await this.core.queue.run(() => this.setback(key, target, outcome));
    } catch {
      this.retrySoon();
    }
    if (outcome.kind === 'rate_limited' && !entryOnly) {
      const until = this.core.clock.now() + outcome.retryAfterSeconds * 1000;
      this.pausedUntil = Math.max(this.pausedUntil, until);
      this.note(this.pausedUntil);
      this.halted = true;
      this.core.events.emit('rateLimited', { retryAfterSeconds: outcome.retryAfterSeconds });
    }
    return undefined;
  }

  /** Inside the queue: decides the next step and, before a POST, stores the envelopes it needs. */
  private async prepare(key: string, blocked: Set<string>, input: Input, phase: Phase, authOnly: boolean): Promise<Step> {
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
    // A backup_key or profile_key entry has no message.
    const message = messageless(entry) ? undefined : await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
    if (message === undefined && !messageless(entry)) {
      // The message is gone (`discardMessage` deletes both together); its entry has nothing left to send.
      await store.batch([del(key)]);
      return { kind: 'gone' };
    }
    const sync = leg.syncTo !== undefined;
    // The other round takes this leg.
    if (sync !== (phase === 'sync')) return { kind: 'gone' };
    // A failed message waits for the user and holds no later message back (a ruling of plan 04, task 12).
    if (message?.status === 'failed') return { kind: 'gone' };
    // Nothing goes to a contact whose identity changed until the user decides (spec §4.8); every message to it says so.
    if (!sync && message !== undefined && (await readJson<ContactRecord>(store, keys.contact(target)))?.state === 'changed') {
      return this.waitWith(key, entry, message, 'identity_changed', target);
    }
    if (blocked.has(target)) return { kind: 'wait', target };
    if (!this.due(entry)) {
      this.note(entry.nextAttemptAt);
      return { kind: 'wait', target };
    }
    // The photo goes up before the first send, and again when its upload is too old (envelopes made with the old
    // pointer are dropped when the new one is recorded).
    if (entry.photo !== undefined) {
      const { ref, uploadedAt } = entry.photo;
      const stale = uploadedAt !== undefined && this.core.clock.now() - uploadedAt > REUPLOAD_AFTER_MS;
      if ((ref === undefined && !sync) || stale) return { kind: 'upload', target };
    }
    try {
      return await this.prepareLeg(account, key, entry, index, leg, message, input, authOnly);
    } catch {
      // A bad bundle, a damaged session or a failed write: this entry waits like after a server error.
      try {
        return await this.reschedule(key, entry, sync ? undefined : message, 'server', target);
      } catch {
        this.retrySoon();
        return { kind: 'wait', target };
      }
    }
  }

  private async prepareLeg(
    account: AccountRecord & { deviceId: number },
    key: string,
    entry: OutboxRecord,
    index: number,
    leg: OutboxLeg,
    message: MessageRecord | undefined,
    input: Input,
    authOnly: boolean,
  ): Promise<Step> {
    const { store } = this.core;
    const target = leg.target;
    const sync = leg.syncTo !== undefined;
    const self = account.deviceId;
    // No key to send (it was cleared since the entry was queued): nothing goes anywhere.
    if (entry.kind === 'backup_key' && account.backupKey === undefined) return this.dropLeg(key, entry, index);
    if (entry.kind === 'profile_key' && account.profileKey === undefined) return this.dropLeg(key, entry, index);
    if (entry.kind === 'contact_state' && entry.contactState === undefined) return this.dropLeg(key, entry, index);
    if (entry.kind === 'settings' && entry.settings === undefined) return this.dropLeg(key, entry, index);
    if (entry.kind === 'read' && entry.read === undefined) return this.dropLeg(key, entry, index);
    const ours = storedIdentity(account.identityPrivateKey);
    const stored = await readJson<ContactRecord>(store, keys.contact(target));
    let contact = stored ?? newContact(target);
    // A receipt toward a contact goes only while receipts are on and the contact is trusted and pinned, as when it was
    // queued; a switch turned off (or a contact blocked or changed) since then drops it unsent. The own sync is exempt.
    if (entry.kind === 'read' && !sync && (!currentSettings(account).readReceipts || stored?.state !== 'trusted' || stored.identityKey === null)) {
      return this.dropLeg(key, entry, index);
    }
    const route = routeFor(stored, sync, authOnly);

    // The own account's key is known; a contact's is the pin (absent before the first bundle).
    const pinned: Bytes | undefined = sync
      ? ours.signing.publicKey
      : contact.identityKey === null
        ? undefined
        : fromBase64Url(contact.identityKey);

    const bundles = new Map<number, PreKeyBundle>();
    if (input.bundle !== undefined) {
      // For the own name another key is `bad_response` (the entry waits like after a server error).
      const verdict = verifyPinnedBundle(target, pinned, contact.listVersion, input.bundle, sync);
      if (verdict.kind === 'changed') {
        // Reported whenever the key on offer changes, as on the receive path.
        const changedKey = toBase64Url(verdict.identityKey);
        const report = contact.state !== 'changed' || contact.changedKey !== changedKey;
        contact = { ...contact, state: 'changed', changedKey, updatedAt: this.core.clock.now() };
        return this.waitWith(key, entry, message, 'identity_changed', target, [put(keys.contact(target), contact)], () => {
          if (report) this.core.events.emit('identityChanged', { username: target });
        });
      }
      contact = {
        ...contact,
        identityKey: contact.identityKey ?? toBase64Url(verdict.identityKey),
        ...(contact.identityKey === null ? { updatedAt: this.core.clock.now() } : {}),
        listVersion: verdict.list.version,
        deviceIds: verdict.devices.map((d) => d.deviceId),
      };
      for (const d of verdict.devices) bundles.set(d.deviceId, d.bundle);
    } else if (sync && leg.envelopes.length === 0 && others(contact, self).length === 0) {
      // Whether the account has another device is learnt from the own list, which costs no bundle fetch.
      if (input.devices === undefined) return { kind: 'devices', target };
      const list = await readOwnList(this.core, account, ours, input.devices);
      if (list.ids.every((id) => id === self)) return this.dropLeg(key, entry, index);
      return { kind: 'fetch', target, route };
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
        return { kind: 'fetch', target, route };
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
      // The recipient may add a device at any time: look again after the backoff.
      return this.reschedule(key, entry, message, 'no_devices', target, 0, [...contactOps(stored, contact), ...(await this.pinOps(sync, stored, contact))]);
    }

    const recipientKey = sync ? ours.signing.publicKey : fromBase64Url(contact.identityKey as string);
    const envelopes = [...kept];
    const ops: StoreOp[] = [];
    if (need.length > 0) {
      const plaintext =
        entry.kind === 'backup_key'
          ? encodeContent({ id: entry.id, t: entry.at, kind: 'backup_key', key: account.backupKey as string })
          : entry.kind === 'profile_key'
            ? encodeContent({ id: entry.id, t: entry.at, kind: 'profile_key', key: account.profileKey as string })
            : entry.kind === 'contact_state'
              ? encodeContent({ id: entry.id, t: entry.at, kind: 'contact_state', ...(entry.contactState as NonNullable<OutboxRecord['contactState']>) })
              : entry.kind === 'read'
                ? encodeContent({
                    id: entry.id,
                    t: entry.read?.upToAt ?? entry.at,
                    kind: 'read',
                    ids: (entry.read as NonNullable<OutboxRecord['read']>).ids,
                    ...(entry.read?.conversation !== undefined ? { conversation: entry.read.conversation } : {}),
                  })
              : entry.kind === 'settings'
                ? encodeContent({ id: entry.id, t: entry.at, kind: 'settings', ...(entry.settings as NonNullable<OutboxRecord['settings']>) })
                : encodeContent({
                id: entry.id,
                t: entry.at,
                kind: 'text',
                body: (message as MessageRecord).body,
                ...(entry.photo?.ref !== undefined ? { photo: entry.photo.ref } : {}),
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
    ops.push(...contactOps(stored, contact), ...(await this.pinOps(sync, stored, contact)));
    if (JSON.stringify(nextEntry) !== JSON.stringify(entry)) ops.push(put(key, nextEntry));
    // Sessions, contact and envelopes together: a ratchet step is never taken without its envelope being kept.
    if (ops.length > 0) await store.batch(ops);
    return {
      kind: 'post',
      target,
      leg: index,
      sync,
      route,
      request: { deviceListVersion: nextLeg.version, messages: envelopes.map((e) => ({ ...e })) },
    };
  }

  /**
   * The message stays `queued` with `reason` and no timer (it waits for the user); written and reported only when it
   * changes.
   */
  private async waitWith(
    key: string,
    entry: OutboxRecord,
    message: MessageRecord | undefined,
    reason: string,
    target: string,
    extra: StoreOp[] = [],
    after: () => void = () => {},
  ): Promise<Step> {
    const ops = [...extra];
    const changed = message !== undefined && message.status !== 'read' && message.reason !== reason;
    if (changed) ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, reason } satisfies MessageRecord));
    if (entry.reason !== reason) ops.push(put(key, { ...entry, reason } satisfies OutboxRecord));
    if (ops.length > 0) await this.core.store.batch(ops);
    after();
    if (changed) this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'queued', reason });
    return { kind: 'wait', target };
  }

  /**
   * A transient failure: one more attempt counted and the entry delayed by `retryDelay` (at least `minDelayMs`). The
   * message (absent for a sync leg, whose message is already `sent`) stays or becomes `queued` with `reason`.
   */
  private async reschedule(
    key: string,
    entry: OutboxRecord,
    message: MessageRecord | undefined,
    reason: string,
    target: string,
    minDelayMs = 0,
    extra: StoreOp[] = [],
  ): Promise<Step> {
    const attempts = entry.attempts + 1;
    const nextAttemptAt = this.core.clock.now() + Math.max(retryDelay(attempts), minDelayMs);
    const ops: StoreOp[] = [...extra, put(key, { ...entry, attempts, nextAttemptAt, reason } satisfies OutboxRecord)];
    const changed = message !== undefined && message.status !== 'read' && (message.status !== 'queued' || message.reason !== reason);
    if (changed) ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'queued', reason } satisfies MessageRecord));
    await this.core.store.batch(ops);
    this.note(nextAttemptAt);
    if (changed) this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'queued', reason });
    return { kind: 'wait', target };
  }

  /** The backup becomes pending when a contact's pin is set (never for the own account's record). */
  private async pinOps(sync: boolean, stored: ContactRecord | undefined, contact: ContactRecord): Promise<StoreOp[]> {
    if (sync || contact.identityKey === null || stored?.identityKey === contact.identityKey) return [];
    return backupDirtyOps(this.core);
  }

  /** A sync leg with nowhere to go (or refused) is dropped; the entry goes when no leg is left. */
  private async dropLeg(key: string, entry: OutboxRecord, index: number, contact?: ContactRecord): Promise<Step> {
    const legs = entry.legs.map((l, i) => (i === index ? { ...l, envelopes: [], done: true } : l));
    const ops: StoreOp[] = [legs.every((l) => l.done) ? del(key) : put(key, { ...entry, legs } satisfies OutboxRecord)];
    if (contact !== undefined) ops.push(put(keys.contact(contact.username), contact));
    await this.core.store.batch(ops);
    return { kind: 'next' };
  }

  /** Inside the queue: records a delivered leg. A main leg makes the message `sent` and adds the sync leg. */
  private async finish(key: string, step: Extract<Step, { kind: 'post' }>): Promise<void> {
    const { store } = this.core;
    const entry = await readJson<OutboxRecord>(store, key);
    const leg = entry?.legs[step.leg];
    if (entry === undefined || leg === undefined || leg.done || leg.target !== step.target) return;
    const sync = leg.syncTo !== undefined;
    const message = await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
    const account = await requireSignedIn(store);
    const legs: OutboxLeg[] = entry.legs.map((l, i) => (i === step.leg ? { ...l, envelopes: [], done: true } : l));
    const ops: StoreOp[] = [];
    let sent = false;
    // A profile_key goes to its recipient only: no copy for the own devices.
    if (!sync && entry.kind !== 'profile_key' && entry.kind !== 'read') {
      // Whether the account has another device is settled by the sync leg itself (spec §4.7, own devices).
      legs.push({ target: account.username, syncTo: entry.to, version: 0, envelopes: [], done: false });
      if (message !== undefined && message.status !== 'sent' && message.status !== 'read') {
        ops.push(put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'sent', reason: null } satisfies MessageRecord));
        sent = true;
      }
    }
    // A success resets the backoff.
    const next: OutboxRecord = { ...entry, legs, attempts: 0, nextAttemptAt: this.core.clock.now(), reason: null };
    ops.push(legs.every((l) => l.done) ? del(key) : put(key, next));
    await store.batch(ops);
    if (sent) this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'sent' });
  }

  /** Inside the queue: the state transition for a failed request on the entry's current leg (spec §4.7). */
  private async setback(key: string, target: string, outcome: SendOutcome): Promise<void> {
    const { store } = this.core;
    const entry = await readJson<OutboxRecord>(store, key);
    if (entry === undefined) return;
    const index = entry.legs.findIndex((l) => !l.done);
    const leg = entry.legs[index];
    if (leg === undefined || leg.target !== target) return;
    const sync = leg.syncTo !== undefined;
    const message = messageless(entry) ? undefined : await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
    if (message === undefined && !messageless(entry)) return;
    if (outcome.kind === 'not_found' || outcome.kind === 'rejected') {
      // A sync copy, or an entry without a message (nothing to mark failed), is dropped.
      if (sync || message === undefined || message.status === 'read') {
        await this.dropLeg(key, entry, index);
        return;
      }
      const reason = outcome.kind === 'not_found' ? 'unknown_recipient' : 'rejected';
      // Kept with its stored envelopes, so that `retryMessage` can send them again.
      await store.batch([
        put(key, { ...entry, reason } satisfies OutboxRecord),
        put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'failed', reason } satisfies MessageRecord),
      ]);
      this.core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'failed', reason });
      return;
    }
    const reason = TRANSIENT_REASON[outcome.kind];
    if (reason === undefined) return;
    const minDelay =
      outcome.kind === 'rate_limited'
        ? outcome.retryAfterSeconds * 1000
        : outcome.kind === 'queue_full'
          ? TIMING.queueFullMinWaitMs
          : 0;
    await this.reschedule(key, entry, sync ? undefined : message, reason, target, minDelay);
  }
}

// ---- retry and discard (inside `core.queue`) ---------------------------------------------

/** The outbox entry and message of an outgoing message that is not yet delivered, or `invalid_state`. */
async function pending(store: Store, id: unknown): Promise<{ key: string; entry: OutboxRecord; message: MessageRecord }> {
  if (typeof id !== 'string') throw new OrbitError('invalid_request');
  const found = (await listJson<OutboxRecord>(store, keys.outboxPrefix)).find((e) => e.value.id === id);
  if (found === undefined) throw new OrbitError('invalid_state');
  const entry = found.value;
  const message = await readJson<MessageRecord>(store, keys.message(entry.to, entry.at, entry.id));
  if (message === undefined || message.direction !== 'out' || message.status === 'sent' || message.status === 'read') throw new OrbitError('invalid_state');
  return { key: found.key, entry, message };
}

/** A `failed` message back to `queued` with no delay; anything else is `invalid_state`. The caller wakes the outbox. */
export async function retryMessage(core: Core, id: string): Promise<void> {
  const { key, entry, message } = await pending(core.store, id);
  if (message.status !== 'failed') throw new OrbitError('invalid_state');
  await core.store.batch([
    put(key, { ...entry, attempts: 0, nextAttemptAt: core.clock.now(), reason: null } satisfies OutboxRecord),
    put(keys.message(entry.to, entry.at, entry.id), { ...message, status: 'queued', reason: null } satisfies MessageRecord),
  ]);
  core.events.emit('sent', { id: entry.id, conversation: entry.to, status: 'queued' });
}

/**
 * Deletes a `queued` or `failed` message with its outbox entry (and so its stored envelopes) in one batch; the
 * conversation's last message falls back to the one before. A `sent` or unknown id is `invalid_state`. Emits nothing.
 */
export async function discardMessage(core: Core, id: string): Promise<void> {
  const { store } = core;
  const { key, entry } = await pending(store, id);
  const messageKey = keys.message(entry.to, entry.at, entry.id);
  const ops: StoreOp[] = [del(messageKey), del(key), del(keys.photo(entry.to, 'out', entry.id))];
  const contact = await readJson<ContactRecord>(store, keys.contact(entry.to));
  if (contact !== undefined && contact.lastMessage?.id === entry.id) {
    const rest = (await listJson<MessageRecord>(store, keys.messagePrefix(entry.to))).filter((e) => e.key !== messageKey);
    const last = rest.at(-1)?.value;
    ops.push(put(keys.contact(entry.to), { ...contact, lastMessage: last === undefined ? null : { at: last.at, id: last.id } } satisfies ContactRecord));
  }
  await store.batch(ops);
}

/** Entries that carry no message record: their content is made from the account when the envelopes are. */
function messageless(entry: OutboxRecord): boolean {
  return entry.kind === 'backup_key' || entry.kind === 'profile_key' || entry.kind === 'contact_state' || entry.kind === 'settings' || entry.kind === 'read';
}

/**
 * Sealed when the contact record holds the contact's profile key; otherwise (or while a refused sealed attempt is
 * being retried) authenticated. Own-device sync legs stay authenticated: a sealed send names no sender, so the server
 * requires an envelope for every device of the target, the sending device included.
 */
function routeFor(contact: ContactRecord | undefined, sync: boolean, authOnly: boolean): Route {
  const key = contact?.profileKey;
  if (authOnly || sync || key === undefined) return AUTH;
  return { kind: 'sealed', token: deriveDeliveryToken(fromBase64Url(key)) };
}

/** The account's other deliverable devices, from the own-username contact cache. */
function others(contact: ContactRecord, self: number): number[] {
  return contact.deviceIds.filter((id) => id !== self);
}

function contactOps(stored: ContactRecord | undefined, contact: ContactRecord): StoreOp[] {
  return stored !== undefined && JSON.stringify(stored) === JSON.stringify(contact) ? [] : [put(keys.contact(contact.username), contact)];
}
