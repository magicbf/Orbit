# Orbit plan 03: message relay (server side of 1:1 messaging)

Status: draft for owner approval. Parent spec: `2026-12-08-orbit-design.md` (§5.4, §5.6, §5.10, build order step 3).
Builds on plan 01 (crypto core) and plan 02 (server accounts, `2026-12-08-orbit-02-server-accounts-design.md`).

## 1. Intent

Plan 02 gave the server accounts, devices, signed device lists and prekey upload. Plan 03 adds the part that lets two
devices actually exchange end-to-end encrypted messages through the server: handing out prekey bundles, accepting
encrypted envelopes, queueing them per device, pushing them to connected devices in real time, and deleting them once
acknowledged. The server stays blind: it moves opaque bytes and learns as little as possible.

The client library (`client-core`) is **not** part of this plan. Plan 03 is tested with test-only helpers that call
`@orbit/crypto` directly, so the wire formats are proven usable end to end before any client is written.

## 2. Goals, non-goals, anti-goals

**Goals**
- Authenticated prekey bundle fetch, consuming one one-time prekey per device, safe under concurrency.
- Authenticated send of one envelope per recipient device, all-or-nothing, with a per-device queue in Postgres.
- Real-time delivery over a WebSocket, with acknowledgements, redelivery of unacknowledged envelopes, and 30-day expiry.
- A "notify device" interface so a multi-node setup later only replaces one module (parent spec §5.10).
- Envelopes already use the final sealed-sender wire format (`docs/protocol.md` §4.9), so plan 07 changes only who may
  call the send endpoint, not what travels.
- Documentation in `docs/protocol.md` (new §9) and an amendment of the parent spec's "sending also uses the WebSocket".

**Non-goals (later plans)**: sealed-sender send endpoint and delivery tokens (07), push notifications (07), groups
(05), attachments (05), disappearing messages (05), linking (06), `client-core` and the web client (04), multiple
server nodes, message history for new devices.

**Anti-goals** (a failure even if tests pass)
- The server learns the sender from the envelope bytes, from queue rows, or from logs. Rows hold only recipient
  account and device, opaque bytes and an expiry. Logs never carry usernames, device ids, envelopes or tokens.
- A message is lost after the server told the sender it was accepted, or deleted before the device acknowledged it.
- An attacker drains a victim's one-time prekeys or fills their queue cheaply.
- Unbounded memory or sockets from unauthenticated or slow connections.

## 3. Approaches considered

1. **WebSocket both ways** (the parent spec's wording). Rejected: a logged-in socket cannot serve the later
   unauthenticated sealed-sender send, so a second HTTP path would be needed anyway; custom framing would have to
   re-implement per-send errors, rate limits and back-pressure.
2. **HTTP for send and fetch, WebSocket for receive only.** *Chosen by the owner.* Sends get ordinary status codes and
   the existing limiter and error machinery; sealed sender later is one more HTTP endpoint.
3. **HTTP polling only.** Rejected: no real-time delivery.

## 4. Design

### 4.1 Prekey bundles (HTTP)

`GET /v1/bundles/:username`, behind `requireDevice`.

- Response: the account's `identityKey`, the signed device list as stored (`version`, `deviceIds`, `signature`), and
  `devices`: for each device that is **both listed in the signed list and has a signed prekey**, its `deviceId`,
  `signedPreKey {id, publicKey, signature}` and, if one was available, `oneTimePreKey {id, publicKey}`.
  The client verifies the list and each signed prekey itself; the server only selects and consumes.
- Exactly one one-time prekey per device is consumed per fetch, atomically and without two fetches ever receiving the
  same key (`DELETE … RETURNING` with row locking that skips locked rows). If a device has none left, the bundle simply
  omits `oneTimePreKey` (the X3DH variant with no one-time key). Unlisted devices are never touched, so their
  prekeys cannot be wasted.
- Fetching your own username returns your other devices (not the calling device).
- Unknown, pending or retired username: `404 not_found` (new error code, same body for all three).
- Abuse defences (mechanism fixed here, numbers left to the builder): a per-caller-account limiter on bundle fetches, a
  per-caller limiter on distinct target usernames per hour, and a per-IP-prefix limiter, all in memory, all `429
  rate_limited` with `Retry-After`.

### 4.2 Sending (HTTP)

`POST /v1/messages/:username`, behind `requireDevice`. Body:
`{ deviceListVersion, messages: [{ deviceId, envelope }] }` with `envelope` a base64url sealed-sender envelope.

- One request addresses one recipient account. Sync copies to the sender's own other devices are a second request to
  the sender's own username (the calling device is excluded from the deliverable set).
- The server computes the **deliverable set** = devices in the recipient's stored signed list that exist as device
  rows **and have a signed prekey** (minus the calling device when sending to oneself). By construction this equals the
  `devices` of the bundle (§4.1), so a device listed before it has uploaded its keys can never make a send impossible.
  A device that uploads its signed prekey between the sender's bundle fetch and its send changes the set, so that send
  gets `409 stale_device_list` and the client re-fetches. The request must carry `deviceListVersion` equal to the
  stored version and exactly one envelope for every device in the deliverable set. Otherwise
  `409 stale_device_list`, nothing stored; the client re-fetches the bundle and retries.
- An empty deliverable set (for example sending to yourself from your only device) is a successful no-op: `204`, nothing
  stored. The `messages` array may therefore be empty, but must still match the set exactly.
- Envelope bytes are opaque to the server beyond a size window (minimum = the smallest valid seal, 73 bytes;
  maximum 64 KiB, builder may pick a different cap within the 6 MiB-class body limits only if documented) and being
  well-formed base64url. The server never parses, logs or inspects them.
- All-or-nothing: one transaction inserts every envelope. A device removed between the check and the insert (foreign
  key violation) is treated as `409 stale_device_list`, never a 500. After commit, `notifier.notify(accountId,
  deviceId)` is called per device. Response `204`.
- Queue bound: if any target device already holds the per-device maximum number of envelopes, the whole send fails
  `429 queue_full` (new error code) and nothing is stored.
- Sender abuse limits, in memory: a per-sender-account send rate and a per-sender-account count of distinct
  recipient usernames per hour (numbers to the builder). Because sealed sender and delivery tokens come later, every
  send is currently an authenticated "first contact" send; these limits are what stand in for the spec's first-contact
  rate limit.
- No idempotency keys: a retried send can create a duplicate envelope, which the Double Ratchet rejects at the
  receiver (`duplicate_message`).

### 4.3 Storage

New migration `0002`: table `envelopes (id bigserial primary key, account_id, device_id, body bytea, expires_at
bigint)` with a foreign key `(account_id, device_id)` to `devices` `ON DELETE CASCADE` (so deleting a device or the
account removes its queue) and an index on `(account_id, device_id, id)`. `expires_at` = receive time + 30 days from the
injected clock. No sender, no other metadata. A sweeper (same pattern as the sign-up sweeper) deletes expired rows.

### 4.4 Receiving (WebSocket)

`GET /v1/messages/ws` upgrades to a WebSocket.

- **Auth by first frame**: browsers cannot set headers on a WebSocket, and a token in the URL would reach logs. The
  client's first frame is `{type:"auth", token}`; if it does not arrive within 5 seconds, is malformed or the token is
  unknown, the server closes. Unauthenticated sockets are capped (global and per IP prefix) and carry a small max
  frame size.
- After auth the server sends `{type:"ready"}`, then delivers the device's unacknowledged envelopes in id order as
  `{type:"envelope", id, envelope}`, at most a window of N unacknowledged at a time (builder picks N), and
  `{type:"queue_empty"}` once the backlog is drained; later arrivals follow live.
- The client acknowledges with `{type:"ack", ids:[…]}` (ids bounded per frame); the server deletes exactly those rows
  belonging to that device. Unacknowledged envelopes are redelivered on the next connection. An ack for an unknown id
  is ignored.
- One live socket per device: a new connection replaces the old one (old gets close code 4000).
- Keep-alive by ping/pong; idle or unresponsive sockets are closed. Per-socket outgoing buffer is bounded; a slow
  consumer is closed, never allowed to grow server memory.
- When a device is removed, its token revoked, or its account deleted (plan 02 routes: delete device, recovery finish,
  delete account), its socket is closed with a distinct code via `notifier.close`.
- JSON text frames, base64url for bytes. Unknown or oversized frames close the socket.

### 4.5 Notify-device interface

`DeliveryNotifier { notify(accountId, deviceId): void; close(accountId, deviceId, reason): void }` in
`apps/server/src/`. The in-process implementation tracks connected sockets and, on `notify`, makes the socket read the
next envelopes from Postgres, which is the single source of truth. Moving to several nodes later means replacing this
module (for example with `LISTEN/NOTIFY`), not the protocol.

### 4.6 Protocol package and docs

`packages/protocol` gains the request/response types, Ajv schemas, limits and the new error codes (`not_found` 404,
`queue_full` 429). `docs/protocol.md` §9 documents the routes, the WebSocket frames, the deliverable-set rule, limits
and known limitations. The parent spec §5.6 line "Sending also uses the WebSocket" is amended to say sends use HTTP.

## 5. Constraints

- Everything in plan 02's global conventions still holds: strict Ajv, garbage never 500, uniform error bodies, no
  request bodies or identifiers in logs, injected clock, one logical change per transaction.
- Postgres stays the source of truth; process memory holds only sockets and limiter counters.
- Tests run against real Postgres, plus a real WebSocket server on an ephemeral port.

## 6. Testing

Beyond per-route tests: an end-to-end test where Alice and Bob each sign up and publish prekeys, Alice fetches Bob's
bundle, builds a session with `@orbit/crypto`, sends a sealed-sender envelope, Bob receives it over the WebSocket,
decrypts, acknowledges, and replies (this uses `@orbit/crypto` directly; it is not `client-core`). Plus: concurrent
bundle fetches never share a one-time prekey; a send racing a device removal yields 409 not 500; unacknowledged
envelopes are redelivered after reconnect; expired envelopes are swept; revoked tokens close their sockets;
garbage frames and bodies never produce a 5xx or a crash.

## 7. Left to the builder

Exact numbers (rate limits, per-device queue maximum, ack window, frame and envelope size caps, ping interval); the
WebSocket library (it must work with Fastify 5); table and index naming; error-body details for the new codes;
file layout under `apps/server/src/routes/` and `test/`.

## 8. Calls I made (not discussed with the owner)

- Bundle fetch returns only devices listed in the signed list and having a signed prekey, and never consumes
  prekeys of unlisted devices.
- Send is one request per recipient account with a version-equality check and an exact deliverable-set check, rather
  than per-device partial sends or a mismatch-diff response.
- Auth for the WebSocket is a first frame, not a header or URL token.
- The envelope format is the final sealed-sender envelope even though the sender is authenticated for now.
- `not_found` and `queue_full` are new codes; `404` for unknown, pending and retired usernames alike.
- No idempotency keys; duplicates are left for the ratchet to reject.
- (From the builder check) The deliverable set also requires a signed prekey, so it always equals the bundle's devices;
  an empty deliverable set is a `204` no-op.
