import {
  OrbitError,
  TIMING,
  type AccountStatus,
  type ClientEvents,
  type Conversation,
  type DeviceListing,
  type IdentityStatus,
  type Message,
  type OrbitClient,
  type OrbitErrorCode,
  type PhotoMessageRef,
} from '@orbit/client-core';
import { normalizeUsername } from '@orbit/protocol';

// An in-memory `OrbitClient` for unit and component tests. It keeps the observable behaviour of
// `packages/client-core` (README "API", "Identity changes", "Events", "Errors"): the same validation order and error
// codes, the same events with the same payloads, and the same silences (no event on `send` or `discard`). Each place
// that mirrors a subtle rule cites the client-core source it comes from. Task 15 checks it against the real client.

/** A recorded call: the method path (`account.login`, `identity.accept`, `send`, ...) and its arguments. */
export interface FakeCall {
  method: string;
  args: unknown[];
}

export type FakeMethod =
  | 'init'
  | 'account.signUpBegin'
  | 'account.signUpConfirm'
  | 'account.login'
  | 'account.logout'
  | 'account.status'
  | 'account.restore'
  | 'account.recoverBegin'
  | 'account.recoverFinish'
  | 'account.enableBackup'
  | 'account.backupState'
  | 'account.checkBackup'
  | 'account.newRecoveryCode'
  | 'start'
  | 'stop'
  | 'send'
  | 'markRead'
  | 'typing'
  | 'sendPhoto'
  | 'photo'
  | 'retryPhoto'
  | 'retry'
  | 'discard'
  | 'conversations'
  | 'messages'
  | 'identity.status'
  | 'identity.accept'
  | 'identity.reject'
  | 'contacts.safetyCode'
  | 'contacts.verify'
  | 'contacts.unverify'
  | 'requests.list'
  | 'requests.accept'
  | 'requests.delete'
  | 'contacts.block'
  | 'contacts.unblock'
  | 'contacts.blocked'
  | 'devices.list'
  | 'devices.publishList'
  | 'devices.remove'
  | 'devices.approveLink'
  | 'link.request'
  | 'link.poll'
  | 'link.cancel';

/** One scripted answer of `link.poll`: `waiting`, `linked` (signs in), or a rejection (`linkedThenFail`: signed in first). */
export type LinkPollOutcome = 'waiting' | 'linked' | { fail: OrbitErrorCode } | { linkedThenFail: OrbitErrorCode };

/** One scripted answer of `devices.approveLink`. */
export type ApproveLinkOutcome = { deviceId: number } | { fail: OrbitErrorCode };

type BackupState = Awaited<ReturnType<OrbitClient['account']['backupState']>>;

export interface FakeClientOptions {
  /** The account held in the store (with `state`). Omitted: an empty store. */
  username?: string;
  /**
   * `signed_in` (default when `username` is given), `signed_out` (identity kept), `pending_signup`, or
   * `awaiting_identity` (signed in on this device, the identity still to come from a link or the recovery code).
   */
  state?: AccountStatus['state'];
  /** The clock of message times. Default: 10 December 2026 12:00 UTC, one second later at each reading. */
  now?: () => number;
  /** Deliver queued messages by itself while started (default false: tests call `deliver`). */
  autoDeliver?: boolean;
  /** Report `connecting` then `online` on `start()` (default true). */
  autoConnect?: boolean;
}

interface Held {
  id: string;
  key: string;
  body: string;
}

interface Contact {
  identityKey: string | null;
  state: 'trusted' | 'changed';
  changedKey: string | null;
  held: Held[];
  /** The pinned key that was verified (verify.ts `verifiedKey`); only counts while it is still the pinned key. */
  verifiedKey?: string | null;
}

/** verify.ts `isVerified`. */
function isVerifiedContact(c: Contact): boolean {
  return c.verifiedKey != null && c.verifiedKey === c.identityKey;
}

/** A deterministic 60-digit safety number for a name (groups of five, 12 groups). */
function fakeSafetyDigits(username: string): string {
  let h = 7;
  let out = '';
  for (let i = 0; out.length < 60; i += 1) {
    h = (h * 31 + (username.charCodeAt(i % username.length) || 1) + i) % 1000003;
    out += String(h % 100000).padStart(5, '0');
  }
  return out.slice(0, 60);
}

interface Account {
  username: string;
  /** null once signed out: the identity stays (client-core `logout` without `wipe`). */
  deviceId: number | null;
  /** Signed in without the identity: only `link` and `restore` work (client-core `awaiting_identity`). */
  awaiting?: boolean;
}

const DEFAULT_RECOVERY_CODE = 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R';
const DEFAULT_LINK_CODE = 'ABCD-EFGH-JKMN';

/** The recovery and link code normalisation of client-core: uppercase, no whitespace or dashes, `O`→`0`, `I` and `L`→`1`. */
function normalizeCode(s: string): string {
  return s.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

/** Reasons that end a message as `failed`; every other reason keeps it `queued` (client-core README, "Errors"). */
const FAILED_REASONS = new Set(['unknown_recipient', 'rejected', 'identity_changed']);
const IDENTITY_CHANGED = 'identity_changed';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const START = Date.UTC(2026, 11, 10, 12, 0, 0);

function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A deterministic 32-byte identity key (unpadded base64url) for tests; different `n`, different key. */
export function fakeIdentityKey(n: number): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (n * 131 + i * 7 + 1) & 0xff;
  bytes[0] = n & 0xff;
  bytes[1] = (n >> 8) & 0xff;
  return base64Url(bytes);
}

/** client-core `keys.photo`: the bytes of a photo belong to its chat and direction. */
function photoKey(m: PhotoMessageRef): string {
  return `${m.conversation}/${m.direction}/${m.id}`;
}

/** client-core `keys.message`: fixed-width time, then the id; string order is time order. */
function cursorOf(at: number, id: string): string {
  return `${String(at).padStart(15, '0')}-${id}`;
}

/** client-core outbox.ts `isWellFormed`. */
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

function nameOrInvalid(username: unknown): string {
  const u = normalizeUsername(username);
  if (u === null) throw new OrbitError('invalid_request');
  return u;
}

function withReason(m: Message, status: Message['status'], reason: string | undefined): Message {
  const { reason: _old, ...rest } = m;
  return reason === undefined ? { ...rest, status } : { ...rest, status, reason };
}

export class FakeClient implements OrbitClient {
  /** Every call, in order, with its arguments (return values, such as a recovery code, are not recorded). */
  readonly calls: FakeCall[] = [];

  private readonly listeners = new Map<keyof ClientEvents, ((e: never) => void)[]>();
  private readonly failures = new Map<FakeMethod, OrbitError[]>();
  private readonly now: () => number;
  private readonly autoDeliver: boolean;
  private readonly autoConnect: boolean;

  private stored: Account | null = null;
  private pending: { username: string; password: string } | null = null;
  /** The "server": passwords of the accounts that exist. */
  private readonly passwords = new Map<string, string>();
  private devicesOnServer: { id: number; createdAt: number }[] = [];
  private deviceList: { version: number; deviceIds: number[] } | null = null;

  private known = new Map<string, Contact>();
  /** Open message requests: per name, the messages waiting for a decision, ascending by cursor (not in `history`). */
  private requestBox = new Map<string, Message[]>();
  private blockedNames = new Set<string>();
  /** Per conversation, ascending by cursor. */
  private history = new Map<string, Message[]>();
  private seen = new Set<string>();
  /** The plain JPEG of each photo message. */
  private photoBytes = new Map<string, Uint8Array>();
  private seq = 0;
  private keySeq = 1000;
  private running = false;
  private connection: ClientEvents['connection']['state'] = 'offline';
  private nextSendReason: string | null = null;
  private loginSetupFailure: OrbitError | null = null;

  private recoveryCode = DEFAULT_RECOVERY_CODE;
  private backup: BackupState = { state: 'on' };
  private newCode = 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA';
  private logoutServer = true;
  private recovering: { username: string } | null = null;
  private linkCode = DEFAULT_LINK_CODE;
  private linkCodes: string[] = [];
  private checked: BackupState | null = null;
  /** A link request is open (`request` without `poll` having linked, and without `cancel`). */
  private linkOpen = false;
  private pollScript: LinkPollOutcome[] = [];
  private approveScript: ApproveLinkOutcome[] = [];

  constructor(o: FakeClientOptions = {}) {
    let t = START;
    this.now = o.now ?? (() => (t += 1000));
    this.autoDeliver = o.autoDeliver ?? false;
    this.autoConnect = o.autoConnect ?? true;
    if (o.username !== undefined) {
      const username = nameOrInvalid(o.username);
      const state = o.state ?? 'signed_in';
      if (state === 'pending_signup') {
        this.pending = { username, password: 'password' };
      } else {
        this.passwords.set(username, 'password');
        this.stored = { username, deviceId: state === 'signed_in' ? 1 : state === 'awaiting_identity' ? 2 : null };
        if (state === 'awaiting_identity') this.stored.awaiting = true;
        if (state === 'signed_in') {
          this.devicesOnServer = [{ id: 1, createdAt: START }];
          this.deviceList = { version: 1, deviceIds: [1] };
        } else if (state === 'awaiting_identity') {
          // Another device holds the account; this one is not on the signed list until it is linked.
          this.devicesOnServer = [
            { id: 1, createdAt: START },
            { id: 2, createdAt: START },
          ];
          this.deviceList = { version: 1, deviceIds: [1] };
        }
      }
    }
  }

  // ---- test controls -----------------------------------------------------------------------

  /** The next call of `method` rejects with `code` (one rejection per call; queue several by calling again). */
  failNext(method: FakeMethod, code: OrbitErrorCode, retryAfterSeconds?: number): void {
    const list = this.failures.get(method) ?? [];
    list.push(new OrbitError(code, retryAfterSeconds));
    this.failures.set(method, list);
  }

  /**
   * The next `login` stores the device and its token, then rejects with `code`: client-core's `login` stores the token
   * before `completeSetup` (the key upload, the device list), so a network error there leaves the account signed in
   * (`account.status()` says `signed_in`) and a second `login` is refused with `invalid_state`.
   */
  failNextLoginAfterToken(code: OrbitErrorCode): void {
    this.loginSetupFailure = new OrbitError(code);
  }

  /** The codes `link.request` shows, one per call; the last one repeats (default `ABCD-EFGH-JKMN`). */
  scriptLinkCode(...codes: [string, ...string[]]): void {
    this.linkCodes = [...codes];
    this.linkCode = codes[0];
  }

  /** The answers of the next `link.poll` calls, in order; after them it answers `waiting`. Replaces earlier ones. */
  scriptLinkPoll(...outcomes: LinkPollOutcome[]): void {
    this.pollScript = [...outcomes];
  }

  /** The answers of the next `devices.approveLink` calls, in order; after them it rejects `link_not_found`. */
  scriptApproveLink(...outcomes: ApproveLinkOutcome[]): void {
    this.approveScript = [...outcomes];
  }

  /** The recovery code that `restore`, `recoverBegin` and `enableBackup` accept (default `ORBT-7K2M-QX4P-9WND-3HVA-LC8R`). */
  scriptRecoveryCode(code: string): void {
    this.recoveryCode = code;
  }

  /** What `backupState` reports until `enableBackup` succeeds (default on). */
  scriptBackup(state: BackupState): void {
    this.backup = state;
  }

  /** What `checkBackup` learns from the server: the backup state from then on (as client-core stores it). */
  scriptCheckBackup(state: BackupState): void {
    this.checked = state;
  }

  /** The code the next `newRecoveryCode` returns (and from then on the valid one). */
  scriptNewRecoveryCode(code: string): void {
    this.newCode = code;
  }

  /** Whether the next `logout` reaches the server (its `server` result; default true). */
  scriptLogoutServer(reached: boolean): void {
    this.logoutServer = reached;
  }

  /**
   * The next `send` (while started) ends with `reason` right after it resolves: `failed` for `unknown_recipient`,
   * `rejected` or `identity_changed`, otherwise still `queued` with that reason (a transient wait), with the `sent`
   * event client-core emits for it (outbox.ts `setback`, `reschedule`).
   */
  failNextSend(reason: string): void {
    this.nextSendReason = reason;
  }

  /**
   * The server accepted queued messages (all, or the one with `id`): each becomes `sent` with a `sent` event
   * (outbox.ts `finish`). Messages waiting on a changed identity stay queued.
   */
  deliver(id?: string): void {
    for (const [conversation, list] of this.history) {
      const contact = this.known.get(conversation);
      for (const m of list) {
        if (id !== undefined && m.id !== id) continue;
        if (m.direction !== 'out' || m.status !== 'queued') continue;
        if (contact?.state === 'changed' || m.reason === IDENTITY_CHANGED) continue;
        this.put(conversation, withReason(m, 'sent', undefined));
        this.emit('sent', { id: m.id, conversation, status: 'sent' });
      }
    }
  }

  /**
   * An incoming message from `username`, by default under its pinned key (a first message pins a fresh key). Under
   * another key it is held, not stored, and `identityChanged` fires when that key is new on offer (receive.ts
   * `hold`; at most `TIMING.maxHeldPerContact` are held). A repeated `id` is ignored (the `seen` marker). Returns the
   * stored message, or null when held or ignored.
   */
  receive(username: string, text: string, o: { key?: string; id?: string } = {}): Message | null {
    const u = normalizeUsername(username);
    if (u === null) throw new Error(`FakeClient.receive: invalid username ${username}`);
    const id = o.id ?? this.newId();
    return this.incoming(u, text, o.key, id);
  }

  /**
   * A first (or further) message from a stranger `username`: it waits in the request box, not in a conversation, and
   * `requestReceived` (first message of that name) or `requestChanged` fires after the `message` event (receive.ts).
   * Messages from a blocked name are dropped. Returns the stored message, or null when dropped.
   */
  receiveRequest(username: string, text: string): Message | null {
    const u = normalizeUsername(username);
    if (u === null) throw new Error(`FakeClient.receiveRequest: invalid username ${username}`);
    if (this.blockedNames.has(u)) return null;
    const list = this.requestBox.get(u) ?? [];
    const id = this.newId();
    const at = Math.max(this.now(), (list.at(-1)?.at ?? -1) + 1);
    const m: Message = { id, conversation: u, direction: 'in', body: text, at, cursor: cursorOf(at, id), status: 'received' };
    this.requestBox.set(u, [...list, m]);
    this.seen.add(id);
    this.emit('message', { message: m });
    this.emit(list.length === 0 ? 'requestReceived' : 'requestChanged', { username: u });
    return m;
  }

  /** Names blocked by `contacts.block` or seeded here (test control; emits nothing). */
  seedBlocked(...usernames: string[]): void {
    for (const name of usernames) this.blockedNames.add(nameOrInvalid(name));
  }

  /**
   * Stores messages without any event, as if they were in the history before this run. `in` messages pin a key if
   * none is pinned. Returns the stored messages.
   */
  seed(username: string, messages: { direction: 'in' | 'out'; body: string; status?: Message['status']; reason?: string }[]): Message[] {
    const u = normalizeUsername(username);
    if (u === null) throw new Error(`FakeClient.seed: invalid username ${username}`);
    const contact = this.contact(u);
    return messages.map((spec) => {
      if (spec.direction === 'in' && contact.identityKey === null) contact.identityKey = this.newKey();
      const status = spec.status ?? (spec.direction === 'in' ? 'received' : 'sent');
      const m = this.store(u, spec.direction, spec.body, this.newId(), status);
      return spec.reason === undefined ? m : this.put(u, withReason(m, status, spec.reason));
    });
  }

  /** Sets a contact's pin as `identity.status` will report it; emits nothing (tests emit what they need). */
  setIdentity(username: string, status: Omit<IdentityStatus, 'verified' | 'wasVerified'> & Partial<Pick<IdentityStatus, 'verified' | 'wasVerified'>>): void {
    const u = normalizeUsername(username);
    if (u === null) throw new Error(`FakeClient.setIdentity: invalid username ${username}`);
    const contact = this.contact(u);
    contact.identityKey = status.state === 'unpinned' ? null : (status.identityKey ?? this.newKey());
    contact.state = status.state === 'changed' ? 'changed' : 'trusted';
    contact.changedKey = status.state === 'changed' ? (status.newIdentityKey ?? this.newKey()) : null;
    const from = contact.changedKey ?? contact.identityKey ?? this.newKey();
    contact.verifiedKey = status.verified === true || status.wasVerified === true ? contact.identityKey : null;
    contact.held = Array.from({ length: status.held }, (_, i) => ({ id: this.newId(), key: from, body: `held ${i + 1}` }));
  }

  /** Adds another device of this account on the "server" (and in its list unless `listed: false`); returns its id. */
  addDevice(o: { createdAt?: number; listed?: boolean } = {}): number {
    const id = Math.max(0, ...this.devicesOnServer.map((d) => d.id)) + 1;
    this.devicesOnServer.push({ id, createdAt: o.createdAt ?? this.now() });
    if (o.listed !== false) this.listDevice(id);
    return id;
  }

  /** Names a device of the account in its signed list (the new browser publishing the list after a link). */
  listDevice(id: number): void {
    this.deviceList = { version: (this.deviceList?.version ?? 0) + 1, deviceIds: [...(this.deviceList?.deviceIds ?? []), id] };
  }

  /** The server revoked this device: local sign-out, stop, then `signedOut` (client.ts `signedOut`). */
  revoke(): void {
    if (this.stored !== null) this.stored = { ...this.stored, deviceId: null };
    for (const c of this.known.values()) c.held = [];
    this.halt();
    this.emit('signedOut', {});
  }

  /** Another instance of this device connected: stop, then `replaced` (client.ts `hooks.onReplaced`). */
  replace(): void {
    this.halt();
    this.emit('replaced', {});
  }

  /** Emits an event to the subscribers, exactly as given. */
  emit<K extends keyof ClientEvents>(name: K, payload: ClientEvents[K]): void {
    for (const fn of [...(this.listeners.get(name) ?? [])]) {
      try {
        (fn as (e: ClientEvents[K]) => void)(payload);
      } catch {
        // As client-core's Emitter: a throwing handler does not affect the others.
      }
    }
  }

  /** How many handlers are subscribed, over all events. */
  listenerCount(): number {
    let n = 0;
    for (const list of this.listeners.values()) n += list.length;
    return n;
  }

  // ---- OrbitClient ------------------------------------------------------------------------

  async init(): Promise<void> {
    this.call('init', []);
  }

  readonly account: OrbitClient['account'] = {
    signUpBegin: async (a) => {
      this.call('account.signUpBegin', [a]);
      const username = nameOrInvalid(a.username);
      if (typeof a.password !== 'string' || a.password.length === 0) throw new OrbitError('invalid_request');
      // account.ts: an identity held here (signed in or out) is never replaced by a sign-up.
      if (this.stored !== null) throw new OrbitError('invalid_state');
      if (this.passwords.has(username)) throw new OrbitError('username_unavailable');
      this.pending = { username, password: a.password };
      this.recoveryCode = DEFAULT_RECOVERY_CODE;
      const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
      return {
        recoveryCode: DEFAULT_RECOVERY_CODE,
        totp: { secret, otpauthUri: `otpauth://totp/Orbit:${username}?secret=${secret}&issuer=Orbit` },
      };
    },
    signUpConfirm: async (a) => {
      this.call('account.signUpConfirm', [a]);
      const pending = this.pending;
      if (pending === null) throw new OrbitError('invalid_state');
      if (typeof a.password !== 'string' || a.password.length === 0 || typeof a.code !== 'string') throw new OrbitError('invalid_request');
      // The server: a wrong password or code is `invalid_credentials`, and the pending sign-up stays.
      if (a.password !== pending.password || !/^\d{6}$/.test(a.code)) throw new OrbitError('invalid_credentials');
      this.passwords.set(pending.username, pending.password);
      this.stored = { username: pending.username, deviceId: 1 };
      this.devicesOnServer = [{ id: 1, createdAt: this.now() }];
      this.deviceList = { version: 1, deviceIds: [1] };
      this.pending = null;
    },
    login: async (a) => {
      this.call('account.login', [a]);
      if (this.stored !== null && this.stored.deviceId !== null) throw new OrbitError('invalid_state');
      const username = normalizeUsername(a.username);
      // account.ts `login`: only the account whose identity this store holds (or a pending sign-up's) can log in.
      const held = this.stored?.username ?? this.pending?.username;
      if (held === undefined || username === null || username !== held) throw new OrbitError('identity_required');
      if (typeof a.password !== 'string' || a.password.length === 0 || typeof a.code !== 'string') throw new OrbitError('invalid_request');
      const known = this.passwords.get(username) ?? this.pending?.password;
      if (a.password !== known || !/^\d{6}$/.test(a.code)) throw new OrbitError('invalid_credentials');
      const id = Math.max(0, ...this.devicesOnServer.map((d) => d.id)) + 1;
      this.devicesOnServer.push({ id, createdAt: this.now() });
      this.deviceList = { version: (this.deviceList?.version ?? 0) + 1, deviceIds: [...(this.deviceList?.deviceIds ?? []), id] };
      this.passwords.set(username, a.password);
      this.stored = { username, deviceId: id };
      this.pending = null;
      const afterToken = this.loginSetupFailure;
      this.loginSetupFailure = null;
      if (afterToken !== null) throw afterToken;
    },
    logout: async (o) => {
      this.call('account.logout', o === undefined ? [] : [o]);
      // client.ts: logout stops first.
      this.halt();
      this.linkOpen = false;
      const own = this.stored?.deviceId ?? null;
      if (own !== null) {
        this.devicesOnServer = this.devicesOnServer.filter((d) => d.id !== own);
        // account.ts `logout`: the only device's list stays as it is.
        if (this.deviceList !== null && this.deviceList.deviceIds.length > 1) {
          this.deviceList = { version: this.deviceList.version + 1, deviceIds: this.deviceList.deviceIds.filter((d) => d !== own) };
        }
      }
      if (o?.wipe === true) {
        this.stored = null;
        this.pending = null;
        this.known = new Map();
        this.history = new Map();
        this.seen = new Set();
        return { server: this.takeLogoutServer() };
      }
      if (this.stored !== null) this.stored = { username: this.stored.username, deviceId: null };
      // Held envelopes go with the local session (account.ts `signOutLocally`); contacts and history stay.
      for (const c of this.known.values()) c.held = [];
      return { server: this.takeLogoutServer() };
    },
    // client-core `recovery.ts`: `restore` is for the awaiting state; `recoverBegin` and `recoverFinish` for a browser
    // that is not signed in; the code is checked locally (`invalid_recovery_code`), spelled as the user typed it.
    restore: async (a) => {
      this.call('account.restore', [a]);
      const account = this.stored;
      if (account === null || account.awaiting !== true) throw new OrbitError('invalid_state');
      if (!this.isRecoveryCode(a.recoveryCode)) throw new OrbitError('invalid_recovery_code');
      this.becomeSignedIn(account);
    },
    recoverBegin: async (a) => {
      this.call('account.recoverBegin', [a]);
      if (this.stored !== null && this.stored.deviceId !== null) throw new OrbitError('invalid_state');
      const username = normalizeUsername(a.username);
      if (username === null || !this.passwords.has(username) || !this.isRecoveryCode(a.recoveryCode)) throw new OrbitError('invalid_recovery_code');
      this.recovering = { username };
      const secret = 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU';
      return { totp: { secret, otpauthUri: `otpauth://totp/Orbit:${username}?secret=${secret}&issuer=Orbit` } };
    },
    recoverFinish: async (a) => {
      try {
        this.call('account.recoverFinish', [a]);
      } catch (e) {
        // client-core: only a wrong second factor keeps the begun recovery for a retry.
        if (!(e instanceof OrbitError) || e.code !== 'invalid_credentials') this.recovering = null;
        throw e;
      }
      const begun = this.recovering;
      if (begun === null) throw new OrbitError('invalid_state');
      if (typeof a.password !== 'string' || a.password.length === 0 || typeof a.code !== 'string') {
        this.recovering = null;
        throw new OrbitError('invalid_request');
      }
      if (!/^\d{6}$/.test(a.code)) throw new OrbitError('invalid_credentials');
      this.recovering = null;
      this.passwords.set(begun.username, a.password);
      const id = Math.max(0, ...this.devicesOnServer.map((d) => d.id)) + 1;
      this.devicesOnServer.push({ id, createdAt: this.now() });
      this.deviceList = { version: (this.deviceList?.version ?? 0) + 1, deviceIds: [...(this.deviceList?.deviceIds ?? []), id] };
      this.stored = { username: begun.username, deviceId: id };
    },
    enableBackup: async (a) => {
      this.call('account.enableBackup', [a]);
      this.requireSignedIn();
      if (!this.isRecoveryCode(a.recoveryCode)) throw new OrbitError('invalid_recovery_code');
      this.backup = { state: 'on' };
    },
    newRecoveryCode: async (a) => {
      this.call('account.newRecoveryCode', [a]);
      const account = this.requireSignedIn();
      if (a.password !== this.passwords.get(account.username)) throw new OrbitError('invalid_credentials');
      this.recoveryCode = this.newCode;
      return { recoveryCode: this.newCode };
    },
    backupState: async () => {
      this.call('account.backupState', []);
      this.requireSignedIn();
      return this.backup;
    },
    checkBackup: async () => {
      this.call('account.checkBackup', []);
      this.requireSignedIn();
      if (this.checked !== null) this.backup = this.checked;
      return this.backup;
    },
    status: async () => {
      this.call('account.status', []);
      // account.ts `accountStatus`.
      if (this.stored !== null && this.stored.deviceId !== null && this.stored.awaiting === true) {
        return { state: 'awaiting_identity', username: this.stored.username, deviceId: this.stored.deviceId };
      }
      if (this.stored !== null && this.stored.deviceId !== null) {
        return { state: 'signed_in', username: this.stored.username, deviceId: this.stored.deviceId };
      }
      if (this.pending !== null) return { state: 'pending_signup' };
      return this.stored !== null ? { state: 'signed_out', username: this.stored.username } : { state: 'signed_out' };
    },
  };

  async start(): Promise<void> {
    this.call('start', []);
    this.requireSignedIn();
    if (this.running) return;
    this.running = true;
    if (this.autoConnect) {
      this.setConnection('connecting');
      queueMicrotask(() => {
        if (this.running) this.setConnection('online');
      });
    }
    if (this.autoDeliver) queueMicrotask(() => this.autoRun());
  }

  async stop(): Promise<void> {
    this.call('stop', []);
    this.halt();
  }

  async markRead(username: string, upTo: { id: string; at: number }): Promise<void> {
    this.call('markRead', [username, upTo]);
  }

  async typing(username: string): Promise<void> {
    this.call('typing', [username]);
  }

  /** Test control: `username` is typing to us. */
  receiveTyping(username: string): void {
    this.emit('typing', { username });
  }

  /** Test control: our outgoing messages `ids` of `conversation` become `read`, and `read` is emitted. */
  receiveRead(conversation: string, ids: string[]): void {
    for (const m of this.history.get(conversation) ?? []) {
      if (m.direction === 'out' && ids.includes(m.id)) this.put(conversation, withReason(m, 'read', undefined));
    }
    this.emit('read', { conversation, ids });
  }

  /** Test control: another own device read `username`'s conversation up to message `id` (time `at`). */
  readOnOtherDevice(username: string, id: string, at: number): void {
    this.emit('readElsewhere', { username, id, at });
  }

  async sendPhoto(username: string, photo: { bytes: Uint8Array; width: number; height: number }, caption: string): Promise<{ id: string }> {
    this.call('sendPhoto', [username, photo, caption]);
    // Same order as `send`: validation, a blocked name, the account, not to oneself.
    const to = nameOrInvalid(username);
    const dim = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= 2048;
    if (
      !(photo.bytes instanceof Uint8Array) ||
      photo.bytes.length < 1 ||
      photo.bytes.length > 10_485_760 ||
      !dim(photo.width) ||
      !dim(photo.height) ||
      typeof caption !== 'string' ||
      caption.length > TIMING.maxTextUnits ||
      !isWellFormed(caption)
    ) {
      throw new OrbitError('invalid_request');
    }
    if (this.blockedNames.has(to)) throw new OrbitError('invalid_state');
    const account = this.requireSignedIn();
    if (to === account.username) throw new OrbitError('invalid_request');
    this.contact(to);
    const stored = this.store(to, 'out', caption, this.newId(), 'queued');
    const m = this.put(to, { ...stored, photo: { width: photo.width, height: photo.height, state: 'ready' } });
    this.photoBytes.set(photoKey(m), photo.bytes);
    return { id: m.id };
  }

  async photo(ref: PhotoMessageRef): Promise<Uint8Array | null> {
    this.call('photo', [ref]);
    return this.photoBytes.get(photoKey(ref)) ?? null;
  }

  async retryPhoto(ref: PhotoMessageRef): Promise<void> {
    this.call('retryPhoto', [ref]);
    const m = this.history.get(ref.conversation)?.find((x) => x.id === ref.id && x.direction === ref.direction);
    if (m === undefined || m.photo?.state !== 'failed') throw new OrbitError('invalid_state');
    this.put(m.conversation, { ...m, photo: { ...m.photo, state: 'downloading' } });
  }

  /** Test control: `username` sends a photo; it is `downloading` until `finishPhoto`. */
  receivePhoto(username: string, photo: { width: number; height: number }, caption = ''): Message {
    const u = nameOrInvalid(username);
    const c = this.contact(u);
    if (c.identityKey === null) c.identityKey = this.newKey();
    const stored = this.store(u, 'in', caption, this.newId(), 'received');
    const m = this.put(u, { ...stored, photo: { ...photo, state: 'downloading' } });
    this.emit('message', { message: m });
    return m;
  }

  /** Test control: the download of photo `id` ends: `bytes` makes it `ready`, `null` makes it `failed`. `photo` is emitted. */
  finishPhoto(id: string, bytes: Uint8Array | null): void {
    const m = this.find(id);
    if (m?.photo === undefined) throw new OrbitError('invalid_state');
    if (bytes !== null) this.photoBytes.set(photoKey(m), bytes);
    this.put(m.conversation, { ...m, photo: { ...m.photo, state: bytes === null ? 'failed' : 'ready' } });
    this.emit('photo', { conversation: m.conversation, id });
  }

  async send(username: string, text: string): Promise<{ id: string }> {
    this.call('send', [username, text]);
    // outbox.ts `validateSend`, then `enqueueMessage`: validation, then the account, then not to oneself.
    const to = nameOrInvalid(username);
    if (this.blockedNames.has(to)) throw new OrbitError('invalid_state');
    if (typeof text !== 'string' || text.length < 1 || text.length > TIMING.maxTextUnits || !isWellFormed(text)) {
      throw new OrbitError('invalid_request');
    }
    const account = this.requireSignedIn();
    if (to === account.username) throw new OrbitError('invalid_request');
    const contact = this.contact(to);
    // Saved as `queued` and returned; no event (client-core emits `sent` only on a status or reason change).
    const m = this.store(to, 'out', text, this.newId(), 'queued');
    const reason = this.nextSendReason;
    this.nextSendReason = null;
    if (this.running) {
      queueMicrotask(() => {
        const current = this.find(m.id);
        if (current === undefined || current.status !== 'queued') return;
        if (contact.state === 'changed') {
          // outbox.ts `waitWith`: a send to a changed contact waits with reason `identity_changed`.
          this.update(current, 'queued', IDENTITY_CHANGED);
        } else if (reason !== null) {
          this.update(current, FAILED_REASONS.has(reason) ? 'failed' : 'queued', reason);
        } else if (this.autoDeliver) {
          this.deliver(m.id);
        }
      });
    }
    return { id: m.id };
  }

  async retry(id: string): Promise<void> {
    this.call('retry', [id]);
    // outbox.ts `retryMessage`: only a `failed` outgoing message; back to `queued` without a reason, with an event.
    const m = this.find(id);
    if (m === undefined || m.direction !== 'out' || m.status !== 'failed') throw new OrbitError('invalid_state');
    this.update(m, 'queued', undefined);
    if (this.autoDeliver && this.running) queueMicrotask(() => this.autoRun());
  }

  async discard(id: string): Promise<void> {
    this.call('discard', [id]);
    // outbox.ts `discardMessage`: a `queued` or `failed` outgoing message goes, silently; anything else is refused.
    const m = this.find(id);
    if (m === undefined || m.direction !== 'out' || m.status === 'sent' || m.status === 'read') throw new OrbitError('invalid_state');
    this.history.set(
      m.conversation,
      (this.history.get(m.conversation) ?? []).filter((x) => x.id !== id),
    );
  }

  async conversations(): Promise<Conversation[]> {
    this.call('conversations', []);
    // history.ts `conversationsOf`: contacts with at least one message, newest last message first.
    const out: Conversation[] = [];
    for (const [username, list] of this.history) {
      const last = list.at(-1);
      if (last === undefined) continue;
      out.push({ username, last, identity: this.known.get(username)?.state ?? 'trusted' });
    }
    out.sort((a, b) => b.last!.at - a.last!.at || (a.username < b.username ? -1 : 1));
    return out;
  }

  async messages(username: string, o?: { before?: string; limit?: number }): Promise<Message[]> {
    this.call('messages', o === undefined ? [username] : [username, o]);
    // history.ts `messagesOf`.
    const u = nameOrInvalid(username);
    const limit = o?.limit ?? DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new OrbitError('invalid_request');
    const before = o?.before;
    if (before !== undefined && typeof before !== 'string') throw new OrbitError('invalid_request');
    // A request's messages are readable too (client.ts `messages`).
    let list = this.requestBox.get(u) ?? this.history.get(u) ?? [];
    if (before !== undefined) list = list.filter((m) => m.cursor < before);
    return list.slice(-limit);
  }

  readonly identity: OrbitClient['identity'] = {
    status: async (username) => {
      this.call('identity.status', [username]);
      // identity.ts `identityStatus`.
      const u = nameOrInvalid(username);
      const c = this.known.get(u);
      // identity.ts `identityStatus`: a blocked name and a request are reported as such.
      if (this.blockedNames.has(u)) return { state: 'blocked', ...(c?.identityKey == null ? {} : { identityKey: c.identityKey }), held: 0, verified: false, wasVerified: false };
      if (this.requestBox.has(u)) return { state: 'request', ...(c?.identityKey == null ? {} : { identityKey: c.identityKey }), held: 0, verified: false, wasVerified: false };
      if (c === undefined || c.identityKey === null) return { state: 'unpinned', held: 0, verified: false, wasVerified: false };
      const changed = c.state === 'changed';
      const status: IdentityStatus = {
        state: c.state,
        identityKey: c.identityKey,
        held: c.held.length,
        verified: !changed && isVerifiedContact(c),
        wasVerified: changed && isVerifiedContact(c),
      };
      if (c.state === 'changed' && c.changedKey !== null) status.newIdentityKey = c.changedKey;
      return status;
    },
    accept: async (username, o) => {
      this.call('identity.accept', o === undefined ? [username] : [username, o]);
      // identity.ts `acceptOptions` and `acceptIdentity`.
      const u = nameOrInvalid(username);
      const expectedKey = acceptOptions(o);
      this.requireSignedIn();
      const c = this.known.get(u);
      if (c === undefined) throw new OrbitError('invalid_state');
      if (expectedKey !== undefined) {
        // A key that replaced the one the user saw is never pinned: `invalid_state`, nothing changes.
        const pinning = c.state === 'changed' ? c.changedKey : c.identityKey;
        if (pinning !== expectedKey) throw new OrbitError('invalid_state');
      }
      if (c.state === 'changed' && c.changedKey !== null) {
        c.identityKey = c.changedKey;
        c.verifiedKey = null;
        c.state = 'trusted';
        c.changedKey = null;
        // Queued messages waiting on the user go again (`sent` queued without a reason); failed ones stay failed.
        for (const m of this.history.get(u) ?? []) {
          if (m.direction === 'out' && m.status === 'queued' && m.reason === IDENTITY_CHANGED) this.update(m, 'queued', undefined);
        }
      } else if (c.held.length === 0) {
        throw new OrbitError('invalid_state');
      }
      // The held messages through the normal receive path: `message` events, or held again under yet another key.
      const held = c.held;
      c.held = [];
      for (const h of held) this.incoming(u, h.body, h.key, h.id);
      if (this.autoDeliver && this.running) queueMicrotask(() => this.autoRun());
    },
    reject: async (username) => {
      this.call('identity.reject', [username]);
      // identity.ts `rejectIdentity`: held messages go, queued ones fail with `identity_changed`; still `changed`.
      const u = nameOrInvalid(username);
      this.requireSignedIn();
      const c = this.known.get(u);
      if (c === undefined || c.state !== 'changed') throw new OrbitError('invalid_state');
      c.held = [];
      for (const m of this.history.get(u) ?? []) {
        if (m.direction === 'out' && m.status === 'queued') this.update(m, 'failed', IDENTITY_CHANGED);
      }
    },
  };

  readonly devices: OrbitClient['devices'] = {
    list: async () => {
      this.call('devices.list', []);
      const account = this.requireSignedIn();
      const listing: DeviceListing = {
        devices: this.devicesOnServer.map((d) => ({ id: d.id, createdAt: d.createdAt, self: d.id === account.deviceId })),
        list: this.deviceList === null ? null : { version: this.deviceList.version, deviceIds: [...this.deviceList.deviceIds] },
      };
      return listing;
    },
    publishList: async (deviceIds) => {
      this.call('devices.publishList', [deviceIds]);
      // client.ts doc: 1 to 64 distinct ids, `invalid_request` otherwise; an id that is no device is `unknown_device`.
      if (
        !Array.isArray(deviceIds) ||
        deviceIds.length < 1 ||
        deviceIds.length > 64 ||
        new Set(deviceIds).size !== deviceIds.length ||
        !deviceIds.every((d) => Number.isSafeInteger(d) && d > 0)
      ) {
        throw new OrbitError('invalid_request');
      }
      this.requireSignedIn();
      if (!deviceIds.every((d) => this.devicesOnServer.some((x) => x.id === d))) throw new OrbitError('unknown_device');
      this.deviceList = { version: (this.deviceList?.version ?? 0) + 1, deviceIds: [...deviceIds] };
    },
    remove: async (deviceId) => {
      this.call('devices.remove', [deviceId]);
      // devices.ts `removeDevice`: a malformed id is `invalid_request` before the sign-in check; then this device is
      // `invalid_request` too; idempotent.
      if (!Number.isSafeInteger(deviceId) || deviceId <= 0) throw new OrbitError('invalid_request');
      const account = this.requireSignedIn();
      if (deviceId === account.deviceId) throw new OrbitError('invalid_request');
      const listed = this.deviceList?.deviceIds.includes(deviceId) ?? false;
      if (listed && this.deviceList !== null) {
        this.deviceList = { version: this.deviceList.version + 1, deviceIds: this.deviceList.deviceIds.filter((d) => d !== deviceId) };
      }
      this.devicesOnServer = this.devicesOnServer.filter((d) => d.id !== deviceId);
    },
    approveLink: async (code) => {
      this.call('devices.approveLink', [code]);
      this.requireSignedIn();
      const next = this.approveScript.shift();
      if (next === undefined) throw new OrbitError('link_not_found');
      if ('fail' in next) throw new OrbitError(next.fail);
      return { deviceId: next.deviceId };
    },
  };

  /** Message requests (client-core `requests.ts`): an in-memory box driven by `receiveRequest`. */
  readonly requests: OrbitClient['requests'] = {
    list: async () => {
      this.call('requests.list', []);
      const out = [...this.requestBox].map(([username, list]) => ({ username, count: list.length, last: list.at(-1) ?? null }));
      out.sort((a, b) => b.last!.at - a.last!.at || (a.username < b.username ? -1 : 1));
      return out;
    },
    accept: async (username) => {
      this.call('requests.accept', [username]);
      const u = nameOrInvalid(username);
      const list = this.requestBox.get(u);
      if (list === undefined) throw new OrbitError('invalid_state');
      // The sender becomes a trusted contact and its messages a conversation.
      this.requestBox.delete(u);
      const c = this.contact(u);
      if (c.identityKey === null) c.identityKey = this.newKey();
      this.history.set(u, [...(this.history.get(u) ?? []), ...list].sort((a, b) => (a.cursor < b.cursor ? -1 : 1)));
      this.emit('requestChanged', { username: u });
    },
    delete: async (username) => {
      this.call('requests.delete', [username]);
      const u = nameOrInvalid(username);
      if (!this.requestBox.delete(u)) throw new OrbitError('invalid_state');
      this.emit('requestChanged', { username: u });
    },
  };

  private privacy = { readReceipts: true, typing: true };

  readonly settings: OrbitClient['settings'] = {
    get: async () => ({ ...this.privacy }),
    set: async (patch) => {
      this.privacy = {
        readReceipts: typeof patch.readReceipts === 'boolean' ? patch.readReceipts : this.privacy.readReceipts,
        typing: typeof patch.typing === 'boolean' ? patch.typing : this.privacy.typing,
      };
      this.emit('settingsChanged', {});
    },
  };

  readonly contacts: OrbitClient['contacts'] = {
    block: async (username) => {
      this.call('contacts.block', [username]);
      const u = nameOrInvalid(username);
      if (u === this.stored?.username) throw new OrbitError('invalid_request');
      this.requestBox.delete(u);
      this.history.delete(u);
      this.known.delete(u);
      this.blockedNames.add(u);
      this.emit('requestChanged', { username: u });
    },
    unblock: async (username) => {
      this.call('contacts.unblock', [username]);
      const u = nameOrInvalid(username);
      if (!this.blockedNames.delete(u)) throw new OrbitError('invalid_state');
    },
    blocked: async () => {
      this.call('contacts.blocked', []);
      return [...this.blockedNames].sort();
    },
    safetyCode: async (username) => {
      this.call('contacts.safetyCode', [username]);
      const u = nameOrInvalid(username);
      this.requireSignedIn();
      const key = this.known.get(u)?.identityKey;
      if (key == null) throw new OrbitError('invalid_state');
      const digits = fakeSafetyDigits(u);
      const formatted = digits.match(/.{5}/g)!.join(' ');
      return { digits, formatted, qr: new TextEncoder().encode(`fake-safety-${u}`), identityKey: key };
    },
    verify: async (username, o) => {
      this.call('contacts.verify', o === undefined ? [username] : [username, o]);
      // verify.ts `setVerified`: with `expectedKey` the pin must still be that key.
      const expectedKey = acceptOptions(o);
      if (expectedKey !== undefined && this.known.get(nameOrInvalid(username))?.identityKey !== expectedKey) throw new OrbitError('invalid_state');
      this.setVerifiedFlag(username, true);
    },
    unverify: async (username) => {
      this.call('contacts.unverify', [username]);
      this.setVerifiedFlag(username, false);
    },
  };

  /** The new-device side of linking (client-core `link.ts`): scripted with `scriptLinkCode` and `scriptLinkPoll`. */
  readonly link: OrbitClient['link'] = {
    request: async () => {
      this.call('link.request', []);
      if (this.stored?.awaiting !== true) throw new OrbitError('invalid_state');
      this.linkOpen = true;
      const next = this.linkCodes.shift();
      if (next !== undefined) this.linkCode = next;
      return { code: this.linkCode };
    },
    poll: async () => {
      this.call('link.poll', []);
      const account = this.stored;
      if (account?.awaiting !== true || !this.linkOpen) throw new OrbitError('invalid_state');
      const next = this.pollScript.shift() ?? 'waiting';
      if (next === 'waiting') return 'waiting';
      if (typeof next === 'object' && 'fail' in next) throw new OrbitError(next.fail);
      this.linkOpen = false;
      this.becomeSignedIn(account);
      if (typeof next === 'object') throw new OrbitError(next.linkedThenFail);
      return 'linked';
    },
    cancel: () => {
      this.call('link.cancel', []);
      this.linkOpen = false;
    },
  };

  on<K extends keyof ClientEvents>(name: K, fn: (e: ClientEvents[K]) => void): () => void {
    const handler = fn as (e: never) => void;
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), handler]);
    return () => {
      this.listeners.set(
        name,
        (this.listeners.get(name) ?? []).filter((h) => h !== handler),
      );
    };
  }

  // ---- internals ---------------------------------------------------------------------------

  /** Records the call, then throws a failure queued with `failNext`. */
  private call(method: FakeMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    const queued = this.failures.get(method);
    const failure = queued?.shift();
    if (failure !== undefined) throw failure;
  }

  private isRecoveryCode(typed: unknown): boolean {
    return typeof typed === 'string' && normalizeCode(typed) === normalizeCode(this.recoveryCode);
  }

  private takeLogoutServer(): boolean {
    const reached = this.logoutServer;
    this.logoutServer = true;
    return reached;
  }

  /** The identity arrived: this device is a full member now (on the signed list). */
  private becomeSignedIn(account: Account & { deviceId: number | null }): void {
    this.stored = { username: account.username, deviceId: account.deviceId };
    this.linkOpen = false;
    const id = account.deviceId;
    if (id !== null && this.deviceList !== null && !this.deviceList.deviceIds.includes(id)) {
      this.deviceList = { version: this.deviceList.version + 1, deviceIds: [...this.deviceList.deviceIds, id] };
    }
  }

  private requireSignedIn(): Account & { deviceId: number } {
    const a = this.stored;
    if (a === null || a.deviceId === null || a.awaiting === true) throw new OrbitError('not_signed_in');
    return a as Account & { deviceId: number };
  }

  private halt(): void {
    this.running = false;
    this.setConnection('offline');
  }

  private setConnection(state: ClientEvents['connection']['state']): void {
    // connection.ts `setState`: only a change is reported.
    if (this.connection === state) return;
    this.connection = state;
    this.emit('connection', { state });
  }

  private autoRun(): void {
    if (this.running) this.deliver();
  }

  private newId(): string {
    this.seq += 1;
    return `m${String(this.seq).padStart(6, '0')}`;
  }

  /** verify.ts `setVerified`: only a trusted contact with a pinned key; no event (client-core emits none). */
  private setVerifiedFlag(username: string, verified: boolean): void {
    const u = nameOrInvalid(username);
    this.requireSignedIn();
    const c = this.known.get(u);
    if (c === undefined || c.identityKey === null || c.state !== 'trusted') throw new OrbitError('invalid_state');
    c.verifiedKey = verified ? c.identityKey : null;
  }

  private newKey(): string {
    this.keySeq += 1;
    return fakeIdentityKey(this.keySeq);
  }

  private contact(u: string): Contact {
    let c = this.known.get(u);
    if (c === undefined) {
      c = { identityKey: null, state: 'trusted', changedKey: null, held: [] };
      this.known.set(u, c);
    }
    return c;
  }

  private find(id: string): Message | undefined {
    for (const list of this.history.values()) {
      const m = list.find((x) => x.id === id);
      if (m !== undefined) return m;
    }
    return undefined;
  }

  /** Stores a message at history.ts `nextMessageAt`: the clock, but after the conversation's last message. */
  private store(conversation: string, direction: 'in' | 'out', body: string, id: string, status: Message['status']): Message {
    const list = this.history.get(conversation) ?? [];
    const at = Math.max(this.now(), (list.at(-1)?.at ?? -1) + 1);
    const m: Message = { id, conversation, direction, body, at, cursor: cursorOf(at, id), status };
    this.history.set(conversation, [...list, m]);
    this.seen.add(id);
    return m;
  }

  /** Replaces the stored message with the same id. */
  private put(conversation: string, m: Message): Message {
    const list = this.history.get(conversation) ?? [];
    this.history.set(
      conversation,
      list.map((x) => (x.id === m.id ? m : x)),
    );
    return m;
  }

  /** A status or reason change with its `sent` event (only when something changed, as the outbox does). */
  private update(m: Message, status: 'queued' | 'sent' | 'failed', reason: string | undefined): void {
    if (m.status === status && m.reason === reason) return;
    this.put(m.conversation, withReason(m, status, reason));
    const e: ClientEvents['sent'] = { id: m.id, conversation: m.conversation, status };
    if (reason !== undefined) e.reason = reason;
    this.emit('sent', e);
  }

  /** receive.ts `planEnvelope` and `hold` for one message from `u` under `key` (default: the pinned key). */
  private incoming(u: string, body: string, key: string | undefined, id: string): Message | null {
    if (this.seen.has(id)) return null;
    const c = this.contact(u);
    const from = key ?? c.identityKey ?? this.newKey();
    if (c.identityKey !== null && from !== c.identityKey) {
      if (c.held.length >= TIMING.maxHeldPerContact) return null;
      const report = c.state !== 'changed' || c.changedKey !== from;
      c.state = 'changed';
      c.changedKey = from;
      c.held.push({ id, key: from, body });
      if (report) this.emit('identityChanged', { username: u });
      return null;
    }
    if (c.identityKey === null) c.identityKey = from;
    const m = this.store(u, 'in', body, id, 'received');
    this.emit('message', { message: m });
    return m;
  }
}

/** identity.ts `acceptOptions`: `undefined` or `{ expectedKey?: string }`, `invalid_request` otherwise. */
function acceptOptions(o: unknown): string | undefined {
  if (o === undefined) return undefined;
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new OrbitError('invalid_request');
  const expectedKey = (o as { expectedKey?: unknown }).expectedKey;
  if (expectedKey !== undefined && typeof expectedKey !== 'string') throw new OrbitError('invalid_request');
  return expectedKey;
}
