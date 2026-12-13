export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): () => void;
}

export type StoreOp =
  | { type: 'put'; key: string; value: string }
  | { type: 'del'; key: string };

export interface Store {
  get(key: string): Promise<string | undefined>;
  /** Ascending key order. */
  list(prefix: string): Promise<{ key: string; value: string }[]>;
  /** Atomic and durable when it resolves. */
  batch(ops: StoreOp[]): Promise<void>;
}

export interface TransportRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  token?: string;
  /** Extra request headers (lower-case names); never `authorization`, which `token` alone sets. */
  headers?: Record<string, string>;
  body?: unknown;
  /** Raw bytes, sent as `application/octet-stream`; exclusive with `body`. */
  bytes?: Uint8Array;
  /** `bytes`: a 2xx reply body is returned as a `Uint8Array`; error replies are JSON either way. Default `json`. */
  expect?: 'json' | 'bytes';
  /** `expect: 'bytes'`: the reply is cut off and the request fails once more than this many bytes arrive. */
  maxBytes?: number;
}

export interface TransportResponse {
  status: number;
  /** A `Uint8Array` for a 2xx reply to an `expect: 'bytes'` request; else the parsed JSON (undefined when none). */
  body: unknown;
  retryAfterSeconds?: number;
}

export interface SocketHandlers {
  open(): void;
  frame(text: string): void;
  close(code: number, reason: string): void;
  error(): void;
}

export interface SocketHandle {
  send(text: string): void;
  close(code?: number): void;
}

export interface Transport {
  /** Rejects only on network failure. */
  request(req: TransportRequest): Promise<TransportResponse>;
  connect(handlers: SocketHandlers): SocketHandle;
}

/** Names one photo message: a `Message` fits. */
export type PhotoMessageRef = Pick<Message, 'conversation' | 'id' | 'direction'>;

export interface Message {
  id: string;
  conversation: string;
  direction: 'in' | 'out';
  body: string;
  at: number;
  cursor: string;
  status: 'received' | 'queued' | 'sent' | 'read' | 'failed';
  reason?: string;
  photo?: { width: number; height: number; state: 'downloading' | 'ready' | 'failed' | 'request' };
}

/** `client.identity.status`: the pinned key of a username, the new key while it is `changed`, the held envelopes, the verification. */
export interface IdentityStatus {
  /** `request`: a stranger's first message awaits a decision; `blocked`: the name is blocked (no pin is kept for a name blocked before it had one). */
  state: 'unpinned' | 'trusted' | 'changed' | 'request' | 'blocked';
  identityKey?: string;
  newIdentityKey?: string;
  held: number;
  /** The pinned key is the one the user verified by comparing safety codes (`trusted` only). */
  verified: boolean;
  /** `changed` and the key that was pinned had been verified. */
  wasVerified: boolean;
}

export interface ClientEvents {
  message: { message: Message };
  sent: { id: string; conversation: string; status: 'queued' | 'sent' | 'failed'; reason?: string };
  connection: { state: 'connecting' | 'online' | 'offline' };
  identityChanged: { username: string };
  requestReceived: { username: string };
  requestChanged: { username: string };
  photo: { conversation: string; id: string };
  read: { conversation: string; ids: string[] };
  readElsewhere: { username: string; id: string; at: number };
  typing: { username: string };
  settingsChanged: Record<string, never>;
  undecryptable: { reason: 'unreadable' | 'unsupported' };
  signedOut: Record<string, never>;
  replaced: Record<string, never>;
  rateLimited: { retryAfterSeconds: number };
}

/** `client.devices.list`: the account's devices (`self` marks this one) and its verified list (null before any). */
export interface DeviceListing {
  devices: { id: number; createdAt: number; self: boolean }[];
  list: { version: number; deviceIds: number[] } | null;
}
