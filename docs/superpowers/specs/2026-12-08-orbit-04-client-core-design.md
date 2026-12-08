# Orbit plan 04: `client-core` (headless 1:1 messaging client)

Status: draft, awaiting owner approval. Parent spec: `2026-12-08-orbit-design.md` (§5.1, §5.4, §5.5, §5.6, §5.13,
build order step 3). Builds on plan 01 (crypto core), plan 02 (server accounts) and plan 03 (message relay,
`docs/protocol.md` §8 and §9).

## 1. Intent

Plans 01 to 03 gave Orbit a crypto library and a server that can hold accounts and relay encrypted envelopes. Nothing
yet speaks that API except tests. Plan 04 builds `packages/client-core`: the shared, UI-free library that signs a user
up, logs them in, keeps their keys, and sends and receives one-to-one messages. Every Orbit client (the web app in a
later plan, the mobile app after it) is a thin shell over this library, so the delicate part, never losing or
duplicating a message and never trusting the server with anything it should not hold, is written and tested once.

The plan 03 end-to-end test already runs the happy path with `@orbit/crypto` by hand. This plan turns it into a library
that also survives crashes, restarts, lost connections, stale device lists, new devices and changed identities.

## 2. Goals, non-goals, anti-goals

**Goals**
- A TypeScript package `packages/client-core` with no UI and no platform-specific code in `src/`, usable from Node and
  from browsers.
- Account lifecycle: sign-up (two steps, because the authenticator code comes between them), password login,
  logout.
- Key management: identity key, signed prekey rotation, one-time prekey top-up, the encrypted key backup the server
  requires at sign-up.
- 1:1 messaging: send and receive text, to a user's every device and to the sender's own other devices, with
  per-device sessions, sealed-sender envelopes, device-list verification and acknowledgement only after the message is
  safely stored.
- Safe under failure: a crash or lost connection at any point loses no message and shows none twice; a send whose
  outcome is unknown is retried without duplicating it for the recipient.
- Identity pinning: a contact whose identity key changes stops all sending to them until the user accepts the change.
- Platform seams: storage and network behind small interfaces, so the web app and the mobile app only supply
  adapters.
- Tests with two or three simulated clients against the real server and real Postgres (parent spec §5.13).
- Documentation: `docs/protocol.md` §10 (inner message format and client behaviour) and a README for the package.

**Non-goals (later plans)**: any UI; the IndexedDB and SQLite adapters (web and mobile plans); groups (05);
attachments (05); disappearing messages (05); read receipts and typing indicators (05); linking a new device and the
client side of account recovery (06); profile keys, delivery tokens and message requests (07); sealed-sender send
endpoint and push (07); safety-code verification UI and the "verified" state; contact discovery; message history for
new devices; multi-node.

**Anti-goals** (a failure even if tests pass)
- A message is lost after the server accepted it, or after the client acknowledged it but before it was stored.
- A message is shown twice because of a retry, a redelivery or a replay.
- A key, token, plaintext or username reaches a log line, an error message, or any server field other than the ones
  the protocol defines.
- The client keeps using a contact's new identity key without the user knowing.
- The library cannot be driven from a browser because it quietly depends on Node.

## 3. Approaches considered

1. **A client object with injected storage and network** (`OrbitClient`). *Chosen by the owner.* One object owns the
   rules that must not be duplicated per app: save state before acknowledging, serialise ratchet use, retry safely.
   Apps supply a `Store` and a `Transport`.
2. **Plain functions with the app holding the state.** Easy to test, but every app would repeat the
   save-before-acknowledge handling, and one mistake loses messages. Rejected.
3. **In-memory client first, persistence later.** Fastest, but the storage interface decides how the core is shaped, so
   adding it later means reworking the core. Rejected.

## 4. Design

### 4.1 Package and platform rules

`packages/client-core` (`@orbit/client-core`), ESM, TypeScript strict, same toolchain as the other packages
(`exports: ./src/index.ts`, Vitest 5.1.2). Production dependencies: `@orbit/crypto` and `@orbit/protocol` only.
`src/` uses only standard platform APIs (`fetch`, `WebSocket`, `AbortController`, `TextEncoder`, timers) and never
imports `node:*`. Time comes from an injected clock, randomness from `@orbit/crypto`.

### 4.2 Interfaces the apps supply

**`Store`**: a transactional string key-value store.

```ts
interface Store {
  get(key: string): Promise<string | undefined>;
  list(prefix: string): Promise<{ key: string; value: string }[]>;   // ascending key order
  batch(ops: ({ type: 'put'; key: string; value: string } | { type: 'del'; key: string })[]): Promise<void>;
}
```

`batch` is atomic and durable when it resolves: after a crash either every operation is visible or none is. Values are
JSON (byte fields in unpadded base64url). The store holds the identity private key, session keys and the access token
in the clear, so **adapters must encrypt at rest** (web: a non-extractable WebCrypto key over IndexedDB; mobile:
SQLCipher with the key in the platform keystore). `client-core` ships `MemoryStore` (tests and examples).

**`Transport`**: HTTP and WebSocket access to one Orbit server.

```ts
interface Transport {
  request(req: { method: string; path: string; token?: string; body?: unknown }): Promise<{ status: number; body: unknown; retryAfterSeconds?: number }>;
  connect(token: string, h: SocketHandlers): SocketHandle;   // handlers: open, frame(text), close(code, reason), error
}
```

`request` rejects only for network failure (no response); any HTTP response, including 4xx and 5xx, resolves.
`client-core` ships `createFetchTransport(baseUrl, { fetch?, WebSocket? })`, built on the global `fetch` and
`WebSocket` so it works in browsers and Node 22 without adapters.

**`Clock`**: `{ now(): number }` (milliseconds). Defaults to `Date.now`, replaced by a fake clock in tests.

### 4.3 Public API

```ts
const client = createClient({ store, transport, clock? });
await client.init();                       // loads state; initialises libsodium; does not connect
```

- `client.account`: `signUpBegin({username, password})` returns `{ recoveryCode, totp: {secret, otpauthUri} }` (the UI
  shows both; the recovery code is shown once and never stored); `signUpConfirm({password, code})` finishes the account
  and device 1; `login({username, password, code})`; `logout()`; `status()`.
- `client.start()` / `client.stop()`: connect the WebSocket, run the delivery and outbox loops, reconnect with backoff
  (§4.9). `stop()` is clean and idempotent.
- `client.send(username, text)` returns `{ id }` once the message is saved locally as queued; delivery is
  asynchronous and observable.
- `client.conversations()`, `client.messages(username, { before?, limit? })`: local history from the store.
- `client.identity.status(username)`, `client.identity.accept(username)`, `client.identity.reject(username)`: §4.8.
- `client.devices.list()`, `client.devices.publishList(deviceIds)`, `client.devices.remove(deviceId)`: the low-level
  device-list operations the linking plan (06) will build on.
- Events (`client.on(name, fn)`): `message` (incoming or sync copy stored), `sent` (outgoing status change),
  `connection` (`connecting | online | offline`), `identityChanged`, `undecryptable`, `signedOut` (token revoked),
  `replaced` (another instance of this device connected), `rateLimited` (with retry-after).
- Errors are `OrbitError` with a stable `code` (the server's `ErrorCode` values pass through; plus `network`,
  `identity_changed`, `unknown_recipient`, `identity_required`, `not_signed_in`, `cancelled`). Messages never contain
  keys, tokens, passwords or plaintext.

### 4.4 State in the store

Key namespaces (the builder names them): `account` (username, device id, token, identity key pair, next device and
prekey ids, signed-prekey history, one-time prekey private keys, backup version), `contact/<username>` (pinned
identity key, `trusted | changed`, cached verified device list version and deliverable device ids), `session/<username>/
<deviceId>` (serialised session, §4.5 of `docs/protocol.md`), `message/<conversation>/<time>-<id>` (text, direction,
status, sender claim), `seen/<sender>/<messageId>` (receive-side dedup, pruned after 30 days), `outbox/<id>`,
`held/<username>/<n>` (§4.8), `pending-signup`.

### 4.5 Ordering and atomicity rules (the core of the plan)

All operations that touch ratchet state (send, receive, identity decisions) run one at a time through a single
serialised queue. Sessions are modified on in-memory copies and written back inside one `batch`.

**Receive.** For each `envelope` frame: open the sealed-sender envelope; decrypt (type 2 with `decryptPreKeyMessage`
using the stored prekey private keys, type 1 with the stored session); decode and validate the inner content;
then in **one `batch`**: write the updated session, the message, the `seen` marker, delete the consumed one-time
prekey, update the pinned contact. Only after the batch resolves is the envelope id acknowledged (batched, at most
100 ids per `ack` frame). A crash before the batch means no acknowledgement and a redelivery; a crash after it means a
redelivery that the ratchet rejects as `duplicate_message` (or that the `seen` marker catches), which is acknowledged
without a second copy. An envelope that cannot be opened or decrypted for any other reason is acknowledged and dropped
(it can never become decryptable and must not block the queue) and reported once through `undecryptable`.

**Send.** `send()` writes the message (status `queued`) and its outbox entry in one `batch`, then returns. The outbox
loop encrypts per device on in-memory session copies, POSTs, and **only on `204`** writes the advanced sessions, marks
the message `sent` and removes the outbox entry in one `batch`. A definite refusal (`409`, `404`, `4xx`) discards the
in-memory advance. A network failure or timeout, where the server may or may not have stored the envelopes, leaves the
entry queued and retries later; the retry encrypts again with the next ratchet counter. Because the plaintext carries a
random message id, the recipient's `seen` check shows the message once. Each retry may consume another one-time prekey
of the recipient when a new session had to be built; the recipient's bundle limits bound that cost.

### 4.6 Inner message format (`packages/protocol`, documented in `docs/protocol.md` §10)

The plaintext inside the sealed-sender envelope's ratchet message is a versioned, padded record:

```
{ v: 1, id: <16 random bytes, base64url>, t: <sender clock, ms>, kind: "text", body: <string, at most 8 000 UTF-16 units>, syncTo?: <username> }
```

JSON, UTF-8, then padded to a multiple of 256 bytes (one `0x80` byte then zeros), so the envelope length reveals less
about the text. `syncTo` marks a sync copy to the sender's own other device and names the conversation it belongs to.
Unknown `v` or `kind` is `undecryptable` (acknowledged and reported), so a newer client cannot crash an older one.
The builder may change the field names and the padding bucket if documented.

### 4.7 Recipients, device lists and bundles

Bundle fetches are limited (60 an hour per account, 30 distinct users an hour), so the client fetches only when it must.
It caches, per contact, the pinned identity key, the last verified device-list version and the deliverable device ids
from the last bundle.

- **Send path.** If every cached deliverable device has a session, send straight away with the cached version. On
  `409 stale_device_list` (or when a device has no session) fetch the bundle, verify it, rebuild the set and retry; at
  most three attempts, then the message fails with `stale_device_list` and stays queued for a later retry.
- **Verifying a bundle.** Check the identity key against the pin (§4.8); `verifyDeviceList(identityKey, list,
  cachedVersion)` (rejects an older list); `verifyPreKeyBundle` for every device; require the bundle's devices to be
  exactly the verified list's devices that have signed prekeys (the server must not add any). A device from a bundle
  without a one-time prekey starts a session without one.
- **Own devices.** After a successful send to another user the client also sends a sync copy (`syncTo` set) to its own
  username for the deliverable set minus itself, using the same machinery. With no other device the request is skipped.
- **Receiving a sync copy.** A sealed envelope whose sender is the account's own username and whose content has
  `syncTo` is stored as an outgoing message in that conversation.

### 4.8 Identity pinning

The first identity key seen for a username (from a verified bundle, or from the key of the first message received) is
pinned. Afterwards:

- A bundle whose identity key differs sets the contact to `changed`, raises `identityChanged`, and makes `send()` to
  that user fail with `identity_changed` (queued messages wait). Nothing is sent to the new key.
- An incoming message whose key differs from the pin is **held**: its sealed envelope bytes are kept in the store (the
  matching one-time prekey is kept too), the envelope is acknowledged so the server queue drains, and
  `identityChanged` is raised. At most 100 held envelopes are kept per contact; the oldest is dropped past that.
- `identity.accept(username)` re-pins the new key, deletes the old sessions with that user, processes the held
  envelopes through the normal receive path and lets sending resume. `identity.reject(username)` deletes the held
  envelopes and keeps the contact blocked until accepted.

This is stricter than the parent spec (which blocks only verified contacts), because the verification state does not
exist yet; the safety-code plan can relax it. A first message from a username with no pin creates the contact and pins
its key (the message-requests plan, 07, will add the stranger handling).

### 4.9 Connection, delivery and reconnect

`start()` opens the WebSocket, sends the auth frame, waits for `ready`, handles `envelope` and `queue_empty`, and
acknowledges as in §4.5. Close codes: 4001 and 4002 end the session (`signedOut`, no reconnect); 4000 means another
instance of this device took over (`replaced`, no reconnect); everything else (including 4004, 1006 and a failed
connect) reconnects with exponential backoff with jitter, capped at 30 s, reset after a connection that stayed up for
10 s. The outbox loop runs while online and also retries on its own timer while the socket is down. A `429` pauses the
affected loop for the server's `Retry-After` and raises `rateLimited`.

### 4.10 Account lifecycle and keys

- **Sign-up.** `signUpBegin` generates the salt, the recovery code, the identity key pair and the two derived keys
  (`derivePasswordAuthKey`, `deriveRecoveryKeys`), solves the proof of work, posts `/v1/accounts`, and stores the
  identity and username as `pending-signup`. The password is not stored: `signUpConfirm` asks for it again and
  re-derives. `signUpConfirm` posts `/v1/accounts/confirm` with a signed prekey, 100 one-time prekeys, the signed
  device list `[1]` at version 1 and the backup (`encryptBackup` over `{v:1, identityPrivateKey}`), then stores the
  account. A reload between the two steps resumes; `signUpBegin` again abandons the pending account (the server expires
  it).
- **Login.** `login` fetches the salt, derives the key, posts `/v1/login`. The identity private key is **not** on the
  server (only its encrypted backup is), so a store that does not already hold this account's identity (a brand-new device) fails with
  `identity_required`: obtaining the key is linking or recovery (plan 06). Re-login on a device that still holds the
  identity works, then the client uploads fresh prekeys. Tests simulate a second device by copying the identity
  between stores, exactly the data linking will transfer.
- **Prekey upkeep.** After start and after each acknowledged batch, if the server reports fewer than 20 one-time
  prekeys the client uploads 80 more (ids continue from the stored counter). The signed prekey rotates every 7 days; the
  previous one's private key is kept 31 days, because envelopes can wait on the server for 30 days.
- **Logout** deletes the token and cached session data on request; the identity key is deleted too unless the app asks
  to keep it (web "trust this browser" is the web app's decision).

### 4.11 Concurrency and timing

Everything runs on one event loop. The serialised queue of §4.5 is the only lock. Timers (reconnect, outbox retry,
prekey checks, `seen` pruning) use the injected clock where tests need to control them, and are cancelled by `stop()`.

## 5. Constraints

- Plan 01 to 03 conventions hold: injected clock, no secrets in logs or errors, strict validation of everything read
  from the server (garbage never throws out of an event handler), unpadded base64url for binary values.
- The server is never trusted for content or for the device list: every list is verified against the pinned identity
  key and every signed prekey against the identity key.
- No new server routes are expected. If the builder finds one is needed, it is added as a separate, reviewed task.

## 6. Testing

Against the real server (Fastify `listen` on an ephemeral port) and real Postgres, as the server's own tests do; two or
three clients, each with its own `MemoryStore`; a fake clock where time matters. At least:
- first contact in both directions; type 2 then type 1 progression; offline recipient receives on connect.
- crash points: abort the process-equivalent between decrypt and `batch`, and between `batch` and acknowledgement, using
  a `Store` wrapper that fails or stops at a chosen operation: no loss, no duplicate.
- a send whose response is lost (transport drops the reply after the server stored it) retries and the recipient shows
  one message.
- `409 stale_device_list`: the recipient adds a device between fetch and send; the retry delivers to both devices.
- own-device sync copy; a second device built by copying the identity.
- identity change: the recipient resets via server recovery with a new identity; sends fail with `identity_changed`,
  the new key's messages are held; accept and reject both behave as specified.
- revocation: `4001` raises `signedOut`; `4000` raises `replaced`; reconnect after a server-side socket drop.
- prekey top-up and signed-prekey rotation with the fake clock; `rateLimited` pauses and resumes.
- garbage from the server (malformed frames, a bad bundle, a list older than the cached one, a bundle with an extra
  device) never crashes the client and never reaches the store.
- a log scan over a whole run finds no usernames, tokens, passwords, keys or plaintext.

## 7. Left to the builder

File layout and names inside `client-core`; the key naming in the store; the event-emitter implementation; backoff and
timer numbers within the bounds above; the padding bucket; how `apps/server` is imported for tests (a workspace
`devDependency` with an `exports` entry for `buildApp` is expected); a small RFC 6238 helper for tests, since the real
authenticator is the user's phone; the exact `OrbitError` code list.

## 8. Calls I made (not discussed with the owner)

- A stored-JSON string `Store` with atomic `batch` and no query language; adapters must encrypt at rest.
- The password is never stored between the two sign-up steps; it is asked again.
- Identity pinning blocks all contacts, not only verified ones, and holds (rather than drops) envelopes from a changed
  identity.
- A new device cannot log in without the identity key (`identity_required`); linking and recovery supply it in plan 06.
- Messages carry a random id and the receiver deduplicates; padding to 256-byte buckets; 8 000 UTF-16 unit text cap.
- A failed definite send is retried only when the user or a timer asks again; there is no automatic expiry of a queued
  message in this plan.
