import { initCrypto } from '@orbit/crypto';
import { normalizeUsername } from '@orbit/protocol';
import * as account from './account';
import { Api } from './api';
import { systemClock } from './clock';
import type { Core } from './core';
import { Emitter } from './emitter';
import { OrbitError } from './errors';
import { conversationsOf, messagesOf, type Conversation } from './history';
import { SerialQueue } from './serial-queue';
import { keys, loadAccount, readJson, type PendingSignupRecord } from './state';
import type { ClientEvents, Clock, Message, Store, Transport } from './types';

export interface ClientOptions {
  store: Store;
  transport: Transport;
  clock?: Clock;
}

export interface AccountStatus {
  state: 'signed_out' | 'pending_signup' | 'signed_in';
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
    logout(o?: { wipe?: boolean }): Promise<void>;
    status(): Promise<AccountStatus>;
  };
  /** Local history: conversations with at least one message, newest first. */
  conversations(): Promise<Conversation[]>;
  /** Local history of one conversation, ascending; `before` is a `Message.cursor`, `limit` 1 to 500 (default 50). */
  messages(username: string, o?: { before?: string; limit?: number }): Promise<Message[]>;
  on<K extends keyof ClientEvents>(name: K, fn: (e: ClientEvents[K]) => void): () => void;
}

function conversationName(username: string): string {
  const u = normalizeUsername(username);
  if (u === null) throw new OrbitError('invalid_request');
  return u;
}

export function createClientInternals(o: ClientOptions): { client: OrbitClient; core: Core } {
  const { store, transport } = o;
  const api = new Api(
    transport,
    async () => (await loadAccount(store))?.token ?? null,
    // Signed-out handling (a revoked token) is wired with the connection manager.
    () => {},
  );
  const core: Core = { store, api, clock: o.clock ?? systemClock, events: new Emitter<ClientEvents>(), queue: new SerialQueue() };

  /** Every state-changing call runs after libsodium is ready, one at a time. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> =>
    core.queue.run(async () => {
      await initCrypto();
      return fn();
    });

  const client: OrbitClient = {
    async init() {
      await initCrypto();
      await loadAccount(store);
      await readJson<PendingSignupRecord>(store, keys.pendingSignup);
    },
    account: {
      signUpBegin: (a) => serial(() => account.signUpBegin(core, a)),
      signUpConfirm: (a) => serial(() => account.signUpConfirm(core, a)),
      login: (a) => serial(() => account.login(core, a)),
      logout: (opts) => serial(() => account.logout(core, opts)),
      status: () => account.accountStatus(core),
    },
    conversations: () => conversationsOf(store),
    messages: async (username, o) => messagesOf(store, conversationName(username), o),
    on: (name, fn) => core.events.on(name, fn),
  };
  return { client, core };
}

export function createClient(o: ClientOptions): OrbitClient {
  return createClientInternals(o).client;
}
