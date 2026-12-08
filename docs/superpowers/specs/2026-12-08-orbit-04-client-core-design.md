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
status, sender claim), `seen/<sender>/<messageId>` (receive-side dedup, pruned after 30 days), `outbox/<id>` (the message id, its per-device envelope bytes once encrypted, attempt count, next-retry time),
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
loop then, for each device that has no stored envelope yet for this message, encrypts on an in-memory session copy and
writes, in **one `batch`**, the advanced session and the resulting envelope bytes into the outbox entry. Only then does
it POST. Encrypting is thus separate from delivering: a ratchet counter is never used twice, whatever happens to the
request. The POST is a pure, repeatable network step that sends the stored envelopes:
- `204`: one `batch` marks the message `sent` and removes the outbox entry (the stored envelopes are deleted).
- Network failure or timeout (the server may or may not have stored them): the entry stays; the retry re-sends the
  **same envelope bytes**. A duplicate that reaches the recipient is rejected by their ratchet as `duplicate_message`
  and acknowledged, and the message id in the content is a second guard.
- A definite refusal follows the outbox state machine of §4.7.
- When the deliverable device set changes (`409`), envelopes already stored for devices that are still deliverable are
  kept, envelopes for devices no longer deliverable are dropped (their ratchet counter simply goes unused), and the
  missing ones are created and stored; then the POST is repeated with the new version.
A new session is built from a fetched bundle (consuming one of the recipient's one-time prekeys once); its first
envelope is type 2 and is stored in the outbox like any other, so a retry never builds a second session.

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

**Outbox state machine.** A message is `queued`, `sent` or `failed`.
- `queued`: will be retried automatically with a timer (5 s, doubling, capped at 5 minutes, reset on success). Reasons:
  network failure, `5xx`, `busy`, `429 rate_limited` (waits at least the server's `Retry-After`), `queue_full` (the
  recipient's queue is full; waits at least 1 minute), `409 stale_device_list` after three immediate attempts
  (§4.7 above), and `identity_changed` (waits for the user, §4.8).
- `failed` (needs the user, reported through the `sent` event with a reason): `404 not_found` (`unknown_recipient`),
  any other `4xx` (`400`, `413`: a bug or a message that is too large), and an identity change the user rejected.
  `client.retry(id)` puts a failed message back to `queued`; `client.discard(id)` deletes a queued or failed message
  and its stored envelopes.
- A message with no explicit cancel stays queued until it succeeds or fails; there is no automatic expiry in this plan.
- Retries use the cached device set, so they do not spend bundle fetches; a bundle is fetched only for a `409` or for a
  device with no session.

### 4.8 Identity pinning

The first identity key seen for a username is pinned: from a verified bundle when the user starts the conversation, or
from the first message received when a stranger writes first. The sender's name inside a sealed envelope is not
authenticated (`docs/protocol.md` §7), and the server offers no way to check it without consuming a prekey, so a
stranger's first message pins whatever key it came with. This is a known limitation of this plan, closed in plan 07
when strangers land in message requests and are checked before they are accepted. A message from a stored contact is
never trusted on the claim alone: it must come from the pinned key.

- A bundle whose identity key differs from the pin sets the contact to `changed`, raises `identityChanged`, and makes
  `send()` to that user wait (status `queued`, reason `identity_changed`). Nothing is sent to the new key.
- An incoming message from a username whose key differs from its pin is **held**: its sealed envelope bytes are kept in
  the store (and the one-time prekey it used is kept), the envelope is acknowledged so the server queue drains, and
  `identityChanged` is raised once per contact. At most 10 held envelopes are kept per contact (further ones are
  acknowledged and dropped), so a forger cannot grow the store.
- `identity.accept(username)` re-pins the new key, deletes the old sessions with that user, processes the held envelopes
  through the normal receive path and lets queued messages go. `identity.reject(username)` deletes the held envelopes,
  fails the queued messages to that user (`failed`) and keeps the contact blocked until accepted.

On the server as it stands an honest server never serves a changed identity key (no route changes it; recovery keeps
it). The feature protects against a hostile server, a forged claim and the identity reset that the linking and recovery
plan (06) adds. The tests drive it with a `Transport` wrapper that rewrites a bundle and with sealed envelopes built
by hand from a second identity. It is stricter than the parent spec (which blocks only verified contacts) because the
verification state does not exist yet.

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
  identity, the username and the **already encrypted backup** (the recovery code is not stored, so the backup key is used
  once, at this step) as `pending-signup`. The password is not stored: `signUpConfirm` asks for it again and
  re-derives. `signUpConfirm` posts `/v1/accounts/confirm` with a signed prekey, 100 one-time prekeys, the signed
  device list `[1]` at version 1 and the backup (`encryptBackup` over `{v:1, identityPrivateKey}`), then stores the
  account. A reload between the two steps resumes; `signUpBegin` again abandons the pending account (the server expires
  it).
- **Login.** `login` fetches the salt, derives the key, posts `/v1/login`. The identity private key is **not** on the
  server (only its encrypted backup is), so a store that does not already hold this account's identity (a brand-new
  device) fails with `identity_required`: obtaining the key is linking or recovery (plan 06). On a device that still
  holds the identity, login (1) uploads a signed prekey and one-time prekeys for the new device id, (2) reads
  `GET /v1/devices`, verifies the stored list with the identity key, and (3) publishes a list at the next version that
  adds the new device id (and removes this physical device's previous id if `logout` could not). A device holding the
  identity key may add itself, which is exactly the trust linking transfers. Tests build a second device by copying the
  identity between stores.
- **Logout** `logout({ wipe? })`: deletes this device on the server (`DELETE /v1/devices/<own id>`) and, if other devices
  remain, publishes a list without it (when it is the only device the list stays as it is, a known limitation of the
  server, `docs/protocol.md` §8.9). Locally it removes the token, device id, all sessions and prekeys (a new device id
  means new sessions) and keeps the identity, contacts and message history; `wipe: true` removes everything. If the
  network call fails the local logout still completes and the leftover (the old device id) is remembered and repaired at
  the next login. Stored envelopes of messages still queued are discarded (they belong to the old device's sessions) and
  are encrypted again from the new device after login.
- **Prekey upkeep.** After start and after each acknowledged batch, if the server reports fewer than 20 one-time
  prekeys the client uploads 80 more (ids continue from the stored counter). The signed prekey rotates every 7 days; the
  previous one's private key is kept 31 days, because envelopes can wait on the server for 30 days.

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
- crash points: stop the process-equivalent between decrypt and `batch`, between `batch` and acknowledgement, between
  encryption and POST, and between POST and the `sent` batch, using a `Store` wrapper that fails or stops at a chosen
  operation: no loss, no duplicate, and no ratchet counter used twice.
- a send whose response is lost (transport drops the reply after the server stored it) is retried with the **same
  envelope bytes**; a second message to the same user sent meanwhile uses the next counter; the recipient shows each
  message once.
- `409 stale_device_list`: the recipient adds a device between fetch and send; the retry keeps the existing envelope,
  adds one for the new device and delivers to both.
- outbox states: `404` fails with `unknown_recipient`; `queue_full` and `429` wait; `retry` and `discard` work.
- own-device sync copy; a second device built by copying the identity: login publishes the list that adds it, logout
  removes it, senders recover through one `409`.
- identity change (driven by a `Transport` wrapper that rewrites a bundle and by hand-built envelopes from a second
  identity, since the honest server cannot change an identity key): sends wait with `identity_changed`, the new key's
  messages are held (at most 10), accept and reject both behave as specified; a stranger's first message pins its key.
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
- The sender claim of a stranger's first message is trusted (pinned) in this plan, because verifying it costs a prekey
  and no read-only identity route exists; plan 07 closes it with message requests. A stored contact's messages must
  match the pin.
- Encrypted envelopes are stored in the outbox with the advanced session in one batch, before any POST, so a retry
  re-sends identical bytes and never reuses a ratchet counter.
- `login` on a device that holds the identity uploads keys and publishes the list that adds itself; `logout` deletes the
  device on the server and republishes without it. A brand-new device cannot log in yet (`identity_required`).
- The outbox keeps a message `queued` through transient refusals and marks it `failed` only for `404`, other `4xx` and a
  rejected identity change; `retry` and `discard` are in the public API.
- `pending-signup` stores the identity, username and the already-encrypted backup, never the password or recovery code.

## 9. Known limitations (to be documented in `docs/protocol.md` §10)

- A stranger's claimed username is not verified until plan 07 (message requests); the first key is pinned as it comes.
- The honest server never changes an identity key yet, so identity-change handling is exercised only by tests and by a
  hostile server until plan 06.
- A brand-new device cannot join without linking or recovery (plan 06).
- Only text, one device-list version cached per contact, no history for new devices, no automatic expiry of queued
  sends, and the store is the app's to encrypt.

