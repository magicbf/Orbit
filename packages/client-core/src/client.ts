import { initCrypto } from '@orbit/crypto';
import * as account from './account';
import { Api } from './api';
import { systemClock } from './clock';
import { uploadBackup } from './backup';
import { Connection, upkeep } from './connection';
import type { Core } from './core';
import { OrbitError } from './errors';
import { Emitter } from './emitter';
import { approveLink, listDevices, publishList, removeDevice } from './devices';
import { conversationsOf, messagesOf, type Conversation } from './history';
import { safetyCodeOf, setVerified } from './verify';
import { acceptIdentity, acceptOptions, identityName, identityStatus, rejectIdentity, resumeAccepted } from './identity';
import { LinkSession } from './link';
import { acceptRequest, blockContact, blockedNames, deleteRequest, listRequests, unblockContact } from './requests';
import { ensureProfileKey } from './profile';
import { backupState, checkBackup, enableBackup, newRecoveryCode, recoverBegin, recoverFinish, restore } from './recovery';
import { discardMessage, enqueueMessage, Outbox, retryMessage, validatePhotoSend, validateSend } from './outbox';
import { PhotoDownloads, readPhoto, resumePhotos, retryPhoto } from './photos';
import { markRead } from './receipts';
import { sendTyping } from './typing';
import { getSettings, setSettings } from './settings';
import { SerialQueue } from './serial-queue';
import { TIMING } from './constants';
import { keys, loadAccount, readJson, requireSignedIn, type AwaitingIdentityRecord, type PendingSignupRecord } from './state';
import type { ClientEvents, Clock, DeviceListing, IdentityStatus, Message, PhotoMessageRef, Store, Transport } from './types';

export interface ClientOptions {
  store: Store;
  transport: Transport;
  clock?: Clock;
}

export interface AccountStatus {
  state: 'signed_out' | 'pending_signup' | 'signed_in' | 'awaiting_identity';
  username?: string;
  deviceId?: number;
}

export interface OrbitClient {
  /** Loads libsodium and checks the stored state; no network. */
  init(): Promise<void>;
  account: {
    signUpBegin(a: { username: string; password: string }): Promise<{ recoveryCode: string; totp: { secret: string; otpauthUri: string } }>;
    signUpConfirm(a: { password: string; code: string }): Promise<void>;
    login(a: { username: string; password: string; code: string }): Promise<void>;
    /**
     * Recovery R1, awaiting state only (`invalid_state` otherwise): restores the identity and trusted contacts from
     * the encrypted backup with the recovery code and finishes sign-in. Other devices stay signed in. A malformed or
     * wrong code is `invalid_recovery_code` (checked locally, so no server counter moves); a backup that does not match
     * the account's signed list is `bad_response`.
     */
    restore(a: { recoveryCode: string }): Promise<void>;
    /**
     * Recovery R2 (password or authenticator lost), step 1: on an empty store or a signed-out account of the same
     * username (`identity_required` for another account, `invalid_state` when signed in or awaiting). Returns the new
     * authenticator enrolment. A wrong or malformed code is `invalid_recovery_code`. Everything it learns stays in
     * memory; a second call replaces it.
     */
    recoverBegin(a: { username: string; recoveryCode: string }): Promise<{ totp: { secret: string; otpauthUri: string } }>;
    /**
     * Recovery R2, step 2 (`invalid_state` without a begun recovery): sets the new password with a code from the new
     * authenticator, publishes a list holding only this device (the others are signed out) and signs in. A refused
     * code (`invalid_credentials`) keeps the begun recovery for a retry. Any other failure after the request was sent
     * (lost reply, bad answer, failed write) ends it: the code may be spent, so the next finish is `invalid_state` and
     * the caller starts again at `recoverBegin` (the recovery code stays valid and issues a fresh authenticator).
     */
    recoverFinish(a: { password: string; code: string }): Promise<void>;
    /** Signed in only: keeps the backup key of `recoveryCode` (`invalid_recovery_code` if it does not open the backup) and marks the backup pending. */
    enableBackup(a: { recoveryCode: string }): Promise<void>;
    /**
     * Signed in only: replaces the recovery code. Re-keys the backup under a new code and sends the new backup key to
     * the account's other devices (never shown as a message). The old code stops working. Returns the new code once;
     * it is not stored. A wrong password is `invalid_credentials`. When this device's stored backup key no longer
     * opens the server's backup, the new backup is built from this device's contacts alone: contacts held only in the
     * old server copy are lost (other own devices merge theirs back once they receive the new key).
     */
    newRecoveryCode(a: { password: string }): Promise<{ recoveryCode: string }>;
    /** `on`, or `off` because this device has no backup key or the stored one no longer opens the backup (as last learned; no network). */
    backupState(): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }>;
    /**
     * Like `backupState`, but reads the server's backup and tries the stored key on it, so a key outdated by another
     * device's new recovery code shows at once. A server failure (offline) falls back to the stored state; a replayed
     * older backup is `bad_response`.
     */
    checkBackup(): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }>;
    /**
     * Stops, removes this device from the account and signs out locally (`wipe` also empties the store). Always signs
     * out locally. `server` is true when the device is gone on the server (the DELETE succeeded or met 401) and any
     * list publish it needed succeeded or met 401; false when the server was not reached (a failed device is removed
     * by the next login, or by the server's sweep).
     */
    logout(o?: { wipe?: boolean }): Promise<{ server: boolean }>;
    status(): Promise<AccountStatus>;
  };
  /**
   * Finishes open login steps, tops the prekeys up, then connects and keeps the connection (reconnecting with
   * backoff) until `stop()`, a sign-out or a takeover by another instance of this device (`replaced`). Rejects with
   * `not_signed_in` without an account, and with the server's code when a setup step is refused (a network failure
   * is not a refusal: the step is retried once connected). Idempotent while running.
   */
  start(): Promise<void>;
  /**
   * Closes the socket, cancels every timer and waits for the work in progress. Once it resolves this client sends
   * no request and emits no event until the next `start()`. Idempotent. `logout` stops first.
   */
  stop(): Promise<void>;
  /**
   * Queues a text message to `username` (normalised; not the account's own) and returns its id at once; delivery
   * follows in the background (`sent` events). Text is 1 to 8 000 UTF-16 units, well formed. Rejects with
   * `invalid_request` (before any request) or `not_signed_in`.
   */
  send(username: string, text: string): Promise<{ id: string }>;
  /**
   * Queues a photo (a JPEG, already redrawn, `width` and `height` 1 to 2048) with an optional caption (0 to 8 000
   * units) and returns its id at once; the message is stored with `photo.state: 'ready'`, and the outbox encrypts and
   * uploads the photo, then sends it. Rejects with `invalid_request` (nothing stored) for a bad size, or one whose
   * encrypted form exceeds the blob limit, or `not_signed_in`.
   */
  sendPhoto(username: string, photo: { bytes: Uint8Array; width: number; height: number }, caption: string): Promise<{ id: string }>;
  /**
   * The plain JPEG kept for a photo message, or `null` when there is none (not ready). A `Message` fits; the id alone
   * is not enough, as it is chosen by the sender.
   */
  photo(ref: PhotoMessageRef): Promise<Uint8Array | null>;
  /** A photo that is `failed` gets 3 fresh download tries. `invalid_state` for any other message or an unknown one. */
  retryPhoto(ref: PhotoMessageRef): Promise<void>;
  /**
   * Tells a trusted contact that the user is typing: one ephemeral signal, at most one per 5 000 ms per conversation, only
   * when a session with every listed device exists. Never rejects for a send failure; does nothing when typing is off.
   */
  typing(username: string): Promise<void>;
  /** Marks the incoming messages of a conversation up to `upTo` as read: a receipt to the contact (when on and trusted) and a sync to the own devices. */
  markRead(username: string, upTo: { id: string; at: number }): Promise<void>;
  /**
   * Puts a `failed` outgoing message back to `queued` (a `sent` event reports it) and delivers it again at once,
   * re-sending its stored envelopes (unless a `429` pause of the outbox is still running, which delays it). Rejects with `invalid_state` for a message in any other state or an unknown id.
   */
  retry(id: string): Promise<void>;
  /**
   * Deletes a `queued` or `failed` outgoing message, its outbox entry and its stored envelopes; emits nothing. A
   * request already in flight may still deliver it. Rejects with `invalid_state` for a `sent` message or an unknown id.
   */
  discard(id: string): Promise<void>;
  /** Local history: conversations with at least one message, newest first. */
  conversations(): Promise<Conversation[]>;
  /** Local history of one conversation, ascending; `before` is a `Message.cursor`, `limit` 1 to 500 (default 50). */
  messages(username: string, o?: { before?: string; limit?: number }): Promise<Message[]>;
  /**
   * Identity pinning (spec §4.8). Usernames are normalised (`invalid_request` otherwise).
   * - `status`: `unpinned` before a key is known; `trusted` with the pinned key; `changed` with the pinned key and the
   *   new one (`newIdentityKey`, the last key seen that differs from the pin); `held` counts the envelopes kept while
   *   `changed` (from any key but the pinned one). A local read.
   * - `identityChanged` is emitted each time `newIdentityKey` takes a new value: on the change from `trusted` and
   *   again whenever yet another key replaces the one on offer (anyone can claim a username).
   * - `accept`: pins `newIdentityKey`, deletes the sessions with the old one, stores the held envelopes through the
   *   normal receive path (an envelope from yet another key is held again) and lets queued messages go. Messages
   *   already `failed` stay so until `retry`. Pass `expectedKey` (the `newIdentityKey` the user confirmed) so that a
   *   key that replaced it meanwhile is not pinned: a mismatch is `invalid_state` and changes nothing. A `trusted`
   *   contact that still has held envelopes (an accept interrupted before its replay finished) only resumes the
   *   replay (`expectedKey`, if given, must then be the pinned key).
   * - `reject`: deletes the held envelopes and fails every queued message to that user (reason `identity_changed`);
   *   the contact stays `changed`, so new messages wait and new envelopes from the new key are held again.
   * `accept` rejects with `invalid_state` for an unknown contact or a `trusted` one with nothing held, `reject`
   * unless the contact is `changed`; both with `invalid_request` for a bad username or option and `not_signed_in`.
   */
  identity: {
    status(username: string): Promise<IdentityStatus>;
    accept(username: string, o?: { expectedKey?: string }): Promise<void>;
    reject(username: string): Promise<void>;
  };
  /**
   * Message requests (spec 6.7): first messages from names that are not contacts, held until a decision.
   * - `list`: open requests with at least one message, newest first (a request that only sent a profile key is not shown).
   * - `accept`: the sender becomes a trusted contact (its messages become a conversation) and our profile key is queued
   *   to it; `requestChanged` is emitted. Sending to a request accepts it first.
   * - `delete`: forgets the request, its sessions and messages; a later message is a new request.
   * `accept` and `delete` reject with `invalid_state` unless `username` is an open request, `invalid_request` for a bad name.
   */
  requests: {
    list(): Promise<{ username: string; count: number; last: Message | null }[]>;
    accept(username: string): Promise<void>;
    delete(username: string): Promise<void>;
  };
  /**
   * - `block`: a request, trusted or changed contact (or a name with no record) is kept as its pin only, with its sessions,
   *   messages, held envelopes, queued sends and profile key deleted; then our profile key is rotated, so that the
   *   blocked name cannot keep sending sealed. Blocked names are dropped on receive. `invalid_request` for the own name.
   * - `unblock`: deletes the record of a blocked name (`invalid_state` for any other).
   * - `blocked`: the blocked usernames.
   * - `safetyCode`: the 60-digit safety number of this account and `username` for the pinned key (`digits`, the same on
   *   both sides), its form in 12 groups of 5 (`formatted`), the QR payload from this side (`qr`) and the pinned
   *   identity key they were computed for (`identityKey`, public); `invalid_state` without a pin.
   * - `verify` / `unverify`: the user compared safety codes (or no longer says so) with a trusted contact; anything
   *   else is `invalid_state`. Pass `expectedKey` (the `identityKey` of the code that was compared) to `verify`, so that a
   *   key that was pinned meanwhile is not marked: a mismatch is `invalid_state` and changes nothing. Accepting a changed key clears the verification.
   * Every accept, delete, block, unblock, verify and unverify is also sent to this account's other devices, which
   * apply it when it names the key they hold (or hold nothing of that name). All reject with `invalid_request` for a bad name.
   */
  contacts: {
    block(username: string): Promise<void>;
    unblock(username: string): Promise<void>;
    blocked(): Promise<string[]>;
    safetyCode(username: string): Promise<{ digits: string; formatted: string; qr: Uint8Array; identityKey: string }>;
    verify(username: string, o?: { expectedKey?: string }): Promise<void>;
    unverify(username: string): Promise<void>;
  };
  /**
   * The privacy switches (both on until changed). `set` stores the change, sends it to this account's other devices,
   * marks the backup pending and emits `settingsChanged` (also emitted when another device's change is applied).
   */
  settings: {
    get(): Promise<{ readReceipts: boolean; typing: boolean }>;
    set(patch: Partial<{ readReceipts: boolean; typing: boolean }>): Promise<void>;
  };
  /**
   * The account's own device list (the low-level operations plan 06 builds on). Every list read is verified with the
   * account's identity key (`bad_response` otherwise); all reject with `not_signed_in` without a session.
   * - `list`: the server's device rows (`self` marks this device) and its list.
   * - `publishList`: publishes `deviceIds` (1 to 64 distinct ids, `invalid_request` otherwise) at the server's version
   *   plus one, up to 3 attempts on `stale_device_list`; an id that is no device of the account is `unknown_device`.
   * - `remove`: another device only (this one, or a malformed id, is `invalid_request`): publishes the list without
   *   it, deletes it on the server (which signs it out), then forgets the local sessions with it. Idempotent: an id
   *   neither listed nor a device counts as already removed and resolves. A failure leaves the local state untouched.
   * - `approveLink`: linking, approver side. Takes the code the new browser shows (any case, spaces and dashes
   *   allowed), finds the one open request it matches and posts the identity, backup key and trusted contacts sealed
   *   for it; resolves with the new device's id. A wrong code, no match or an ambiguous match is `link_not_found`;
   *   `not_signed_in` / `invalid_state` when this device is not signed in and set up. Publishes no list.
   */
  devices: {
    list(): Promise<DeviceListing>;
    publishList(deviceIds: number[]): Promise<void>;
    remove(deviceId: number): Promise<void>;
    approveLink(code: string): Promise<{ deviceId: number }>;
  };
  /**
   * Linking, new-device side: a browser that signed in without the identity (`awaiting_identity`) gets it from an
   * approving device. The code and key live in memory only.
   * - `request`: posts a link request and returns the code to show (`XXXX-XXXX-XXXX`); a second call replaces the
   *   first. `invalid_state` outside the awaiting state.
   * - `poll`: `waiting` until the approver's bundle exists; then opens and checks it (`bad_response` for anything
   *   that fails, with nothing stored) and finishes sign-in (`linked`). `invalid_state` without a request.
   * - `cancel`: forgets the code and key.
   */
  link: {
    request(): Promise<{ code: string }>;
    poll(): Promise<'waiting' | 'linked'>;
    cancel(): void;
  };
  on<K extends keyof ClientEvents>(name: K, fn: (e: ClientEvents[K]) => void): () => void;
}

export function createClientInternals(o: ClientOptions): { client: OrbitClient; core: Core; outbox: Outbox } {
  const { store, transport } = o;
  /** login or logout calls not yet settled: a 401 they meet is theirs to handle, not a revocation. */
  let accountCalls = 0;
  let signOutScheduled = false;

  /** A token-bearing request answered 401: the token was revoked. Called synchronously, maybe inside a queue job. */
  const onUnauthorized = (): void => {
    if (accountCalls > 0 || signOutScheduled) return;
    signOutScheduled = true;
    void core.queue
      .run(async () => {
        // A login or logout started meanwhile owns the outcome; the run still ends (the token is gone).
        if (accountCalls > 0) {
          void halt();
          return;
        }
        const a = await loadAccount(store);
        if (a === undefined ? (await store.get(keys.awaitingIdentity)) === undefined : a.token === null) return;
        await signedOut();
      })
      .catch(() => {})
      .finally(() => {
        signOutScheduled = false;
      });
  };

  const api = new Api(
    transport,
    async () =>
      (await loadAccount(store))?.token ?? (await readJson<AwaitingIdentityRecord>(store, keys.awaitingIdentity))?.token ?? null,
    onUnauthorized,
  );
  const core: Core = {
    store,
    transport,
    api,
    clock: o.clock ?? systemClock,
    events: new Emitter<ClientEvents>(),
    queue: new SerialQueue(),
    photos: undefined as unknown as PhotoDownloads,
  };
  core.photos = new PhotoDownloads(core);
  const outbox = new Outbox(core);
  const linking = new LinkSession();

  // ---- backup upload -----------------------------------------------------------------------

  let cancelBackupTimer: (() => void) | null = null;
  const stopBackupTimer = (): void => {
    cancelBackupTimer?.();
    cancelBackupTimer = null;
  };
  /** Inside the queue: uploads a pending backup. A failure leaves it pending for the next change or start. */
  const flushBackup = async (): Promise<void> => {
    const a = await loadAccount(store);
    if (a === undefined || a.backupKey === undefined || a.backupDirty !== true || a.token === null) return;
    try {
      await uploadBackup(core);
    } catch {
      // Still dirty: the next change or the next start() tries again.
    }
  };
  core.backupTimerArmed = () => cancelBackupTimer !== null;
  core.backupChanged = () => {
    // Only while the client runs; start() flushes what was pending before.
    if (run === null) return;
    stopBackupTimer();
    cancelBackupTimer = core.clock.setTimeout(() => {
      cancelBackupTimer = null;
      if (run === null) return;
      void core.queue.run(flushBackup).catch(() => {});
    }, TIMING.backupDebounceMs);
  };

  /** Every state-changing call runs after libsodium is ready, one at a time. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> =>
    core.queue.run(async () => {
      await initCrypto();
      return fn();
    });

  const accountCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    accountCalls += 1;
    try {
      return await fn();
    } finally {
      accountCalls -= 1;
    }
  };

  // ---- start / stop ------------------------------------------------------------------------

  interface Run {
    started: Promise<void>;
    connection: Connection | null;
    cancelled: boolean;
  }
  let run: Run | null = null;
  let stopping: Promise<void> = Promise.resolve();

  const hooks = {
    onSignedOut: () => {
      // 4001 or 4002: the server ended this device's session. The connection has stopped itself; the run ends with
      // it even when a login or logout call owns the outcome, so that a later `start()` begins again.
      if (accountCalls > 0) {
        void halt();
        return;
      }
      onUnauthorized();
    },
    onReplaced: () => {
      // Stopped first, so a `start()` from the handler connects again.
      void halt();
      core.events.emit('replaced', {});
    },
    // A live socket refutes a stored network failure: those entries go now (spec §4.9).
    onOnline: () => {
      outbox.online();
      // A registration or rotation that failed (offline start) is tried again on every connection, then the key is shared.
      void core.queue
        .run(async () => {
          await initCrypto();
          await ensureProfileKey(core);
        })
        .then(() => outbox.wake())
        .catch(() => {});
    },
  };

  const start = (): Promise<void> => {
    if (run !== null) return run.started;
    const r: Run = { started: Promise.resolve(), connection: null, cancelled: false };
    run = r;
    const previous = stopping;
    r.started = (async () => {
      await previous;
      await serial(async () => {
        if ((await loadAccount(store)) === undefined && (await store.get(keys.awaitingIdentity)) !== undefined) {
          throw new OrbitError('invalid_state');
        }
        await requireSignedIn(store);
        await upkeep(core, true);
        await resumeAccepted(core);
        await resumePhotos(core);
        await ensureProfileKey(core);
        await flushBackup();
      });
      if (r.cancelled) return;
      // Entries left from before (a restart, a re-login) go out now.
      outbox.start();
      outbox.wake();
      r.connection = new Connection(core, hooks);
      r.connection.start();
    })();
    r.started.catch(() => {
      if (run === r) run = null;
    });
    return r.started;
  };

  /**
   * Stops the current run. Everything that stops the connection happens synchronously, so this may be called inside
   * a queue job (which must not await the result).
   */
  const halt = (): Promise<void> => {
    const r = run;
    run = null;
    stopBackupTimer();
    if (r !== null) {
      r.cancelled = true;
      void r.connection?.stop();
    }
    void outbox.stop();
    const previous = stopping;
    stopping = (async () => {
      await previous;
      if (r !== null) await r.started.catch(() => {});
      await outbox.stop();
      await core.queue.idle();
    })();
    return stopping;
  };

  /** Inside the queue: forget the session locally, stop, report. Exactly once per revoked token. */
  const signedOut = async (): Promise<void> => {
    await account.localSignOut(core);
    void halt();
    core.events.emit('signedOut', {});
  };

  const client: OrbitClient = {
    async init() {
      await initCrypto();
      await loadAccount(store);
      await readJson<PendingSignupRecord>(store, keys.pendingSignup);
    },
    account: {
      signUpBegin: (a) => serial(() => account.signUpBegin(core, a)),
      signUpConfirm: (a) => serial(() => account.signUpConfirm(core, a)),
      login: (a) => accountCall(() => serial(() => account.login(core, a))),
      restore: (a) => accountCall(() => serial(() => restore(core, a))),
      recoverBegin: (a) => accountCall(() => serial(() => recoverBegin(core, a))),
      recoverFinish: (a) => accountCall(() => serial(() => recoverFinish(core, a))),
      enableBackup: (a) => serial(() => enableBackup(core, a)),
      backupState: () => serial(() => backupState(core)),
      checkBackup: () => serial(() => checkBackup(core)),
      // A wrong password is a `401 invalid_credentials`, which must not be taken for a revoked token (`accountCall`).
      newRecoveryCode: async (a) => {
        const r = await accountCall(() => serial(() => newRecoveryCode(core, a)));
        outbox.wake();
        return r;
      },
      logout: (opts) =>
        accountCall(async () => {
          linking.cancel();
          await halt();
          return serial(() => account.logout(core, opts));
        }),
      status: () => account.accountStatus(core),
    },
    start,
    stop: halt,
    send: async (username, text) => {
      const v = validateSend(username, text);
      const sent = await serial(() => enqueueMessage(core, v.to, v.text));
      outbox.wake();
      return sent;
    },
    sendPhoto: async (username, photo, caption) => {
      const v = validatePhotoSend(username, photo, caption);
      const sent = await serial(() => enqueueMessage(core, v.to, v.caption, v.photo));
      outbox.wake();
      return sent;
    },
    photo: (ref) => readPhoto(store, ref),
    retryPhoto: (ref) => serial(() => retryPhoto(core, ref)),
    typing: (username) => sendTyping(core, username, serial),
    markRead: async (username, upTo) => {
      try {
        await serial(() => markRead(core, username, upTo));
      } finally {
        outbox.wake();
      }
    },
    retry: async (id) => {
      await serial(() => retryMessage(core, id));
      outbox.wake();
    },
    discard: (id) => serial(() => discardMessage(core, id)),
    conversations: () => conversationsOf(store),
    messages: async (username, o) => messagesOf(store, identityName(username), o),
    identity: {
      status: async (username) => identityStatus(store, identityName(username)),
      accept: async (username, o) => {
        const u = identityName(username);
        const { expectedKey } = acceptOptions(o);
        try {
          await serial(() => acceptIdentity(core, u, expectedKey));
        } finally {
          // Whatever part of the accept was written, the outbox looks again.
          outbox.wake();
        }
      },
      reject: async (username) => {
        const u = identityName(username);
        await serial(() => rejectIdentity(core, u));
      },
    },
    requests: {
      list: () => serial(() => listRequests(core)),
      accept: async (username) => {
        const u = identityName(username);
        try {
          await serial(() => acceptRequest(core, u));
        } finally {
          outbox.wake();
        }
      },
      delete: async (username) => {
        const u = identityName(username);
        try {
          await serial(() => deleteRequest(core, u));
        } finally {
          outbox.wake();
        }
      },
    },
    settings: {
      get: () => serial(() => getSettings(core)),
      set: async (patch) => {
        try {
          await serial(() => setSettings(core, patch));
        } finally {
          outbox.wake();
        }
      },
    },
    contacts: {
      block: async (username) => {
        const u = identityName(username);
        try {
          await serial(() => blockContact(core, u));
        } finally {
          outbox.wake();
        }
      },
      unblock: async (username) => {
        const u = identityName(username);
        try {
          await serial(() => unblockContact(core, u));
        } finally {
          outbox.wake();
        }
      },
      blocked: () => serial(() => blockedNames(core)),
      safetyCode: async (username) => {
        const u = identityName(username);
        await initCrypto();
        return serial(() => safetyCodeOf(core, u));
      },
      verify: async (username, o) => {
        const u = identityName(username);
        const { expectedKey } = acceptOptions(o);
        try {
          await serial(() => setVerified(core, u, true, expectedKey));
        } finally {
          outbox.wake();
        }
      },
      unverify: async (username) => {
        const u = identityName(username);
        try {
          await serial(() => setVerified(core, u, false));
        } finally {
          outbox.wake();
        }
      },
    },
    devices: {
      list: async () => {
        await initCrypto();
        return listDevices(core);
      },
      publishList: (deviceIds) => serial(() => publishList(core, deviceIds)),
      remove: async (deviceId) => {
        try {
          await serial(() => removeDevice(core, deviceId));
        } finally {
          // The cached own device set may have changed: a sync copy waiting on it goes again.
          outbox.wake();
        }
      },
      approveLink: (code) => serial(() => approveLink(core, code)),
    },
    link: {
      request: () => serial(() => linking.request(core)),
      poll: () => serial(() => linking.poll(core)),
      cancel: () => linking.cancel(),
    },
    on: (name, fn) => core.events.on(name, fn),
  };
  return { client, core, outbox };
}

export function createClient(o: ClientOptions): OrbitClient {
  return createClientInternals(o).client;
}
