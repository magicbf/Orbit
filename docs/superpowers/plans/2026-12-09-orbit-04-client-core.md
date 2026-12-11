# Orbit Client Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `packages/client-core` (`@orbit/client-core`), the headless, UI-free 1:1 messaging client: sign-up, login, logout, key upkeep, send and receive of text with per-device sessions and sealed-sender envelopes, a crash-safe outbox, identity pinning and own-device sync, driven through injected `Store`, `Transport` and `Clock`.

**Architecture:**
- One `OrbitClient` object (`createClient`) owns the rules that must not be duplicated per app. All ratchet-touching work runs through one `SerialQueue`; sessions are changed on in-memory copies and written back inside one atomic `Store.batch` together with whatever else must change with them.
- Receive writes the message and session before acknowledging. Send encrypts per device once, stores the envelope bytes (with the advanced session) in the outbox in one batch, and only then POSTs; every retry re-sends the stored bytes.
- Nothing in `src/` knows the platform: storage and network are interfaces, the default transport is built on global `fetch`/`WebSocket`.

**Tech Stack:** as the other packages (Node 22, pnpm 10.28.0, TypeScript 5.9.3 strict, ESM, Vitest 5.1.2). Production dependencies: `@orbit/crypto`, `@orbit/protocol` only. Tests run the real `@orbit/server` (Fastify on an ephemeral port) against real PostgreSQL 16.

**Spec:** `docs/superpowers/specs/2026-12-08-orbit-04-client-core-design.md` (approved). Parent spec: `docs/superpowers/specs/2026-12-08-orbit-design.md`. Server contract: `docs/protocol.md` §8 and §9. Crypto reference: `docs/protocol.md` §4, §5.

## Global Constraints

- Plan 01 to 03 conventions hold: AGPL-3.0-only, `@orbit/crypto` is the only crypto, injected clock, extensionless relative imports, `exports: ./src/index.ts`, unpadded base64url for every binary value, TS strict (with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` from `tsconfig.base.json`).
- `src/` of `client-core` uses only standard platform APIs (`fetch`, `WebSocket`, `AbortController`, `TextEncoder`, timers); no `node:*` import, no `Buffer`, no `process`, no `console`. Time comes from the injected `Clock`, randomness from `@orbit/crypto` `randomBytes`.
- No key, token, password, recovery code, plaintext or username in any thrown error message, log line or event payload other than the ones named in this plan. `OrbitError.message` equals its `code`.
- The server is never trusted for content or for the device list: every device list is verified against the pinned identity key and every signed prekey against the identity key. Garbage from the server never throws out of an event handler and never reaches the store.
- Fixed values (all in `src/constants.ts`, `TIMING`):

  | Item | Value |
  |---|---|
  | Initial one-time prekeys at sign-up and at login of a device | 100 |
  | One-time prekey top-up | 80 when the server reports fewer than 20 |
  | Signed prekey rotation | every 7 days (604 800 000 ms); a retired signed prekey's private key is kept 31 days (2 678 400 000 ms) |
  | Message text | 1 to 8 000 UTF-16 units |
  | Inner content padding | multiple of 256 bytes, `0x80` then zeros |
  | Ack frame | at most 100 ids (`LIMITS.maxAckIds`), only ids received on the current socket, only after they are durably stored |
  | Outbox retry | 5 s, doubling, capped at 5 minutes (300 000 ms), reset on success; `queue_full` waits at least 60 s; 429 waits at least `Retry-After` |
  | Immediate attempts on `409 stale_device_list` | 3, then the message stays `queued` |
  | Held envelopes per changed contact | at most 10 |
  | Reconnect | exponential from 1 s with jitter, capped at 30 s, reset after a connection that stayed up 10 s; `ready` expected within 10 s of the auth frame |
  | `seen` markers | pruned after 30 days (2 592 000 000 ms) |
  | Close codes | 4000 replaced (no reconnect), 4001 and 4002 signed out (no reconnect), anything else reconnects |

- New package error codes (besides the server's `ErrorCode` values, which pass through): `network`, `identity_changed`, `unknown_recipient`, `identity_required`, `not_signed_in`, `cancelled`, `invalid_state`, `bad_response`.

## Decisions the plan makes beyond the spec

- `Clock` is `{ now(): number; setTimeout(fn: () => void, ms: number): () => void }` (returns a cancel function). The spec says `{now()}`, but backoff and retry timers must be driven by a fake clock, and faking global timers would also freeze the in-process test server.
- `Transport.connect(handlers)` takes no token: the token travels in the first WebSocket frame, never in the URL.
- `pending-signup` also stores the salt (the server answers `/v1/auth/salt` with a fake salt for a pending account, so the salt cannot be fetched again).
- `logout` republishes the device list first and deletes the device second: `PUT /v1/device-list` needs the device's own token, which `DELETE /v1/devices/:id` destroys.
- A failure of the local store while receiving (a batch that rejects) acknowledges nothing and drops the socket; the reconnect redelivers.
- Sending to your own username, and an empty text, are `invalid_request`. A recipient with no deliverable devices keeps the message `queued` (reason `no_devices`).
- `apps/server/package.json` gains an `exports` map so `client-core` tests can import `buildApp` and the server's test helpers.
- The store holds, per device, `account`, `prekey/signed/<id>`, `prekey/otp/<id>`; see Task 5 for the full key list.

## Review Focus

1. **Lost reply and crash around the POST.** A send whose response is lost, or whose process dies between encrypt and POST, or between POST and the `sent` write, re-sends byte-identical envelopes and the recipient shows the message once; two messages never share a ratchet counter. Tested in Task 11.
2. **Crash or store failure around the acknowledgement.** A batch that fails, or a crash after the batch and before the ack, loses nothing and shows nothing twice. Tested in Tasks 9 and 10.
3. **Hostile or broken server data.** A bundle with an extra device, an older device list, a wrong-shaped 200 body, malformed or oversized WebSocket frames: never an exception out of the client, never a store write. Tested in Tasks 8, 10 and 15.
4. **Text and username edges.** `Bob` and `bob` are one conversation; invalid names, your own name, an empty text, 8 001 units, emoji and lone surrogates behave as specified, locally, with no network call. Tested in Tasks 1 and 11.
5. **Stop, restart and double start.** `stop()` mid-send or mid-receive, `start()` twice, `start()` after `stop()`, a new client on the same store: no duplicate loops, no leaked timers, no lost outbox entry. Tested in Tasks 10 and 11.

---

## File Structure

```
apps/server/package.json                         (modify) exports map for tests
packages/protocol/src/content.ts                 inner message content (encode/decode/padding)
packages/protocol/src/index.ts                   (modify) export content
packages/protocol/test/content.test.ts
packages/client-core/package.json, tsconfig.json, test/tsconfig.json, vitest.config.ts, README.md
packages/client-core/src/index.ts                public exports
packages/client-core/src/types.ts                Store, Transport, Clock, event and public data types
packages/client-core/src/constants.ts            TIMING
packages/client-core/src/errors.ts               OrbitError
packages/client-core/src/clock.ts                systemClock
packages/client-core/src/memory-store.ts         MemoryStore
packages/client-core/src/emitter.ts              Emitter
packages/client-core/src/serial-queue.ts         SerialQueue
packages/client-core/src/fetch-transport.ts      createFetchTransport
packages/client-core/src/state.ts                key builders, record types, read/write helpers
packages/client-core/src/api.ts                  typed server calls over Transport
packages/client-core/src/core.ts                 Core context shared by the modules
packages/client-core/src/prekeys.ts              key generation and upkeep
packages/client-core/src/account.ts              sign-up, login, logout, setup completion
packages/client-core/src/recipients.ts           bundle verification
packages/client-core/src/receive.ts              envelope processing
packages/client-core/src/history.ts              conversations and messages reads
packages/client-core/src/connection.ts           WebSocket manager
packages/client-core/src/outbox.ts               send, outbox loop, state machine
packages/client-core/src/identity.ts             accept / reject / status
packages/client-core/src/devices.ts              device list operations
packages/client-core/src/client.ts               createClient wiring
packages/client-core/test/helpers/               world.ts, totp.ts, fake-clock.ts, crash-store.ts, controlled-transport.ts, raw-peer.ts
packages/client-core/test/*.test.ts
docs/protocol.md                                 (modify) §10
README.md                                        (modify) package list
```

---

### Task 1: Inner message content in `@orbit/protocol`

**Files:**
- Create: `packages/protocol/src/content.ts`
- Modify: `packages/protocol/src/index.ts` (add `export * from './content';`)
- Test: `packages/protocol/test/content.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const CONTENT = { version: 1, maxBodyUnits: 8000, padBucket: 256, idLength: 22 } as const;
  export interface MessageContent { id: string; t: number; kind: 'text'; body: string; syncTo?: string }
  /** Throws RangeError for an invalid field. Output length is a multiple of 256: JSON UTF-8, then 0x80, then zeros. */
  export function encodeContent(c: MessageContent): Uint8Array;
  /** null for anything that is not a valid version-1 text content. Never throws. */
  export function decodeContent(bytes: Uint8Array): MessageContent | null;
  ```
  JSON field names: `{ v: 1, id, t, kind: 'text', body, syncTo? }`. `id` is the unpadded base64url of 16 bytes (22 characters, canonical last character `[AQgw]`); `t` a non-negative safe integer; `body` 1 to 8 000 UTF-16 units and well-formed (no lone surrogate); `syncTo` a lowercase valid username (`normalizeUsername(x) === x`). Unknown extra JSON fields are ignored on decode.

- [ ] **Step 1: Write the failing tests** in `content.test.ts`:
  - `round-trips text with emoji`: `decodeContent(encodeContent(c))` equals `c` for body `'héllo 👋'`, with and without `syncTo: 'bob'`.
  - `pads to 256`: bodies of length 1, 100 and 8 000 (`'a'.repeat`) all encode to a length that is a multiple of 256 and at least 256; the 1-char and the 100-char one are both exactly 256; the last non-zero byte is `0x80`.
  - `encode rejects`: `RangeError` for body `''`, body of 8 001 units, a lone surrogate (`'a\uD800'`), id `'short'`, id with last char `'B'`, `t: -1`, `t: 1.5`, `syncTo: 'Bob'`, `syncTo: 'x'`.
  - `decode returns null` (and never throws) for: `new Uint8Array(0)`; random 1 MiB; valid JSON without the `0x80` marker; non-zero bytes after the marker; marker missing zero padding to a multiple of 256 (length not a multiple); `v: 2`; `kind: 'image'`; JSON array; body `''`; body of 8 001 units; id of the wrong length; `t` as string; `syncTo: 'Bob'`; invalid UTF-8 inside the JSON.
  - `decode ignores unknown extra fields` of a valid content.
  - `random round trip`: 200 random bodies (random length 1 to 300, random BMP and astral characters, no lone surrogates) round-trip.
- [ ] **Step 2: Run** `pnpm --filter @orbit/protocol test -- content` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `content.ts` per the Interfaces block; strict validation with no coercion; use `TextEncoder` and a fatal `TextDecoder`.
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test && pnpm --filter @orbit/protocol typecheck` — expect all pass.
- [ ] **Step 5: Commit** `feat(protocol): inner message content with padding`.

---

### Task 2: Package foundation: interfaces, errors, MemoryStore, emitter, queue

**Files:**
- Create: `packages/client-core/{package.json,tsconfig.json,test/tsconfig.json,vitest.config.ts}`, `src/{index,types,constants,errors,clock,memory-store,emitter,serial-queue}.ts`
- Test: `test/{errors,memory-store,emitter,serial-queue,constants,platform-rules}.test.ts`, `test/setup.ts`
- Modify: root `pnpm-lock.yaml` (run `pnpm install`; commit the lockfile).

**Interfaces:**
- `package.json`: name `@orbit/client-core`, `private`, `type: module`, `exports: { ".": "./src/index.ts" }`, scripts `test` (`vitest run`) and `typecheck` (`tsc --noEmit -p tsconfig.json && tsc --noEmit -p test/tsconfig.json`), dependencies `@orbit/crypto`, `@orbit/protocol` (`workspace:*`), devDependencies `@orbit/server` (`workspace:*`), `@types/node` 22, `vitest` 5.1.2. `tsconfig.json` extends `../../tsconfig.base.json` with `lib: ["ES2022","DOM"]`, `types: []`, `include: ["src"]` (so `src/` cannot use Node globals); `test/tsconfig.json` extends it with `types: ["node"]`, includes `../src` and `.`. `vitest.config.ts`: `setupFiles: ['test/setup.ts']` (awaits `initCrypto()`), `testTimeout: 60000`.
- Produces (all exported from `src/index.ts`):
  ```ts
  // types.ts
  export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): () => void }
  export type StoreOp = { type: 'put'; key: string; value: string } | { type: 'del'; key: string };
  export interface Store {
    get(key: string): Promise<string | undefined>;
    list(prefix: string): Promise<{ key: string; value: string }[]>; // ascending key order
    batch(ops: StoreOp[]): Promise<void>; // atomic and durable when it resolves
  }
  export interface TransportRequest { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; token?: string; body?: unknown }
  export interface TransportResponse { status: number; body: unknown; retryAfterSeconds?: number }
  export interface SocketHandlers { open(): void; frame(text: string): void; close(code: number, reason: string): void; error(): void }
  export interface SocketHandle { send(text: string): void; close(code?: number): void }
  export interface Transport {
    request(req: TransportRequest): Promise<TransportResponse>; // rejects only on network failure
    connect(handlers: SocketHandlers): SocketHandle;
  }
  export interface Message { id: string; conversation: string; direction: 'in' | 'out'; body: string; at: number; cursor: string; status: 'received' | 'queued' | 'sent' | 'failed'; reason?: string }
  export interface ClientEvents {
    message: { message: Message };
    sent: { id: string; conversation: string; status: 'queued' | 'sent' | 'failed'; reason?: string };
    connection: { state: 'connecting' | 'online' | 'offline' };
    identityChanged: { username: string };
    undecryptable: { reason: 'unreadable' | 'unsupported' };
    signedOut: Record<string, never>;
    replaced: Record<string, never>;
    rateLimited: { retryAfterSeconds: number };
  }
  // errors.ts
  export type OrbitErrorCode = ErrorCode | 'network' | 'identity_changed' | 'unknown_recipient' | 'identity_required' | 'not_signed_in' | 'cancelled' | 'invalid_state' | 'bad_response';
  export class OrbitError extends Error { readonly code: OrbitErrorCode; readonly retryAfterSeconds: number | undefined; constructor(code: OrbitErrorCode, retryAfterSeconds?: number) } // message === code
  // clock.ts
  export const systemClock: Clock; // Date.now and globalThis.setTimeout/clearTimeout
  // memory-store.ts
  export class MemoryStore implements Store { /* in-memory Map; batch validates every op first, then applies in order */ }
  // emitter.ts
  export class Emitter<E extends object> { on<K extends keyof E>(name: K, fn: (e: E[K]) => void): () => void; emit<K extends keyof E>(name: K, e: E[K]): void }
  // serial-queue.ts
  export class SerialQueue { run<T>(fn: () => Promise<T>): Promise<T>; idle(): Promise<void> } // jobs never overlap; a rejected job does not block later ones; a job must not call run() on its own queue
  // constants.ts
  export const TIMING: { ... } // every fixed value of the Global Constraints table, named camelCase
  ```

- [ ] **Step 1: Write the failing tests:**
  - `errors`: `new OrbitError('network').message === 'network'`; `instanceof Error`; `retryAfterSeconds` carried; `code` typed.
  - `memory-store`: `get` of a missing key is `undefined`; `list('a/')` returns only keys with that prefix, ascending, and `list('a/')` does not return `a` or `ab/x`; `batch` applies put then del of the same key in order; a batch with a malformed op (e.g. `{type:'put', key:'k'}` with no value, cast) rejects and applies **nothing**; empty batch resolves.
  - `emitter`: handlers run in registration order; the unsubscribe function stops one handler; a throwing handler does not stop the others and `emit` never throws; a handler that unsubscribes itself during `emit` does not skip the next one.
  - `serial-queue`: 50 concurrent `run` calls that each `await` a tick record `active` counts, max 1; results are returned in call order of completion; a rejecting job rejects its own promise only; `idle()` resolves after the last job.
  - `constants`: `TIMING` has the exact values of the Global Constraints table (e.g. `outboxRetryBaseMs === 5000`, `reconnectMaxMs === 30000`, `preKeyLowWater === 20`, `preKeyTopUp === 80`, `signedPreKeyRotateMs === 604_800_000`, `retiredSignedPreKeyKeepMs === 2_678_400_000`, `maxHeldPerContact === 10`, `staleRetries === 3`, `seenTtlMs === 2_592_000_000`, `initialOneTimePreKeys === 100`).
  - `platform-rules`: reads every file under `src/` and fails if any contains `node:`, `Buffer`, `process.`, `console.`, `require(`. (It will keep guarding every later task.)
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test` — expect FAIL.
- [ ] **Step 3: Implement** the files per the Interfaces block. `pnpm install` once to link the workspace and update the lockfile.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm --filter @orbit/client-core typecheck` — expect pass.
- [ ] **Step 5: Commit** `feat(client-core): package skeleton, interfaces, MemoryStore, queue, emitter`.

---

### Task 3: `createFetchTransport`

**Files:**
- Create: `packages/client-core/src/fetch-transport.ts`; modify `src/index.ts`
- Test: `packages/client-core/test/fetch-transport.test.ts`

**Interfaces:**
- Consumes: `Transport`, `TransportRequest`, `SocketHandlers`, `SocketHandle` (Task 2).
- Produces:
  ```ts
  export interface FetchTransportOptions { fetch?: typeof fetch; WebSocket?: typeof WebSocket; requestTimeoutMs?: number /* default 30000 */ }
  export function createFetchTransport(baseUrl: string, opts?: FetchTransportOptions): Transport;
  ```
  `request`: JSON body when `body` is given (`content-type: application/json`), `authorization: Bearer <token>` when `token` is given, resolves every HTTP response (`body` is the parsed JSON, or `undefined` for 204 or an unparsable body, `retryAfterSeconds` from the `retry-after` header when it is a non-negative integer), rejects (with any `Error`) on network failure or timeout (an `AbortController`). `connect`: opens `ws(s)://<host>/v1/messages/ws` derived from `baseUrl`, maps events to the handlers (`open`, text `message` → `frame`; a non-string message is ignored; `close` → `(code, reason)`; `error` → `error()`), `send` and `close(code?)` pass through.

- [ ] **Step 1: Write the failing tests** using a fake `fetch` and a fake `WebSocket` class injected through the options:
  - 200 with JSON; 204 → `body: undefined`; 500 with HTML body → resolves `{status: 500, body: undefined}`; 429 with `retry-after: 7` → `retryAfterSeconds: 7`; `retry-after: abc` → undefined.
  - request has bearer header only when `token` is given; POST body is the JSON string; path is joined to `baseUrl` with and without a trailing slash on `baseUrl`.
  - fetch throwing → `request` rejects; a fetch that never resolves rejects after `requestTimeoutMs` (use 20 ms) and the abort signal fired.
  - `connect` builds `ws://host:port/v1/messages/ws` from `http://host:port` and `wss://` from `https://`; frames, close codes and `send` pass through; a binary message is ignored.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- fetch-transport` — expect FAIL.
- [ ] **Step 3: Implement** `createFetchTransport` as specified.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): fetch/WebSocket transport`.

---

### Task 4: Test harness: world, TOTP, fake clock, crash store, controlled transport

**Files:**
- Modify: `apps/server/package.json` (add `"exports": { "./app": "./src/app.ts", "./hasher": "./src/hasher.ts", "./testing/*": "./test/helpers/*.ts" }`)
- Create: `packages/client-core/test/helpers/{world,totp,fake-clock,crash-store,controlled-transport}.ts`
- Test: `packages/client-core/test/helpers.test.ts`

**Interfaces:**
- Consumes: server `buildApp`, `createInlineHasher`, `testConfig`, `createTestDatabase`, server `FakeClock`; `createFetchTransport`.
- Produces (test-only; names are what later tasks import):
  ```ts
  // totp.ts: independent RFC 6238 implementation with node:crypto, SHA-1, 6 digits, 30 s
  export function totpCode(base32Secret: string, atMs: number): string;
  // fake-clock.ts
  export class FakeClock implements Clock {
    constructor(start?: number); now(): number; setTimeout(fn: () => void, ms: number): () => void;
    advance(ms: number): Promise<void>; // fires due timers in order (timers they schedule included), awaiting a macrotask turn after each
    pendingTimers(): number;
  }
  // crash-store.ts
  export class CrashStore implements Store {
    constructor(inner?: Store);
    readonly batches: StoreOp[][];            // every batch that was attempted, in order (including failed ones)
    failBatch(match: (ops: StoreOp[]) => boolean, times?: number): void; // the next matching batch rejects with Error('crash') and writes nothing
    failAfterBatch(match: (ops: StoreOp[]) => boolean): void;             // the matching batch is written, then rejects with Error('crash')
    snapshot(): Promise<Record<string, string>>;
  }
  // controlled-transport.ts: wraps a Transport
  export class ControlledTransport implements Transport {
    constructor(inner: Transport);
    readonly log: { method: string; path: string; body: unknown; status?: number; response?: unknown }[];
    onRequest(match: (r: TransportRequest) => boolean, action: 'pass' | 'fail-before' | 'fail-after' | { respond: TransportResponse } | ((res: TransportResponse) => TransportResponse), times?: number): void;
      // fail-before: reject without sending; fail-after: send, discard the reply, reject; function: rewrite the real reply
    dropSocket(): void;            // close the current WebSocket from the client side without a close frame (code 1006 to the handlers)
    swallowOutgoingFrames(match: (text: string) => boolean): void;
    injectFrame(text: string): void; // deliver a frame to the current handlers as if the server sent it
    sockets(): number;             // sockets opened so far
  }
  // world.ts
  export interface TestClient { client: OrbitClient; core: Core; store: CrashStore; transport: ControlledTransport; clock: FakeClock; username: string; password: string; totpSecret: string | null } // client and core exist from Task 6 on
  export interface World {
    url: string; db: TestDatabase; serverClock: FakeClock;
    makeTransport(): ControlledTransport;
    nextTotp(secret: string): string;   // advances the server clock by 30 s, then returns the code for it
    close(): Promise<void>;             // closes sockets, app and drops the database
  }
  export async function createWorld(overrides?: Partial<Config>): Promise<World>;
  ```
  The world builds the app with `createInlineHasher`, `testConfig`, `FakeClock` as the server clock, `logStream` captured to `world.serverLog: string[]`, listens on port 0, creates a fresh database per world. `world.newClient(name?)` and `world.addDevice` are added in Task 6, `world.rawSend` in Task 10.

- [ ] **Step 1: Write the failing tests** (`helpers.test.ts`):
  - `totpCode` matches the RFC 6238 SHA-1 vectors: secret `'12345678901234567890'` (base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`) at 59 000 ms gives `287082` (the 6-digit tail of `94287082`) and at 1 111 111 109 000 ms `081804`.
  - `FakeClock`: a timer set for 100 ms fires after `advance(100)`, not after `advance(99)`; a cancelled timer never fires; a timer scheduled by a firing timer within the advanced window also fires; `pendingTimers()` counts live timers.
  - `CrashStore`: `failBatch` rejects and leaves the inner store unchanged and `batches` records the attempt; `failAfterBatch` writes then rejects; once-only by default; `snapshot` equals the inner content.
  - `ControlledTransport`: `fail-before` rejects without the server seeing the request; `fail-after` reaches the server (check via `GET /v1/health` count in `log`) and still rejects; a function action rewrites the response; `log` records status and parsed body.
  - `createWorld` smoke: `GET /v1/health` through `world.makeTransport()` is `200 {ok:true}`; two worlds run side by side with different databases; `world.close()` leaves no open handle (the test process exits).
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- helpers` — expect FAIL. (Needs `TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres`; `pg_ctlcluster 16 main start` first.)
- [ ] **Step 3: Implement** the helpers and the server `exports` map; run `pnpm install` if the lockfile needs it.
- [ ] **Step 4: Run** `pnpm -r typecheck` and the helper tests — pass; the server's own suite is untouched (`pnpm --filter @orbit/server test` still passes).
- [ ] **Step 5: Commit** `test(client-core): world, TOTP, fake clock, crash store, controlled transport`.

---

### Task 5: State records and API client

**Files:**
- Create: `packages/client-core/src/{state,api,core}.ts`; modify `src/index.ts`
- Test: `packages/client-core/test/{state,api}.test.ts`

**Interfaces:**
- Consumes: `Store`, `StoreOp`, `Transport`, `Clock`, `OrbitError`, `Emitter`, `SerialQueue`.
- Produces:
  ```ts
  // state.ts: base64 fields are unpadded base64url strings
  export const keys: {
    account: 'account'; pendingSignup: 'pending-signup';
    signedPreKey(id: number): string;      // 'prekey/signed/<id padded to 10 digits>'
    oneTimePreKey(id: number): string;     // 'prekey/otp/<id padded to 10 digits>'
    signedPreKeyPrefix: 'prekey/signed/'; oneTimePreKeyPrefix: 'prekey/otp/';
    contact(u: string): string; contactPrefix: 'contact/';
    session(u: string, deviceId: number): string; sessionPrefix(u: string): string;  // 'session/<u>/' (deviceId padded 10)
    message(conv: string, at: number, id: string): string;  // 'message/<conv>/<at padded 15>-<id>'
    messagePrefix(conv: string): string;
    seen(sender: string, id: string): string; seenPrefix: 'seen/';
    outbox(at: number, id: string): string; outboxPrefix: 'outbox/';  // 'outbox/<at padded 15>-<id>'
    held(u: string, n: number): string; heldPrefix(u: string): string;  // n padded 6
  };
  export interface AccountRecord {
    v: 1; username: string; identityPrivateKey: string /* 64-byte Ed25519 secret */;
    deviceId: number | null; token: string | null;
    setup: 'complete' | 'keys' | 'list';          // which login steps remain
    nextSignedPreKeyId: number; nextOneTimePreKeyId: number;
    leftoverDeviceId: number | null;              // a device id a failed logout could not remove
    backupVersion: number;
  }
  export interface SignedPreKeyRecord { id: number; privateKey: string; publicKey: string; signature: string; createdAt: number; retiredAt: number | null }
  export interface OneTimePreKeyRecord { id: number; privateKey: string; publicKey: string }
  export interface PendingSignupRecord { v: 1; username: string; salt: string; identityPrivateKey: string; backup: string; createdAt: number }
  export interface ContactRecord {
    v: 1; username: string;
    identityKey: string | null;                   // pinned; null until first seen
    state: 'trusted' | 'changed';
    changedKey: string | null;                    // the new key while state is 'changed'
    listVersion: number; deviceIds: number[];     // cache from the last verified bundle
    heldCount: number; nextHeld: number;
    lastMessage: { at: number; id: string } | null;
  }
  export interface MessageRecord { v: 1; id: string; conversation: string; direction: 'in' | 'out'; body: string; at: number; status: Message['status']; reason: string | null }
  export interface SeenRecord { t: number }
  export interface HeldRecord { envelope: string; at: number }
  export interface OutboxLeg { target: string; syncTo?: string; version: number; envelopes: { deviceId: number; envelope: string }[]; done: boolean }
  export interface OutboxRecord { v: 1; id: string; at: number; to: string; legs: OutboxLeg[]; attempts: number; nextAttemptAt: number; reason: string | null; staleStreak: number }

  export function put(key: string, value: unknown): StoreOp;          // JSON.stringify
  export function del(key: string): StoreOp;
  export async function readJson<T>(store: Store, key: string): Promise<T | undefined>; // OrbitError('invalid_state') on corrupt JSON
  export async function listJson<T>(store: Store, prefix: string): Promise<{ key: string; value: T }[]>;
  export async function loadAccount(store: Store): Promise<AccountRecord | undefined>;
  export async function requireSignedIn(store: Store): Promise<AccountRecord & { deviceId: number; token: string }>; // OrbitError('not_signed_in')
  export function newContact(username: string): ContactRecord;

  // api.ts
  export type SendOutcome =
    | { kind: 'ok' } | { kind: 'stale' } | { kind: 'not_found' } | { kind: 'queue_full' }
    | { kind: 'rate_limited'; retryAfterSeconds: number } | { kind: 'busy' } | { kind: 'server' }
    | { kind: 'unauthorized' } | { kind: 'rejected'; status: number } | { kind: 'network' };
  export class Api {
    constructor(transport: Transport, getToken: () => Promise<string | null>, onUnauthorized: () => void);
    // typed calls; throw OrbitError (server code, 'network', or 'bad_response' for a wrong-shaped 2xx body)
    challenge(): Promise<SignupChallengeResponse>;
    createAccount(req: CreateAccountRequest): Promise<CreateAccountResponse>;
    confirmAccount(req: ConfirmAccountRequest): Promise<SessionResponse>;
    salt(username: string): Promise<Bytes>;
    login(req: LoginRequest): Promise<SessionResponse>;
    devices(): Promise<DevicesResponse>;
    deleteDevice(id: number): Promise<void>;
    putDeviceList(list: SignedDeviceListWire): Promise<number>;
    putKeys(req: PutKeysRequest): Promise<number>;
    keyCount(): Promise<number>;
    bundle(username: string): Promise<BundleResponse>;       // 404 → OrbitError('unknown_recipient')
    send(username: string, req: SendMessagesRequest): Promise<SendOutcome>; // never throws
  }
  // core.ts
  export interface Core { store: Store; api: Api; clock: Clock; events: Emitter<ClientEvents>; queue: SerialQueue }
  ```
  `Api` maps an error body `{error: code}` to `OrbitError(code, retryAfterSeconds)`; an unknown or missing code on a non-2xx becomes `bad_response`; a 401 on a request that carried a token calls `onUnauthorized` once before throwing/returning. A 2xx body that fails a strict shape check (right types, arrays of the right element types, base64url fields decode) is `bad_response`.

- [ ] **Step 1: Write the failing tests:**
  - `state`: key builders zero-pad so `message/bob/…` keys sort chronologically across `999_999_999_999` → `1_000_000_000_000`; `messagePrefix('bob')` does not match `message/bobby/…` keys in a `MemoryStore.list`; `sessionPrefix('bob')` likewise; ids sort numerically (`prekey/otp/2` before `prekey/otp/10`); `put`/`readJson` round-trip every record type; `readJson` of `'{bad'` rejects `invalid_state`; `requireSignedIn` rejects `not_signed_in` with no account, and when `token` is null.
  - `api` (fake `Transport` returning canned responses): every typed call returns the parsed body for a valid 200; `{error:'invalid_credentials'}` 401 → `OrbitError('invalid_credentials')`; 429 with `retryAfterSeconds: 9` carries it; a transport rejection → `OrbitError('network')`; 200 with `[]`, `null`, `{}`, a string where a number is expected, or a non-base64url key → `bad_response` for each of `devices`, `bundle`, `keyCount`, `confirmAccount`; `bundle` 404 → `unknown_recipient`; 401 with token calls `onUnauthorized` exactly once, 401 on an untokened call does not; `send` returns `ok` for 204, `stale` for 409 `stale_device_list`, `not_found` 404, `queue_full` 429 `queue_full`, `rate_limited` 429 with retry seconds (default 1 when header missing), `busy` 503 `busy`, `server` for 500, `unauthorized` 401, `rejected` for 400 and 413, `network` on rejection; a 204 with a body and a 200 are `ok`.
- [ ] **Step 2: Run** the two test files — expect FAIL.
- [ ] **Step 3: Implement** `state.ts`, `api.ts`, `core.ts`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): state records and API client`.

---

### Task 6: Account lifecycle: sign-up, login, logout

**Files:**
- Create: `packages/client-core/src/{account,prekeys,client}.ts`; modify `src/index.ts`, `test/helpers/world.ts` (add `world.newClient(name?: string): TestClient` with a fresh `CrashStore(MemoryStore)`, `ControlledTransport`, `FakeClock` and a generated username and password, and `world.addDevice(base: TestClient): Promise<TestClient>`, which copies the base account's identity into a new store with token and deviceId null and logs in with `base.totpSecret`)
- Test: `packages/client-core/test/account.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 5; `@orbit/crypto` (`generateIdentityKeyPair`, `identityFromPrivateKey`, `derivePasswordAuthKey`, `deriveRecoveryKeys`, `generateRecoveryCode`, `encryptBackup`, `generateSignedPreKey`, `generateOneTimePreKeys`, `signDeviceList`, `verifyDeviceList`, `solvePow`, `randomBytes`, `initCrypto`).
- Produces:
  ```ts
  // client.ts
  export interface ClientOptions { store: Store; transport: Transport; clock?: Clock }
  export interface AccountStatus { state: 'signed_out' | 'pending_signup' | 'signed_in'; username?: string; deviceId?: number }
  export interface OrbitClient {
    init(): Promise<void>;                     // initCrypto(); loads state; no network
    account: {
      signUpBegin(a: { username: string; password: string }): Promise<{ recoveryCode: string; totp: { secret: string; otpauthUri: string } }>;
      signUpConfirm(a: { password: string; code: string }): Promise<void>;
      login(a: { username: string; password: string; code: string }): Promise<void>;
      logout(o?: { wipe?: boolean }): Promise<void>;
      status(): Promise<AccountStatus>;
    };
    on<K extends keyof ClientEvents>(name: K, fn: (e: ClientEvents[K]) => void): () => void;
    // later tasks add: start, stop, send, conversations, messages, identity, devices, retry, discard
  }
  export function createClient(o: ClientOptions): OrbitClient;
  export function createClientInternals(o: ClientOptions): { client: OrbitClient; core: Core }; // createClient is its `.client`; tests use `core`
  // account.ts (internal, used by later tasks)
  export async function completeSetup(core: Core): Promise<void>;   // finishes 'keys' then 'list' steps; idempotent
  export async function localSignOut(core: Core): Promise<void>;     // token/deviceId/sessions/prekeys/held/stored envelopes removed; identity, contacts, messages kept
  // prekeys.ts
  export function generateDeviceKeys(identity: IdentityKeyPair, nextSignedId: number, nextOtpId: number, now: number): { signed: SignedPreKeyRecord; otps: OneTimePreKeyRecord[]; nextSignedPreKeyId: number; nextOneTimePreKeyId: number; putKeysRequest: PutKeysRequest };
  ```
  Behaviour (all from the spec §4.10, with the plan's decisions): `signUpBegin` validates the username (`normalizeUsername`, else `OrbitError('invalid_request')` before any request) and a non-empty password, generates salt, recovery code, identity, derives keys, encrypts the backup (`{v:1, identityPrivateKey}` JSON via `encryptBackup`), fetches and solves the challenge, posts `/v1/accounts`, stores `pending-signup` (username, salt, identity private key, encrypted backup; never the password or recovery code) and returns the recovery code and totp. `signUpConfirm` needs `pending-signup` (`invalid_state` otherwise), re-derives `authKey` from password and stored salt, posts `/v1/accounts/confirm` with signed prekey id 1, 100 one-time prekeys (ids from 1), the signed device list `[1]` v1 and the backup; on success one batch writes `account` (deviceId, token, `setup: 'complete'`), the signed prekey, the one-time prekeys and deletes `pending-signup`; on any error the pending record stays. `login` requires a stored identity for that username with no token (`identity_required` before any request when the store has none or another username; `invalid_state` when already signed in): fetch salt, derive, `POST /v1/login`; one batch stores token, deviceId, new signed prekey and 100 one-time prekeys (private halves) with `setup: 'keys'`; then `completeSetup`: `PUT /v1/keys`, set `setup: 'list'`, `GET /v1/devices`, verify the stored list with the identity (`verifyDeviceList(identityKey, list, 0)`; a missing list is version 0, empty), publish a list at version + 1 with ids = (listed ∪ {own id}) ∖ {`leftoverDeviceId`} restricted to ids present in `devices` rows, retry on `stale_device_list` up to 3 times (re-reading), then set `setup: 'complete'` and `leftoverDeviceId: null`. `logout`: if signed in and other devices exist, republish the list without this device (3 attempts on 409); then `DELETE /v1/devices/<id>`; on a network failure at either step the local logout still completes and `leftoverDeviceId` records the id; then `localSignOut`. `logout({wipe:true})` also removes every key in the store. `localSignOut` also sets each outbox leg's `envelopes` to `[]`.

- [ ] **Step 1: Write the failing tests** (real server, `createWorld`, `world.newClient`):
  - `sign-up end to end`: `signUpBegin` → `nextTotp(secret)` → `signUpConfirm` → `status()` is `{signed_in, deviceId: 1}`; via the account's token `GET /v1/devices` shows list v1 `[1]`; `GET /v1/keys/count` is 100.
  - `password and recovery code are never stored`: after `signUpBegin` and after confirm, no value in `store.snapshot()` contains the password, the recovery code or its normalised form.
  - `begin, reload, confirm`: a second client over the same store finishes the sign-up; `status()` between is `pending_signup`.
  - `wrong code`: `signUpConfirm` with `'000000'` rejects `invalid_credentials`, `pending-signup` remains, a retry with a right code succeeds.
  - `invalid username`, `password ''`: `invalid_request`, zero requests in the transport log.
  - `username taken`: second sign-up of the same name rejects `username_unavailable`.
  - `second device login`: copy the `account` record's identity into a fresh store (token and deviceId null, setup 'complete'); `login` → status `signed_in` with deviceId 2; server list is v2 `[1, 2]`, verified with the identity; key count for device 2 is 100.
  - `login without identity`: fresh empty store → `identity_required`, zero requests; a store holding another user's identity likewise.
  - `login wrong code / wrong password`: `invalid_credentials`, store snapshot unchanged.
  - `login resumes`: block the first `PUT /v1/device-list` (`fail-before`); `login` rejects `network`; the account record has `setup: 'list'` and a token; `completeSetup(client core)` (from `createClientInternals`) finishes it and the server list is `[1,2]`.
  - `logout`: from device 2: server list v3 `[1]`, device row gone, old token → 401 on `GET /v1/devices`; local record has token null, no sessions, no prekeys, identity kept; `status()` is `signed_out`.
  - `logout offline`: block `DELETE`/`PUT` with `fail-before`; `logout` resolves; `leftoverDeviceId` is set; the next `login` publishes a list without that id.
  - `logout({wipe:true})`: `store.snapshot()` is `{}`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- account` — expect FAIL.
- [ ] **Step 3: Implement** `account.ts`, `prekeys.ts`, `client.ts`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): sign-up, login, logout`.

---

### Task 7: Prekey upkeep

**Files:**
- Modify: `packages/client-core/src/prekeys.ts`
- Test: `packages/client-core/test/prekeys.test.ts`

**Interfaces:**
- Consumes: `Core`, `generateDeviceKeys`, `Api.keyCount`, `Api.putKeys`.
- Produces: `export async function ensurePreKeys(core: Core): Promise<void>` (must run inside `core.queue` or be called by something that does; it never calls `queue.run` itself). Rules: if `keyCount() < TIMING.preKeyLowWater`, generate `preKeyTopUp` one-time prekeys from `nextOneTimePreKeyId`, **write them (and the advanced counter) to the store in one batch before uploading**, then `PUT /v1/keys`. If the newest signed prekey is older than `signedPreKeyRotateMs`, generate the next signed prekey, store it and mark the previous `retiredAt = now` in one batch, then upload it. Delete signed prekeys whose `retiredAt` is older than `retiredSignedPreKeyKeepMs`. A failed upload leaves the stored keys in place and rethrows.

- [ ] **Step 1: Write the failing tests** (real server; client clock is a `FakeClock`):
  - `tops up when low`: delete all but 5 rows of the device's `one_time_prekeys` in the test database; `ensurePreKeys` → server count is 85; the 80 new private keys are in the store and their ids continue from 101.
  - `does nothing when enough`: count 100 → no `PUT /v1/keys` in the transport log, store unchanged.
  - `keys are stored before the upload`: `fail-before` the `PUT /v1/keys`; the call rejects `network`, the 80 private keys are already stored; a second call uploads the next 80 with new ids, no `duplicate_prekey`.
  - `rotates after 7 days`: advance the client clock `604_800_000 + 1`; after `ensurePreKeys` the server serves a new signed prekey id (read it from a bundle fetch by another account), the old record has `retiredAt` set and is still in the store.
  - `old signed prekey still works`: a hand-built envelope sealed to the *old* signed prekey (using the earlier public key) still opens at day 8 (checked in Task 9's receive tests; here assert the old private key is stored).
  - `prunes after 31 days`: advance 31 days + 1 ms after the retirement; the old signed prekey record is gone, the current one stays.
  - `rotation upload failure`: block the PUT; the call rejects, the new signed prekey is stored; the next call retries the upload of the same key (no third key is generated).
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- prekeys` — expect FAIL.
- [ ] **Step 3: Implement** `ensurePreKeys` in `prekeys.ts`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): prekey top-up and signed prekey rotation`.

---

### Task 8: Bundle verification

**Files:**
- Create: `packages/client-core/src/recipients.ts`; modify `src/index.ts`
- Test: `packages/client-core/test/recipients.test.ts`

**Interfaces:**
- Consumes: `OrbitError`, `BundleResponse`, `@orbit/crypto` (`verifyDeviceList`, `verifyPreKeyBundle`, `fromBase64Url`, `equal`, `Bytes`, `DeviceList`, `PreKeyBundle`).
- Produces:
  ```ts
  export interface VerifiedDevice { deviceId: number; bundle: PreKeyBundle }
  export type BundleVerdict =
    | { kind: 'ok'; identityKey: Bytes; list: DeviceList; devices: VerifiedDevice[] }
    | { kind: 'changed'; identityKey: Bytes };   // the pinned key differs; the list verified under the NEW key, nothing else was trusted
  /** Pure. Throws OrbitError('bad_response') for any malformed, unverifiable or inconsistent bundle; never any other error type. */
  export function verifyBundle(username: string, pinned: Bytes | undefined, cachedListVersion: number, wire: unknown): BundleVerdict;
  ```
  Rules: the wire value is shape-checked first (all fields present with the right types, ids integers in range, base64url decodes, identity key 32 bytes); `list.username` must equal `username` (normalised); the list is verified with `verifyDeviceList(identityKey, signed, cachedListVersion)` (an older version is `bad_response`, an equal one is accepted); when `pinned` is defined and differs, the list must still verify under the new key, then `changed`; device entries must have unique ids, all contained in `list.deviceIds` (a listed device missing from the bundle is accepted: it has no signed prekey), each passes `verifyPreKeyBundle`; a one-time prekey id without key (or the reverse) is `bad_response`; an empty `devices` array is `ok` with no devices.

- [ ] **Step 1: Write the failing tests** (hand-built bundles using `@orbit/crypto`; `makeBundle(identity, username, version, deviceIds, opts)` helper in the test):
  - `ok`: two devices, with and without a one-time prekey → `kind 'ok'`, `devices` carry usable `PreKeyBundle`s (`createInitiatorSession` accepts them).
  - `first sight` (pinned undefined) accepted; `pinned equal` accepted; `pinned different` with a list signed by the new key → `{kind:'changed'}`; `pinned different` with a list signed by a third key → `bad_response`.
  - `older list` than `cachedListVersion` → `bad_response`; equal version → ok.
  - `list for another username` → `bad_response`.
  - `extra device` not in the list → `bad_response`; `duplicate device entries` → `bad_response`; a listed device missing from `devices` → ok.
  - `bad signed prekey signature`, `signed prekey signed by another identity` → `bad_response`.
  - `one-time prekey id without key` and `key without id` → `bad_response`.
  - `garbage`: `null`, `[]`, `{}`, `'x'`, 42, `identityKey: 5`, `identityKey` of 31 bytes, `devices: {}`, device with `deviceId: -1` or `1.5` or `2**33`, `publicKey: 'not*base64'` → every one throws exactly `OrbitError('bad_response')` (assert `instanceof OrbitError` and code) and nothing else.
  - `empty devices` → ok, `devices: []`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- recipients` — expect FAIL.
- [ ] **Step 3: Implement** `verifyBundle`; wrap every crypto call so a `CryptoError` becomes `bad_response`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): bundle and device list verification`.

---

### Task 9: Receive path and history reads

**Files:**
- Create: `packages/client-core/src/{receive,history}.ts`, `test/helpers/raw-peer.ts`; modify `src/client.ts`, `test/helpers/world.ts`
- Test: `packages/client-core/test/receive.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 8; `openSealedSender`, `decryptPreKeyMessage`, `sessionDecrypt`, `serializeSession`, `deserializeSession`, `MessageType`, `decodeContent`.
- Produces:
  ```ts
  // receive.ts
  export type ReceiveOutcome = 'stored' | 'duplicate' | 'dropped' | 'held';
  /** Runs inside core.queue (callers wrap it). Resolves for every envelope that is now safe to acknowledge; rejects only when the store fails (then do NOT acknowledge). */
  export async function processEnvelope(core: Core, envelope: Bytes, opts?: { heldKey?: string }): Promise<ReceiveOutcome>;
  // history.ts
  export async function conversationsOf(store: Store): Promise<{ username: string; last: Message | null; identity: 'trusted' | 'changed' }[]>; // newest first
  export async function messagesOf(store: Store, username: string, o?: { before?: string; limit?: number }): Promise<Message[]>; // ascending; limit default 50; `before` is a Message.cursor
  // client.ts gains: conversations(), messages(username, o?)  (username normalised; invalid → OrbitError('invalid_request'))
  // raw-peer.ts (test): a hand-driven second identity
  export class RawPeer {
    constructor(username: string, deviceId?: number); readonly identity: IdentityKeyPair;
    bundleOf(store: Store): Promise<PreKeyBundle>;  // reads the client's account, newest signed prekey and one one-time prekey from its store
    first(bundle: PreKeyBundle, text: string, o?: { id?: string; syncTo?: string; senderUsername?: string }): { envelope: Bytes; id: string };
    next(text: string, o?: ...): { envelope: Bytes; id: string };   // type-1 follow-up on the same session
    raw(content: Uint8Array, ...): ...                               // arbitrary plaintext, for invalid-content tests
  }
  ```
  Behaviour (spec §4.5, §4.8): open the sealed envelope with the account identity; reject (drop) type 3, an invalid sender username, a type-1 message with no session for `(sender, deviceId)`, content that fails `decodeContent` (`unsupported`) or decryption (`unreadable`), reporting each once through `undecryptable`. For type 2, `decryptPreKeyMessage` with `PreKeyLookup` built from the stored signed prekeys (current and retired) and one-time prekeys; a type-2 message from a different base key replaces that device's session. Identity: no contact → pin the sender's key (a stranger's first key; the claim is unverified); contact pinned and equal → continue; pinned and different → **held** (see below), the one-time prekey is not consumed; messages from the account's own username require the sender key to equal the account identity (else dropped) and `syncTo` set (else dropped), are stored as outgoing `sent` messages in conversation `syncTo` and never touch that contact's pin. Dedup: `seen/<sender>/<id>`; a repeated id or a `duplicate_message` from the ratchet → `duplicate` (the session advance is still written when the ratchet advanced). The success path is **one `batch`**: session put, message put, seen put, delete used one-time prekey, contact put (pin, `lastMessage`); the `message` event fires after the batch resolves. Held: only when the pinned key differs: contact → `state: 'changed'`, `changedKey` = new key, `identityChanged` event once (only on the transition), envelope bytes stored at `held/<u>/<nextHeld>` (at most `maxHeldPerContact`; further ones return `dropped`), outcome `held`. `opts.heldKey` deletes that held record in the success batch. A `seen` older than `seenTtlMs` is removed at most once per `processEnvelope` call chain (prune lazily: at most one `list('seen/')` per hour of clock time).

- [ ] **Step 1: Write the failing tests** (a signed-up client from `world.newClient`, `RawPeer` as the sender; no server involved, `processEnvelope` called through `core.queue.run`):
  - `first message from a stranger`: type 2 → `stored`; `messages('peer')` returns it (`direction 'in'`, `status 'received'`); contact pinned to the peer's key; the used one-time prekey record is gone; `message` event fired once with the same message.
  - `follow-up is type 1`; `10 messages in order` appear in order; `conversations()` lists the peer first with `last` set.
  - `single batch`: the successful receive appears in `CrashStore.batches` as exactly one batch containing a session put, a message put, a seen put, an otp delete and a contact put.
  - `store failure before the batch`: `failBatch` once → `processEnvelope` rejects, the store is unchanged (`snapshot` equal), no event; a second call with the same bytes succeeds with exactly one message (**Review Focus 2**).
  - `replay`: the same envelope again → `duplicate`, still one message, no second event.
  - `same message id in a new envelope` → `duplicate`.
  - `garbage`: random 200 bytes; a sealed envelope for another identity; truncated envelope; type-1 message from an unknown device; type-3; content with `v: 2`; content `kind: 'image'`; invalid sender username (`'Bob!'`) → each `dropped`, one `undecryptable` event each with the right reason, store snapshot unchanged except nothing written.
  - `sender name case`: sender claims `'PeerUser'` → stored under `peeruser`.
  - `own sync copy`: a `RawPeer` sharing the account's identity with deviceId 2 sends content with `syncTo: 'bob'` → stored as `out`/`sent` in conversation `bob`, the contact `bob` pin untouched; without `syncTo` → dropped; with a different identity but the account's username → dropped.
  - `identity change is held`: pin the peer; a second `RawPeer` with the same username and a different identity sends a type-2 → `held`, `identityChanged` once, held record stored, one-time prekey **not** deleted, `messages('peer')` unchanged; the next 9 hold, the 11th returns `dropped`; only one `identityChanged` event in total.
  - `old signed prekey`: rotate (Task 7) at day 8; a message built from the pre-rotation bundle still decrypts; after the 31-day prune it is `dropped` with `unreadable`.
  - `seen markers are pruned`: after 30 days + 1 h on the client clock, the next received message removes the older `seen/` keys and keeps the new one.
  - `history`: `messages` with `limit: 2` and `before` pages correctly; `Bob` and `bob` read the same conversation; an invalid username → `invalid_request`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- receive` — expect FAIL.
- [ ] **Step 3: Implement** `receive.ts`, `history.ts`, `RawPeer`, the client wiring.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): receive path with atomic store-then-acknowledge`.

---

### Task 10: Connection, delivery and reconnect

**Files:**
- Create: `packages/client-core/src/connection.ts`; modify `src/client.ts`, `test/helpers/world.ts` (add `world.rawSend(from: TestClient, peer: RawPeer, to: TestClient, text: string, o?): Promise<{ id: string }>`: using `from`'s stored token it fetches `to`'s bundle over HTTP, builds the envelope with `peer.first` or `peer.next` and POSTs it with the bundle's list version; `from` only lends its account token, it need not be started)
- Test: `packages/client-core/test/connection.test.ts`

**Interfaces:**
- Consumes: `processEnvelope`, `completeSetup`, `ensurePreKeys`, `localSignOut`, `Core`, `Transport.connect`, `WS_CLOSE`, `LIMITS.maxAckIds`.
- Produces:
  ```ts
  // client.ts gains
  start(): Promise<void>;   // OrbitError('not_signed_in') when not signed in; idempotent; completes setup, tops up keys, connects
  stop(): Promise<void>;    // idempotent; closes the socket (1000), cancels every timer, awaits the queue; no event or request after it resolves
  // connection.ts
  export class Connection {
    constructor(core: Core, hooks: { onSignedOut(): void; onReplaced(): void; onOnline(): void });
    start(): void; stop(): Promise<void>;
  }
  ```
  Behaviour (spec §4.9): on `open` send `{type:'auth', token}`; on `ready` set `online` (emit `connection` events `connecting` → `online` / `offline`); `envelope` frames are processed one at a time through `core.queue` (decode the base64url; an undecodable envelope is acknowledged and dropped); after each `processEnvelope` resolves the id is acknowledged, in frames of at most 100 ids, only ids received on this socket; `queue_empty` triggers `ensurePreKeys` (errors are swallowed and retried at the next reconnect; a `rate_limited` error emits `rateLimited`). Frames are parsed strictly; anything else (binary, bad JSON, unknown type, wrong field types, oversized text over 1 MiB) is ignored. A store failure in `processEnvelope` closes the socket without acknowledging that id (reconnect redelivers). Close handling: 4001/4002 → `localSignOut` and `signedOut` event, no reconnect; 4000 → `replaced`, no reconnect; all others and a failed connect → reconnect after `min(reconnectBaseMs·2^n, reconnectMaxMs)` plus up to 20 % jitter, `n` reset after a connection that stayed up `stableConnectionMs`; no `ready` within `readyTimeoutMs` closes and reconnects. All timers use `core.clock.setTimeout`. `start()` after `stop()` works; two `start()` calls open one socket.

- [ ] **Step 1: Write the failing tests** (real server; a `RawPeer` client posts real envelopes through `POST /v1/messages/<name>` after fetching the receiver's bundle; use the receiver's `FakeClock` for backoff):
  - `receives while online`: peer posts one message; the client stores it and `messages()` returns it; the server's queue for the device is empty afterwards (query `envelopes` in the test database).
  - `offline recipient receives on connect`: three messages posted before `start()`; after `start()` all three are stored in order and the queue is empty.
  - `acks are batched and capped`: 250 queued envelopes: every `ack` frame in the transport log has at most 100 ids, the union is exactly the delivered ids, the queue ends empty (use `ControlledTransport` frame logging; add `frames()` to its log).
  - `no ack before the batch`: `CrashStore.failBatch` for the first receive: the queue still holds that envelope after the socket drop; after the reconnect (advance the fake clock) it is delivered, stored once, acknowledged (**Review Focus 2**).
  - `crash after the batch before the ack`: `swallowOutgoingFrames` drops the ack, `stop()`, then a **new client over the same store**: the redelivered envelope is `duplicate`, acknowledged, still one message.
  - `reconnect with backoff`: `dropSocket()` → `connection` goes `offline`; no new socket until the fake clock advances ≥ 1 s; a second immediate drop doubles the wait (check `sockets()` after `advance(1000)`, `advance(2000)`); after a connection stayed up 10 s the delay resets; the wait never exceeds 30 s × 1.2.
  - `4001 signs out`: delete the device on the server (another device or direct `DELETE`): `signedOut` fires, `status()` is `signed_out`, no reconnect (`sockets()` stays).
  - `4000 replaced`: a second client over a copy of the same store connects with the same token → the first emits `replaced` and does not reconnect.
  - `hostile frames`: `injectFrame` with binary-like text, `'{'`, `'[]'`, `'null'`, `{"type":"envelope"}`, `{"type":"envelope","id":"x","envelope":5}`, `{"type":"ready","extra":1}`, a 2 MiB string → no exception, no store write, no `undecryptable`, the client stays online (**Review Focus 3**).
  - `start/stop/start`: after `stop()`, `fakeClock.pendingTimers() === 0` and `world`'s open-socket count for the account is 0; `start()` again receives a new message; two `start()` calls produce one socket; `start()` when signed out rejects `not_signed_in` (**Review Focus 5**).
  - `completes setup on start`: a login that failed at the list step (Task 6) is completed by `start()`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- connection` — expect FAIL.
- [ ] **Step 3: Implement** `connection.ts` and the client wiring.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): WebSocket delivery, acknowledgement and reconnect`.

---

### Task 11: Send path and outbox

**Files:**
- Create: `packages/client-core/src/outbox.ts`; modify `src/client.ts`
- Test: `packages/client-core/test/send.test.ts`

**Interfaces:**
- Consumes: Tasks 5, 8, 9; `createInitiatorSession`, `sessionEncrypt`, `sealSender`, `serializeSession`, `encodeContent`, `verifyBundle`, `Api.bundle`, `Api.send`.
- Produces:
  ```ts
  // client.ts gains
  send(username: string, text: string): Promise<{ id: string }>;
  // outbox.ts
  export class Outbox {
    constructor(core: Core);
    wake(): void;               // run the loop now (coalesced); no-op while stopped
    start(): void; stop(): Promise<void>;
  }
  ```
  `send` (validation first, all `OrbitError('invalid_request')` with no request): username normalised and valid, not the account's own, text 1 to 8 000 UTF-16 units and well-formed. One `batch` writes the message (`out`, `queued`, `at` = clock now), the outbox entry (`legs: [{target: to, version: 0, envelopes: [], done: false}]`) and the contact (created if missing). Then `outbox.wake()`; returns `{ id }` (16 random bytes, base64url). Not signed in → `not_signed_in`.
  Loop (per spec §4.5, §4.7): entries in `at` order; entries to the same recipient never overtake each other. For the first not-done leg: skip while the contact is `changed` (reason `identity_changed`, message stays `queued`; Task 13 adds accept/reject). Choose the device set: the cached `deviceIds` if non-empty and every device has a session, else fetch the bundle, `verifyBundle` (a `changed` verdict marks the contact `changed`, raises `identityChanged` once and stops; `bad_response` leaves the message queued), update the contact cache (pin if unpinned, `listVersion`, `deviceIds` = the verified devices that carry a signed prekey), create sessions for devices without one from the bundle. An empty set keeps the message `queued` with reason `no_devices`. Envelopes: for each device in the set without a stored envelope in the leg, encrypt the content (`encodeContent`, `syncTo` for a sync leg) on an in-memory copy of its session, `sealSender(recipient identity key, {senderUsername, senderDeviceId, type, body})`; drop stored envelopes of devices not in the set; then **one batch** writes the advanced sessions, the contact and the outbox entry (legs with envelopes, `version`). Only then `POST`. `ok` → one batch: message `sent` (for the main leg), leg `done`, and, when the leg was the main one and the account has other devices (cached deliverable ids of the account's own username minus this device, fetched like any bundle for the own username, whose identity key must equal the account's), a sync leg for the own username with `syncTo: <recipient>`; when no leg remains the entry is deleted. `stale` → refetch the bundle, recompute the set (keep envelopes of still-deliverable devices, drop the rest, create the missing ones), POST again with the new version, at most `staleRetries` times in a row, then the entry stays `queued`. `network` (and anything else this task does not classify) leaves the entry untouched; the next `wake()` re-sends the **same envelope bytes**. A sync-leg `ok` deletes the entry; a sync-leg refusal other than `stale`/transient drops the leg. Events: `sent` on each status change, `message` is not emitted for the sender's own messages.

- [ ] **Step 1: Write the failing tests** (A and B signed up and started in one world; B receives through its WebSocket):
  - `first contact both ways`: A sends `'hi'`; B gets it (`direction 'in'`) and `messages` on both sides show it once; B replies; A gets it; the first A→B envelope is type 2 and later ones type 1 (inspect the POSTed envelope via `openSealedSender` with B's identity from B's store).
  - `send returns before delivery`: with A's transport blocked (`fail-before` for POST), `send` resolves with an id, the message is `queued`, one batch wrote message + outbox together (`CrashStore.batches`).
  - `validation (Review Focus 4)`: `send('Bob', …)` goes to `bob`, and `messages('bob')`/`messages('BOB')` are the same conversation; `send('b!', …)`, `send('ab', …)`, `send(ownName, …)`, `send('bob', '')`, `send('bob', 'x'.repeat(8001))`, `send('bob', 'a\uD800')` → `invalid_request` with zero requests in the log and nothing in the store; `'x'.repeat(8000)` and a message of 2 000 emoji (4 000 units) succeed and arrive intact.
  - `one batch before POST`: for a send to a new contact, the batch that precedes the POST contains the session put(s) and the outbox put with envelopes; the POSTed envelope bytes equal the stored ones.
  - `lost reply (Review Focus 1)`: `fail-after` on the POST: `send` stays `queued`; `wake()` re-sends; the two POST bodies are byte-identical; B shows the message once; the server queue shows two copies of the same envelope, B acks both.
  - `second message meanwhile`: with the first POST blocked, a second `send` to B is encrypted after the first; after unblocking both arrive in order, B shows each once.
  - `crash between encrypt and POST`: `fail-before` the POST then stop A and start a **new client over A's store**: the stored envelope is POSTed unchanged and delivered once.
  - `crash between POST and the sent batch`: `failBatch` for the batch that marks `sent`: the POST reached the server; after restart the entry is re-sent with the same bytes, B shows it once, the final state is `sent` and the entry is gone.
  - `no counter reuse`: after all the above, every message B shows arrived exactly once and B never emitted `undecryptable`.
  - `409 recompute`: B adds a second device after A cached `[1]` (B2 via second-device login, Task 6 helper) → A's first POST is 409 once, A fetches one bundle, keeps the existing envelope for B1, creates a type-2 for B2, the second POST is 204 with the new version; both B devices receive it. Count in the log: exactly one 409 and one bundle fetch.
  - `device removed`: after B removes device 2, A's cached `[1, 2]` → one 409 → one POST with only device 1's envelope.
  - `sync copy`: A has a second device A2 (copied identity, logged in, started): a send to B is also delivered to A2 as an `out`/`sent` message in conversation `b`; with no other device no sync request is made and no own-name bundle is fetched.
  - `no deliverable devices`: B logs out everywhere; A's send stays `queued` with reason `no_devices`.
  - `restart safety (Review Focus 5)`: `stop()` during a pending send, `start()` on a new client with the same store: the message is delivered once; two clients' loops never run at once (single client: two `wake()` calls produce one POST).
  - `logout and login re-encrypt`: with a message queued for B, A logs out and logs in again (new device id): the message is delivered once, from the new device, with fresh envelopes (the stored ones were cleared by `localSignOut`).
  - `bundle fetch economy`: ten messages to B cause one bundle fetch in total.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- send` — expect FAIL.
- [ ] **Step 3: Implement** `outbox.ts` and wire `send`, `start`, `stop` to the `Outbox`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): send path with stored envelopes and own-device sync`.

---

### Task 12: Outbox state machine, timers, retry and discard

**Files:**
- Modify: `packages/client-core/src/{outbox,client}.ts`
- Test: `packages/client-core/test/outbox-states.test.ts`

**Interfaces:**
- Consumes: Task 11, `SendOutcome`, `TIMING`.
- Produces: `client.retry(id: string): Promise<void>` (a `failed` message back to `queued`, `attempts` 0, wakes the loop; any other state → `invalid_state`), `client.discard(id: string): Promise<void>` (deletes a `queued` or `failed` message and its outbox entry and stored envelopes in one batch; a `sent` or unknown id → `invalid_state`; emits nothing). The loop schedules one `core.clock.setTimeout` for the earliest `nextAttemptAt`. Transitions (spec §4.7): `network`, `server`, `busy` → `queued`, `attempts + 1`, delay `min(5 s · 2^(attempts−1), 5 min)`; `rate_limited` → `queued`, delay `max(that, retryAfterSeconds·1000)` and a `rateLimited` event; `queue_full` → `queued`, delay `max(that, 60 s)`; `stale` after 3 immediate attempts → `queued`, same backoff; `not_found` → `failed` with reason `unknown_recipient`; `rejected` → `failed` with reason `rejected`; `unauthorized` → the entry stays, the loop stops, `signedOut` fires (the connection hook of Task 10 owns the cleanup). A success resets `attempts` and `reason`. Every status change emits `sent {id, conversation, status, reason?}` and rewrites the message record.

- [ ] **Step 1: Write the failing tests** (`ControlledTransport` rewrites the POST reply; fake clock drives time):
  - `network failure backoff`: five consecutive `fail-before` → the retry delays observed by advancing the clock are 5 s, 10 s, 20 s, 40 s, 80 s; at 10 failures the delay stays 5 minutes; the next success delivers and resets (`attempts: 0`).
  - `5xx and busy`: respond 500, then 503 `busy`, then pass: message ends `sent`, never `failed`.
  - `429`: respond 429 with `retryAfterSeconds: 120`: no new POST until 120 s pass; `rateLimited {retryAfterSeconds: 120}` fired once; a real server limit also works: build the world with `createWorld({ limits: { ...testConfig().limits, sendsPerAccountPerMinute: 3 } })`, send 5 quickly, the 4th and 5th wait, server clock advance + client clock advance delivers them all in order.
  - `queue_full`: respond 429 `{error:'queue_full'}`: waits at least 60 s even when the backoff is 5 s; status stays `queued`.
  - `404`: `send` to a username that does not exist → `failed` with reason `unknown_recipient` (via `sent` event); no retries; entry kept so `retry` can work; `retry` after the user exists succeeds.
  - `400/413`: respond 400 → `failed` reason `rejected`; `retry` puts it back to `queued` and a pass delivers it.
  - `discard`: a queued message is removed from `messages()` and the store (no `outbox/` keys remain); a failed one too; a `sent` one rejects `invalid_state`; a discarded message never POSTs.
  - `unauthorized`: respond 401 to the POST: `signedOut` fires, the entry and message remain `queued`.
  - `stale ×3`: three consecutive 409 replies (rewritten by the transport): exactly three POSTs and two bundle refetches in that wake, then the message is `queued` with backoff; a later wake with a real reply delivers it.
  - `ordering`: with the first message to B failing 3 times, a later message to B does not overtake it; a message to C sent meanwhile is delivered at once.
  - `stop cancels timers`: `fakeClock.pendingTimers() === 0` after `stop()` with a retry pending; `start()` again re-arms from the stored `nextAttemptAt`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- outbox-states` — expect FAIL.
- [ ] **Step 3: Implement** the transitions, timer, `retry`, `discard`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): outbox retry timers, failed states, retry and discard`.

---

### Task 13: Identity decisions

**Files:**
- Create: `packages/client-core/src/identity.ts`; modify `src/{client,outbox,receive}.ts` as needed
- Test: `packages/client-core/test/identity.test.ts`

**Interfaces:**
- Consumes: Tasks 9, 11, 12; `processEnvelope(core, envelope, { heldKey })`.
- Produces:
  ```ts
  // client.ts gains
  identity: {
    status(username: string): Promise<{ state: 'unpinned' | 'trusted' | 'changed'; identityKey?: string; newIdentityKey?: string; held: number }>;
    accept(username: string): Promise<void>;   // OrbitError('invalid_state') unless the contact is 'changed'
    reject(username: string): Promise<void>;  // same precondition
  };
  ```
  `accept` (in `core.queue`): contact → `identityKey = changedKey`, `state 'trusted'`, `changedKey null`, `listVersion 0`, `deviceIds []`; delete every session with that user; one batch for these; then replay the held envelopes in order through `processEnvelope(..., { heldKey })` (each deletes its held record in its own batch); wake the outbox. `reject`: one batch deletes the held records, sets `heldCount 0`, marks every `queued` message to that user `failed` with reason `identity_changed` and keeps their outbox entries; the contact stays `changed` with `changedKey`. A `failed` `identity_changed` message can be `retry`d after accept. Detection from the send path (a bundle with another key) and from the receive path (Task 9) both set `changed` and raise `identityChanged` once per transition. Tests drive detection with `RawPeer` impostors and with `ControlledTransport` reply rewriting.

- [ ] **Step 1: Write the failing tests.** The honest server never changes a key, so impostors are `RawPeer`s that claim a real user's name:
  - `status`: `unpinned` before any contact; `trusted` after the first real exchange with `identityKey` set and `held 0`; `changed` with both keys after a change.
  - `send waits on a changed bundle`: a `RawPeer` claiming the name of real client B writes first to A (A pins the impostor's key); A's `send` to B fetches B's real bundle → the key differs → the message stays `queued` with reason `identity_changed`, `identityChanged` fired once, no POST happened, contact `changed`; a second `send` fires no second event.
  - `held on receive`: A and B exchange real messages (B pinned); then a `RawPeer` named like B with another identity sends type-2 messages: ten are held, the eleventh is dropped, `identity.status.held === 10`, `identityChanged` fired once, nothing appears in `messages('b')`.
  - `accept` delivers: in the first scenario (impostor pinned, message queued for real B) `accept` re-pins B's real key, deletes the impostor's sessions, and the queued message is delivered to real B; `identity.status` is `trusted` with B's key.
  - `accept` replays held messages: A pinned the impostor; real B's type-2 messages arrive (built with `RawPeer`s are not needed: real B sends through its client) and are held; `accept` stores them in `messages()` in order, held keys gone.
  - `reject`: held records deleted, the queued message `failed` with reason `identity_changed`, the contact still `changed`; a later message from the same other key is held again; `accept` afterwards works and `retry` of the failed message delivers.
  - `accept` or `reject` on a trusted or unknown contact → `invalid_state`.
  - `stranger first message pins`: with no contact, a `RawPeer` first message pins its key; a second `RawPeer` with the same name and another key is then held.
  - `own username`: a bundle fetch for the account's own name that returns a different identity key (rewritten reply) → `bad_response`, never `changed`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- identity` — expect FAIL.
- [ ] **Step 3: Implement** `identity.ts` and the client wiring.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): identity pinning decisions`.

---

### Task 14: Device list operations and multi-device scenario

**Files:**
- Create: `packages/client-core/src/devices.ts`; modify `src/client.ts`
- Test: `packages/client-core/test/devices.test.ts`

**Interfaces:**
- Consumes: `Api`, `signDeviceList`, `verifyDeviceList`.
- Produces:
  ```ts
  // client.ts gains
  devices: {
    list(): Promise<{ devices: { id: number; createdAt: number; self: boolean }[]; list: { version: number; deviceIds: number[] } | null }>; // the list is verified; an unverifiable list → OrbitError('bad_response')
    publishList(deviceIds: number[]): Promise<void>;  // signs at stored version + 1, up to 3 attempts on stale_device_list; a non-device id → OrbitError('unknown_device')
    remove(deviceId: number): Promise<void>;          // another device only (own id → 'invalid_request'): republish without it, then DELETE; drops local sessions with that own device
  };
  ```

- [ ] **Step 1: Write the failing tests** (B with two devices B1, B2 built by copying the identity, A with one):
  - `list` shows both devices, `self` true for the caller, list `[1, 2]`.
  - `publishList([1])` then `list` shows `[1]` (version +1); `publishList([1, 99])` rejects `unknown_device`; two concurrent `publishList` calls both end with a consistent version (one retries).
  - `remove(2)` from B1: server device row gone, list `[1]`, B2's socket closes 4001 and B2 emits `signedOut`; `remove(ownId)` rejects `invalid_request`.
  - `multi-device end to end`: A→B delivers to B1 and B2; B1→A delivers to A and a sync copy to B2 (`out`/`sent` in conversation `a`); B2 logs out: list shrinks, A's next send recovers through exactly one 409 and one bundle fetch, B1 receives it.
  - `device added after A cached`: B3 logs in; A's next send recovers through one 409 and B3 gets a type-2 envelope it can decrypt.
  - `unverifiable list`: rewrite the `GET /v1/devices` reply with a list signed by another key → `list()` rejects `bad_response`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- devices` — expect FAIL.
- [ ] **Step 3: Implement** `devices.ts`.
- [ ] **Step 4: Run** the package tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(client-core): device list operations`.

---

### Task 15: Hardening and scenarios

**Files:**
- Test: `packages/client-core/test/{crash-matrix,hostile-server,scenario,log-scan}.test.ts`
- Modify: any `src/` file a failing test exposes (fixes only; no new features)

**Interfaces:**
- Consumes: everything.
- Produces: tests only.

- [ ] **Step 1: Write the tests:**
  - `crash-matrix`: for each of the five points (store failure before the receive batch; crash after the receive batch before the ack; crash between encrypt batch and POST; lost POST reply; crash between POST and the sent batch), run 20 messages in both directions with a random one of the points injected on every third message: afterwards every message is shown exactly once on the receiving side, in send order per conversation, the sender shows each `sent`, no `undecryptable` was emitted, and for each message all POSTed bodies of the same leg are byte-identical (compare the controlled-transport log).
  - `hostile-server`: for each of `challenge`, `createAccount`, `confirmAccount`, `salt`, `login`, `devices`, `putDeviceList`, `keyCount`, `bundle`, `send`, rewrite the reply to each of `null`, `[]`, `{}`, `'x'`, a 2 MiB string, and a status-200 body with wrong field types: the call rejects with an `OrbitError` (`bad_response` or the mapped code) or, for `send`, leaves the message `queued`; no other error type escapes, the store snapshot is unchanged by the failing step, and a following normal call succeeds.
  - `scenario`: three clients A, B, C. A↔B, B↔C, A↔C exchange 10 messages each way; C is offline for half and receives its backlog on start; B restarts mid-run (new client, same store); A's second device logs in and receives sync copies; a third of the messages are sent with the outbound POST failing once. At the end all conversations equal on both sides (same bodies in order), no outbox keys remain, no held keys, `fakeClock.pendingTimers() === 0` after every `stop()`, and each server queue is empty.
  - `log-scan`: spy on `console.*` for the whole `scenario` run and read `world.serverLog`; assert no line contains any username, password, recovery code (any normalisation), token, base64url key or envelope seen in the run, or any message text. Also assert every `OrbitError` raised in the run has `message === code`, and re-run the `platform-rules` check.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test` — failures show real defects; fix them in `src/` (each fix in its own commit with the failing test named).
- [ ] **Step 3: Run** `pnpm -r typecheck && pnpm -r test` — everything passes (the server suite included).
- [ ] **Step 4: Commit** `test(client-core): crash matrix, hostile server, three-client scenario, log scan`.

---

### Task 16: Documentation

**Files:**
- Modify: `docs/protocol.md` (new §10), `README.md` (package list)
- Create: `packages/client-core/README.md`

**Interfaces:** documentation only; the text states what the code does, so read the final `src/` and tests before writing.

- [ ] **Step 1: Write `docs/protocol.md` §10 "Client behaviour (plan 04)"** with: 10.1 inner content format (fields, padding, limits, unknown `v`/`kind`), 10.2 receive and send atomicity rules (the one-batch rules, same-bytes retry), 10.3 recipients and verification (what is cached, what is verified, the 409 recovery), 10.4 identity pinning (pin on first sight, hold, accept, reject, the stranger limitation), 10.5 outbox states and timings (table), 10.6 connection and close codes, 10.7 account lifecycle (sign-up, login on a device that holds the identity, logout order, prekey upkeep numbers), 10.8 storage requirements (adapters encrypt at rest; key namespaces), 10.9 known limitations (spec §9).
- [ ] **Step 2: Write `packages/client-core/README.md`**: what it is, `createClient` usage with `MemoryStore` and `createFetchTransport`, the `Store` and `Transport` contracts (atomic `batch`, encrypt at rest), the events, the error codes, the test commands (`TEST_DATABASE_URL` note).
- [ ] **Step 3: Update the root `README.md` package list** with `packages/client-core` - `@orbit/client-core`.
- [ ] **Step 4: Run** `pnpm -r typecheck && pnpm -r test` — pass.
- [ ] **Step 5: Commit** `docs: client behaviour (protocol §10) and client-core README`.
