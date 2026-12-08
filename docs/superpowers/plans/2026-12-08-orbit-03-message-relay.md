# Orbit Message Relay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the server side of 1:1 messaging to `@orbit/server`: authenticated prekey-bundle fetch, authenticated send of one sealed-sender envelope per recipient device, per-device queues in Postgres, WebSocket delivery with acknowledgements, 30-day expiry, and the notify-device interface.

**Architecture:**
- Requests/responses stay on HTTP (bundle fetch, send). A WebSocket is used only to push queued envelopes to a device and to receive its acknowledgements.
- Postgres is the single source of truth for queues. Process memory holds only sockets and limiter counters. A `DeliveryNotifier` object is the only thing between "an envelope was stored" and "a socket should look at its queue", so a multi-node setup later replaces that one module.
- Envelopes are opaque bytes in the final sealed-sender wire format (`docs/protocol.md` §4.9). Rows carry only recipient account, recipient device, bytes and an expiry.

**Tech Stack:** as plan 02 (Node 22, pnpm 10.28.0, TypeScript 5.9.3 strict, Vitest 5.1.2, Fastify 5.12.8, `pg` 8.23.1, PostgreSQL 16) plus `@fastify/websocket` 11.3.8 (runtime) and `ws` 8.23.1 / `@types/ws` 8.18.2 (dev, the test client).

**Spec:** `docs/superpowers/specs/2026-12-08-orbit-03-message-relay-design.md` (approved). Parent spec: `docs/superpowers/specs/2026-12-08-orbit-design.md`. Plan 02 spec and code: `docs/superpowers/specs/2026-12-08-orbit-02-server-accounts-design.md`, `apps/server`. Crypto reference: `docs/protocol.md`.

## Global Constraints

- Everything in plan 02's Global Constraints still holds: AGPL-3.0-only, `@orbit/crypto` is the only crypto, no ORM, JSON with unpadded canonical base64url for every binary value, paths under `/v1`, injected clock (`ctx.now()`; never `now()` in SQL), success with no data is `204`, logs never contain IP addresses, usernames, tokens, headers, query strings, bodies, envelopes or device ids.
- Strict Ajv (no coercion, no stripping), garbage never gives a 5xx, and every error body is exactly `{error: <ErrorCode>}`.
- Fixed values:

  | Item | Value |
  |---|---|
  | Envelope size (decoded) | 73 to 65 536 bytes |
  | Envelopes per send | at most 64 (`LIMITS.maxDevices`), exactly one per deliverable device |
  | Send body limit | 6 291 456 bytes (the same constant as `PUT /v1/backup`) |
  | Envelope lifetime | 30 days = 2 592 000 000 ms, from the injected clock at receive time |
  | Queue maximum per device | 5 000 envelopes (`ORBIT_QUEUE_MAX_PER_DEVICE`) |
  | Bundle fetches | 60 per hour per caller account, 30 distinct target usernames per hour per caller account, 300 per hour per IP prefix |
  | Sends | 120 per minute per caller account, 50 distinct recipient usernames per hour per caller account |
  | WebSocket unacknowledged window | 100 envelopes (`ORBIT_WS_ACK_WINDOW`) |
  | WebSocket auth timeout | 5 000 ms (`ORBIT_WS_AUTH_TIMEOUT_MS`) |
  | WebSocket ping interval | 30 000 ms (`ORBIT_WS_PING_INTERVAL_MS`); a socket that does not answer a ping within one more interval is closed |
  | Unauthenticated sockets | at most 256 in total and 8 per IP prefix; excess upgrade requests get `429 rate_limited` before the upgrade |
  | Inbound frame size | at most 8 192 bytes; at most 100 ids per `ack` frame |
  | Outbound buffer | a socket whose `bufferedAmount` exceeds 1 048 576 bytes is closed |
  | Close codes | 4000 replaced, 4001 revoked, 4002 unauthorized (bad or missing auth frame, auth timeout), 4003 protocol (malformed or oversized frame, unknown frame type), 4004 slow consumer |

- New error codes: `not_found` (404) and `queue_full` (429). Existing `stale_device_list` (409), `rate_limited` (429), `invalid_credentials` (401), `invalid_request` (400), `too_large` (413) keep their meaning.
- The sender is authenticated by device token in this plan; no route in this plan reads a sender identity out of an envelope.
- Existing code stays in its style: route files export `registerXRoutes(app)`; transactions use `withTx`; `ApiError(code, retryAfterSeconds?)`; tokens go through `requireDevice`.

## Review Focus

1. **Concurrent prekey draining.** Ten parallel bundle fetches for one account that has three one-time prekeys per device hand out three distinct keys in total and the rest get a bundle without `oneTimePreKey`; no key is ever returned twice. Tested in Task 5.
2. **Username spelling on the path.** `Bob`, `bob`, `b0b!`, a 2 000-character name and an unknown name behave the same where the lowercase form does not exist: `404 not_found` on bundles and sends, never `400` or `500`, and `Bob` finds `bob`. Tested in Tasks 5 and 6.
3. **Send racing a device change.** A send that loses a race with a device removal, a signed-prekey upload or a device-list update is `409 stale_device_list` and stores nothing; never a foreign-key `500`. Tested in Task 6.
4. **Silent, slow or hostile sockets.** A socket that never authenticates, never answers pings, never reads, never acknowledges, or floods garbage frames cannot pin memory or sockets indefinitely or crash the server. Tested in Task 7.
5. **Reconnect and acknowledgement.** After a drop, every unacknowledged envelope is delivered again in id order, and an `ack` naming another device's id, an unknown id or a repeated id deletes nothing it should not and never errors out the socket. Tested in Task 7.

---

## File Structure

```
apps/server/package.json                 (modify) add @fastify/websocket; dev: ws, @types/ws
apps/server/migrations/0002_envelopes.sql        envelopes table and index
apps/server/src/config.ts                (modify) new limits and ws settings
apps/server/src/ratelimit.ts             (modify) admitDistinct helper
apps/server/src/context.ts               (modify) new limiters, notifier
apps/server/src/delivery.ts              DeliveryNotifier interface and InProcessNotifier
apps/server/src/queue.ts                 envelope queue SQL helpers
apps/server/src/app.ts                   (modify) register new routes and websocket plugin, sweep envelopes,
                                         extract authenticateToken
apps/server/src/routes/bundles.ts        GET /v1/bundles/:username
apps/server/src/routes/messages.ts       POST /v1/messages/:username
apps/server/src/routes/ws.ts             GET /v1/messages/ws
apps/server/src/routes/devices.ts, recovery.ts, account.ts   (modify) close sockets on revocation
packages/protocol/src/{constants,errors,types,schemas}.ts   (modify)
apps/server/test/                        one test file per task (names in each task) plus helpers/ws.ts
docs/protocol.md                         (modify) new §9
docs/superpowers/specs/2026-12-08-orbit-design.md   (modify) §5.6 sending line
README.md                                (modify) new environment variables
```

---

### Task 1: Protocol additions

**Files:**
- Modify: `packages/protocol/src/constants.ts`, `errors.ts`, `types.ts`, `schemas.ts`
- Test: `packages/protocol/test/constants.test.ts`, `schemas.test.ts`

**Interfaces:**
- Produces:
  - `LIMITS` gains `minEnvelopeBytes: 73`, `maxEnvelopeBytes: 65536`, `maxMessagesPerSend: 64`, `maxAckIds: 100`, `envelopeTtlMs: 2592000000`.
  - `WS_CLOSE = { replaced: 4000, revoked: 4001, unauthorized: 4002, protocol: 4003, slowConsumer: 4004 } as const`.
  - `ErrorCode` gains `'not_found'` (404) and `'queue_full'` (429) in `ERROR_STATUS`.
  - Types: `BundleDeviceWire { deviceId: number; signedPreKey: SignedPreKeyWire; oneTimePreKey?: OneTimePreKeyWire }`, `BundleResponse { identityKey: string; deviceList: SignedDeviceListWire; devices: BundleDeviceWire[] }`, `SendMessagesRequest { deviceListVersion: number; messages: { deviceId: number; envelope: string }[] }`, `WsClientFrame = { type: 'auth'; token: string } | { type: 'ack'; ids: number[] }`, `WsServerFrame = { type: 'ready' } | { type: 'envelope'; id: number; envelope: string } | { type: 'queue_empty' }`.
  - `schemas.sendMessages`: object, no extra properties, required `deviceListVersion` (integer ≥ 0) and `messages` (array, `maxItems` 64, items objects with required `deviceId` (integer 0…2^32−1) and `envelope` (base64url string of at most `maxEnvelopeBytes`, pattern as the other binary fields)).

- [ ] **Step 1: Write the failing tests**
  - `constants.test.ts`: the five new `LIMITS` values and the five `WS_CLOSE` values are pinned.
  - `schemas.test.ts` (Ajv, as the existing cases are written): `sendMessages` accepts an empty `messages` array and a 64-item array, rejects 65 items, a missing `deviceListVersion`, an extra field, a negative or fractional `deviceId`, an envelope with `=` padding or `+`/`/`, and an envelope longer than `ceil(65536*4/3)` characters.
  - errors: `ERROR_STATUS.not_found === 404`, `ERROR_STATUS.queue_full === 429`.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/protocol test`). Expected: FAIL.
- [ ] **Step 3: Implement** the constants, error codes, types and schema.
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(protocol): relay types, limits, schemas and error codes`.

---

### Task 2: Configuration, limiters and context

**Files:**
- Modify: `apps/server/src/config.ts`, `ratelimit.ts`, `context.ts`, `apps/server/test/helpers/config.ts`
- Test: `apps/server/test/config.test.ts`, `ratelimit.test.ts`

**Interfaces:**
- Consumes: `SlidingWindowCounter` (`add`, `isLimited`, `retryAfterSeconds`), `Config`, `AppContext`.
- Produces:
  - `Config.limits` gains `bundlesPerAccountPerHour`, `bundleTargetsPerAccountPerHour`, `bundlesPerIpPerHour`, `sendsPerAccountPerMinute`, `sendRecipientsPerAccountPerHour`; `Config` gains `queueMaxPerDevice: number` and `ws: { ackWindow: number; authTimeoutMs: number; pingIntervalMs: number }`. Environment variables, each parsed with `intVar` (min 1): `ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR` (60), `ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR` (30), `ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR` (300), `ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE` (120), `ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR` (50), `ORBIT_QUEUE_MAX_PER_DEVICE` (5000), `ORBIT_WS_ACK_WINDOW` (100, max 1000), `ORBIT_WS_AUTH_TIMEOUT_MS` (5000), `ORBIT_WS_PING_INTERVAL_MS` (30000).
  - `export function admitDistinct(pairs: SlidingWindowCounter, perAccount: SlidingWindowCounter, accountKey: string, pairKey: string): number` in `ratelimit.ts`. `pairs` must be built with `max: 1`. Returns 0 and records when the pair is already known (no new entry, so the window is not extended) or when it is new and `perAccount` is not limited (it then records the pair and one `perAccount` hit); returns `perAccount.retryAfterSeconds(accountKey)` (≥ 1) and records nothing when the pair is new and `perAccount` is limited.
  - `AppContext` gains `bundleAccountLimiter`, `bundleIpLimiter` (`SlidingWindowCounter`), `bundlePairs`, `bundleTargets` (the `admitDistinct` pair for bundle targets), `sendAccountLimiter`, `sendPairs`, `sendRecipients`, and `notifier: DeliveryNotifier` (type from Task 4; add the field in Task 4, not here).
  - `testConfig` gets the new fields with the defaults above except `ws: { ackWindow: 100, authTimeoutMs: 300, pingIntervalMs: 200 }` so socket tests run fast.

- [ ] **Step 1: Write the failing tests**
  - `config.test.ts`: defaults equal the table above; each variable overrides; `0`, `-1`, `1.5`, `abc` are `ConfigError` naming the variable; `ORBIT_WS_ACK_WINDOW=1001` is rejected.
  - `ratelimit.test.ts`: `admitDistinct` with `perAccount.max = 2`: a first and a second new pair return 0; a third new pair returns ≥ 1 and does not record; re-presenting the first pair returns 0 and does not shorten or extend any window (clock-driven FakeClock check: after the window passes from the first admission the pair is new again); two different accounts do not share `perAccount`.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test config ratelimit`). Expected: FAIL.
- [ ] **Step 3: Implement** the config fields, `admitDistinct`, the limiters in `createContext` (keys bounded by the existing `MAX_KEYS`), and `testConfig`.
- [ ] **Step 4: Run** the same command plus `pnpm --filter @orbit/server typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): relay configuration and limiters`.

---

### Task 3: Envelope storage and queue helpers

**Files:**
- Create: `apps/server/migrations/0002_envelopes.sql`, `apps/server/src/queue.ts`
- Modify: `apps/server/src/app.ts` (sweeper only), `apps/server/test/migrate.test.ts` (migration list)
- Test: `apps/server/test/queue.test.ts`

**Interfaces:**
- Consumes: `Queryable`, `withTx`, the `devices` table.
- Produces:
  - Table `envelopes (id bigserial primary key, account_id uuid not null, device_id int not null, body bytea not null, expires_at bigint not null, foreign key (account_id, device_id) references devices on delete cascade)` and index `envelopes_queue_idx on envelopes (account_id, device_id, id)`.
  - In `queue.ts`:
    - `queueDepth(q: Queryable, accountId: string, deviceId: number): Promise<number>`
    - `insertEnvelope(q: Queryable, accountId: string, deviceId: number, body: Uint8Array, expiresAt: number): Promise<number>` (returns the id)
    - `fetchEnvelopes(q: Queryable, accountId: string, deviceId: number, afterId: number, limit: number, now: number): Promise<{ id: number; body: Uint8Array }[]>` (ids ascending, only `expires_at > now`)
    - `ackEnvelopes(q: Queryable, accountId: string, deviceId: number, ids: number[]): Promise<number>` (rows deleted; only this device's rows)
    - `sweepExpiredEnvelopes(q: Queryable, now: number): Promise<number>` (deletes `expires_at <= now`)
  - The sweeper interval in `app.ts` also calls `sweepExpiredEnvelopes`, logging only a code on failure like the pending sweep.

- [ ] **Step 1: Write the failing tests** (`queue.test.ts`, real Postgres, two accounts with a device `1` each)
  - Insert three envelopes for Alice device 1 and one for Bob device 1: `fetchEnvelopes` for Alice returns her three in ascending id order with byte-identical bodies; `afterId` skips earlier ones; `limit` is respected; an envelope with `expires_at <= now` is not returned.
  - `ackEnvelopes` for Alice with `[idOfBobsEnvelope, 999999, idOfAlice1, idOfAlice1]` deletes exactly one row (Alice's) and leaves Bob's; `queueDepth` agrees before and after.
  - `sweepExpiredEnvelopes` removes only expired rows and returns the count.
  - Deleting a device row (`DELETE FROM devices …`) removes its envelopes; deleting the account removes all.
  - Inserting for a missing `(account, device)` rejects with SQLSTATE `23503` (the caller maps it in Task 6).
  - `migrate.test.ts` expects `['0001_init.sql', '0002_envelopes.sql']` on a bare database and `[]` on the second run.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test queue migrate`). Expected: FAIL.
- [ ] **Step 3: Implement** the migration and the five helpers (parameterised SQL only; ids are `bigint`, which the pool already parses to numbers) and the sweeper call.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): envelope queue storage and expiry sweep`.

---

### Task 4: Delivery notifier

**Files:**
- Create: `apps/server/src/delivery.ts`
- Modify: `apps/server/src/context.ts` (add `notifier: DeliveryNotifier`, created once in `createContext`; `AppDeps` gains optional `notifier?: DeliveryNotifier` so tests can inject a recording one)
- Test: `apps/server/test/delivery.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type CloseReason = 'replaced' | 'revoked';
  export interface DeliveryListener { notify(): void; close(reason: CloseReason): void }
  export interface DeliveryNotifier {
    /** Registers the single listener for a device; an existing listener is closed with 'replaced'. Returns an unregister function (a no-op if this listener was already replaced). */
    register(accountId: string, deviceId: number, listener: DeliveryListener): () => void;
    notify(accountId: string, deviceId: number): void;
    close(accountId: string, deviceId: number, reason: 'revoked'): void;
    closeAccount(accountId: string, reason: 'revoked'): void;
  }
  export class InProcessNotifier implements DeliveryNotifier {}
  ```
  `notify` and `close` never throw (a listener that throws is swallowed so one bad socket cannot break a send) and are no-ops for devices with no listener.

- [ ] **Step 1: Write the failing tests** (pure unit tests with fake listeners)
  - `notify` reaches only the matching `(account, device)`; unknown devices are a no-op.
  - Registering a second listener for the same device closes the first with `'replaced'` and notifies only the second; calling the first's unregister afterwards does not remove the second.
  - `close` and `closeAccount` close the matching listeners with `'revoked'`, remove them, and leave other accounts' listeners alone; `closeAccount` closes all devices of that account.
  - A listener whose `notify` or `close` throws does not stop the others being called and does not throw out of the notifier.
  - Two accounts with the same device id `1` do not interfere.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test delivery`). Expected: FAIL.
- [ ] **Step 3: Implement** `InProcessNotifier` (a `Map` keyed by `${accountId}:${deviceId}` plus per-account key sets) and wire it into the context.
- [ ] **Step 4: Run** the same command and `pnpm --filter @orbit/server typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): delivery notifier interface and in-process implementation`.

---

### Task 5: Prekey bundle fetch

**Files:**
- Create: `apps/server/src/routes/bundles.ts`
- Modify: `apps/server/src/app.ts` (register it)
- Test: `apps/server/test/bundles.test.ts`

**Interfaces:**
- Consumes: `requireDevice`, `normalizeUsername`, `ipPrefix`, `admitDistinct`, `ctx.bundle*` limiters, `b64out`, `BundleResponse`.
- Produces: `registerBundleRoutes(app: FastifyInstance): Promise<void>` and `GET /v1/bundles/:username` behind `requireDevice`.
  - Order: limiters first (per caller account, per IP prefix, distinct targets; each `429 rate_limited` with `Retry-After`; the per-account and per-IP hits are recorded for every request that passes the check), then `normalizeUsername(param)`; an invalid or unknown or non-active username is `404 not_found` (same body for all three, and an invalid name still counts against the limiters; the distinct-target key for an invalid name is its ASCII-lowercased raw string, as `nameKey` in `routes/auth.ts` does).
  - One transaction: load the account (`state = 'active'`, `identity_key`, `device_list_version`, `device_list_ids`, `device_list_signature`); the devices that are in `device_list_ids` and have `signed_prekey IS NOT NULL`, excluding the caller's own device when the target is the caller's own account; for each, consume at most one one-time prekey with `DELETE FROM one_time_prekeys WHERE ctid = (SELECT ctid … WHERE account_id = $1 AND device_id = $2 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id, public_key`. Devices not in the list are never touched.
  - Response: `{ identityKey, deviceList: { username, version, deviceIds, signature }, devices: [{ deviceId, signedPreKey: { id, publicKey, signature }, oneTimePreKey? }] }`, devices ordered by id ascending. A device with no prekey left has no `oneTimePreKey` property.

- [ ] **Step 1: Write the failing tests** (Alice and Bob via `signUp`; Bob has device 1 with 20 one-time prekeys; a second Bob device via `login`)
  - Alice fetches `/v1/bundles/bob`: `200`; `identityKey` equals Bob's identity key; `deviceList` equals the stored signed list (version 1, `[1]`, with Bob's `username`); `devices` has exactly device 1 (device 2 has no signed prekey yet and is not listed); the returned signed prekey verifies with `verifyPreKeyBundle` against Bob's identity key; the one-time prekey is one of the 20 uploaded, and `GET /v1/keys/count` for Bob now says 19.
  - After Bob uploads a signed prekey for device 2 and publishes list `[1,2]` (version 2) the next fetch has both devices and consumes one prekey for device 1 and none for device 2 (it has none uploaded; no `oneTimePreKey`), while an unlisted device 3 with prekeys keeps all of them.
  - Case: `/v1/bundles/Bob` finds Bob. Unknown name, pending name, a retired name (real account deletion), `b0b!`, a 2 000-character name and an empty-ish `%20` each give `404 {error:'not_found'}` with identical bodies and header names.
  - Review Focus 1: Bob with exactly three one-time prekeys on device 1; ten parallel fetches (distinct caller accounts, so no limiter interferes) return exactly three distinct one-time prekey ids across all responses and seven bundles without `oneTimePreKey`; Bob's count is 0.
  - Own account: Alice (devices 1 and 2, both listed with signed prekeys) fetching `/v1/bundles/alice` with device 1's token gets only device 2.
  - No token or a revoked token: `401`.
  - Limits: the 61st fetch in an hour by one account is `429` with `Retry-After`; fetching 31 distinct usernames in an hour is `429` on the 31st distinct name while repeated fetches of already-seen names are not counted as new targets; an IP prefix over 300 is limited; an invalid username counts toward the limits.
  - Logs: a captured log of a fetch contains neither usernames nor key bytes.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test bundles`). Expected: FAIL.
- [ ] **Step 3: Implement** the route. Row locking is what makes the parallel test pass: do not select-then-delete in two statements.
- [ ] **Step 4: Run** the same command. Expected: PASS (run it three times to check the parallel test is stable).
- [ ] **Step 5: Commit** `feat(server): prekey bundle fetch with atomic one-time prekey consumption`.

---

### Task 6: Send

**Files:**
- Create: `apps/server/src/routes/messages.ts`
- Modify: `apps/server/src/app.ts` (register it)
- Test: `apps/server/test/messages.test.ts`

**Interfaces:**
- Consumes: `requireDevice`, `normalizeUsername`, `b64in`, `schemas.sendMessages`, `SendMessagesRequest`, `ctx.sendAccountLimiter`, `ctx.sendPairs`, `ctx.sendRecipients`, `admitDistinct`, queue helpers, `ctx.notifier`, `withTx`, `LIMITS`.
- Produces: `registerMessageRoutes(app)` and `POST /v1/messages/:username` behind `requireDevice` with `bodyLimit: 6291456` (reuse the existing backup body-limit constant; export it from one place if it is not already shared). Responds `204`.
  - Before the transaction: decode every envelope with `b64in` (size window 73…65 536 bytes else `400 invalid_request`); duplicate `deviceId`s in the request are `400`; limiters: `sendAccountLimiter` (record every request that passes the check) and `admitDistinct` on the recipient username (a limited result is `429` with `Retry-After`; nothing stored). An invalid, unknown or non-active recipient is `404 not_found` (the distinct-recipient key for an invalid name is its ASCII-lowercased raw string, as `nameKey` in `routes/auth.ts` does).
  - Transaction: load the recipient account; if `deviceListVersion` differs from the stored version, `409 stale_device_list`. The deliverable set is the devices in `device_list_ids` that exist and have `signed_prekey IS NOT NULL`, minus the caller's device when the recipient is the caller's own account; lock those device rows `FOR SHARE`. The request's `deviceId` set must equal it exactly, else `409 stale_device_list`. An empty set with an empty `messages` array is a `204` no-op (and is not counted against the recipient limit). If any target device's `queueDepth` is already `config.queueMaxPerDevice`, `429 queue_full` (no `Retry-After`) and nothing is stored. Insert every envelope with `expires_at = now + LIMITS.envelopeTtlMs`; a `23503` foreign-key violation maps to `409 stale_device_list`. After commit call `ctx.notifier.notify(accountId, deviceId)` for each target.

- [ ] **Step 1: Write the failing tests** (`messages.test.ts`; Alice and Bob, Bob with devices 1 and 2 both listed with signed prekeys; envelopes are random 100-byte strings, the server never parses them)
  - Happy path: Alice sends `deviceListVersion: 2` with one envelope per Bob device: `204`; Bob's queue (`fetchEnvelopes`) holds exactly those bytes for the right devices and nothing else is stored (the `envelopes` row has no column naming Alice); a recording notifier saw `notify` once per device after the commit.
  - Mismatches (nothing stored for each, rows unchanged): envelope for device 1 only → `409 stale_device_list`; an extra envelope for device 3 → `409`; wrong `deviceListVersion` (1 and 3) → `409`; a device that is a row but not in the signed list is not required and not allowed.
  - A listed device with no signed prekey is not in the deliverable set: sending only to the other device succeeds; after that device uploads its signed prekey the same request is `409`.
  - Sending to yourself: Alice with devices 1 and 2 listed sends from device 1 with one envelope for device 2 → `204`; from her only device with `messages: []` → `204` and nothing stored.
  - Size window and shape: a 72-byte and a 65 537-byte envelope, a padded or non-url-safe envelope, duplicate `deviceId`s, 65 messages, a missing field → `400 invalid_request`; a body over 6 291 456 bytes → `413`; nothing stored for any of them.
  - Review Focus 2: `/v1/messages/Bob` delivers to bob; an unknown, pending, retired, invalid (`b0b!`) or 2 000-character recipient → `404 not_found` with identical bodies; no token → `401`.
  - Review Focus 3, deterministic with a held lock from a second connection as in `test/write-races.test.ts`: (a) hold a `DELETE` of Bob's device 2 uncommitted, start the send, commit the delete → `409`, nothing stored, no 500; (b) a send arriving after a device-list update to `[1]` but with the old version → `409`; (c) force a `23503` by deleting the device between the check and the insert via the test-only injection point you add (a dependency-injected hook in the route registration is acceptable) → `409`.
  - Limits: the 121st send in a minute by one account → `429` with `Retry-After`; the 51st distinct recipient in an hour → `429` while resending to known recipients is not counted as new; `queue_full` after filling a device queue to `queueMaxPerDevice` (use a config override of 3) with nothing stored for either device of the failed send (all-or-nothing across devices).
  - Expiry: stored `expires_at` equals the FakeClock time plus 30 days.
  - Logs: neither usernames, device ids nor envelope bytes appear in a captured log.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test messages`). Expected: FAIL.
- [ ] **Step 3: Implement** the route.
- [ ] **Step 4: Run** the same command three times. Expected: PASS each time.
- [ ] **Step 5: Commit** `feat(server): send encrypted envelopes to a recipient's devices`.

---

### Task 7: WebSocket receive

**Files:**
- Create: `apps/server/src/routes/ws.ts`, `apps/server/test/helpers/ws.ts`
- Modify: `apps/server/package.json` (`pnpm --filter @orbit/server add @fastify/websocket@11.3.8` and `pnpm --filter @orbit/server add -D ws@8.23.1 @types/ws@8.18.2`), `apps/server/src/app.ts` (register `@fastify/websocket` with `options.maxPayload: 8192`, register the route; extract `authenticateToken(pool: Pool, token: string): Promise<DeviceAuth | null>` from `requireDevice` and have both use it; `/v1/messages/ws` must not trip the 404 handler or the request-log hook)
- Test: `apps/server/test/ws.test.ts`

**Interfaces:**
- Consumes: `authenticateToken`, queue helpers (`fetchEnvelopes`, `ackEnvelopes`), `ctx.notifier`, `ctx.config.ws`, `ctx.now`, `WS_CLOSE`, `WsClientFrame`, `WsServerFrame`, `toBase64Url`.
- Produces:
  - `registerWsRoutes(app)`: `GET /v1/messages/ws` (WebSocket). An `onRequest` hook counts unauthenticated sockets (total 256, 8 per `ipPrefix(req.ip)`) and answers `429 rate_limited` before the upgrade when over; the counters are released when the socket authenticates or closes.
  - Protocol, JSON text frames only (binary frames close with 4003): the first frame must be `{type:"auth", token}` within `ws.authTimeoutMs`, else close 4002. A bad, unknown or malformed token closes 4002 (same close code and reason for each). After auth the server registers a `DeliveryListener` with `ctx.notifier` (replacing any older socket of the device, which closes 4000), sends `{type:"ready"}`, then runs the pump: send up to `ws.ackWindow − inFlight` envelopes with `id > lastSentId` (ascending, expired excluded) as `{type:"envelope", id, envelope}`; when a pump finds nothing more and the backlog was never reported, send `{type:"queue_empty"}` once; `notify()` triggers another pump (pumps never run concurrently for one socket: a trigger during a pump schedules exactly one more). `{type:"ack", ids}` (1…100 integers ≥ 1) calls `ackEnvelopes`, removes those ids from the in-flight set and pumps again; unknown, foreign or repeated ids are ignored.
  - Keep-alive: ping every `ws.pingIntervalMs`; a socket that has not answered the previous ping when the next is due is closed. If `socket.bufferedAmount` exceeds 1 048 576 bytes the socket is closed with 4004. A frame that is not valid JSON, not an object, has an unknown `type`, an `auth` after authentication, an `ack` before authentication, or `ids` that are not 1…100 integers closes 4003. `close(reason)` from the notifier closes 4000 (`replaced`) or 4001 (`revoked`). On close the listener is unregistered and timers cleared.
  - `test/helpers/ws.ts`: a small client over `ws` (`openSocket(app, {token?})` listening on an ephemeral port via `app.listen({port: 0})`, collecting frames, `waitFor(predicate)`, `close()`).

- [ ] **Step 1: Write the failing tests** (`ws.test.ts`, real server on an ephemeral port, real Postgres, small timers from `testConfig`)
  - Happy path: Bob (device 1) has two queued envelopes; he connects, sends the auth frame: receives `ready`, `envelope` for each in id order with exact bytes, then `queue_empty`; Alice then sends a third envelope over HTTP and Bob receives it live; Bob acks all three and `queueDepth` is 0.
  - Auth failures: no frame within the timeout → close 4002; a garbage token, an unknown 43-character token and a revoked token → 4002 with the same reason; a binary frame, `"x"`, `[]`, `{type:"ack",ids:[1]}` before auth, `{type:"nope"}` → 4003 or 4002 as specified above (assert the exact code for each).
  - Review Focus 5: Bob receives two envelopes and acks only the first; he disconnects and reconnects: only the second is redelivered. An ack naming Alice's envelope id (another device), id 999999 and a repeated id deletes nothing extra, does not close the socket, and later deliveries continue. 150 queued envelopes with window 100: only 100 arrive until acks free the window; ids stay ascending across windows; no envelope is sent twice on one connection.
  - Replacement and revocation: a second connection for the same device closes the first with 4000 and receives subsequent deliveries; `ctx.notifier.close(...)` (or a real device deletion once Task 8 lands, tested there) closes with 4001.
  - Review Focus 4: eight idle unauthenticated connections from one IP prefix are accepted and the ninth upgrade request gets `429` before upgrading; after they time out new connections are accepted; a client that connects and never answers pings is closed within two ping intervals; a client that never reads while 100 large envelopes are queued is closed with 4004 and the server stays healthy (`GET /v1/health` is 200 afterwards and memory of the socket is released: the notifier no longer holds a listener for the device); a frame larger than 8 192 bytes closes the connection (4003 or the protocol-level 1009) without crashing the server; 2 000 garbage frames in a row end in a close, not a hang.
  - Expired envelopes (FakeClock beyond expiry) are never delivered.
  - Logs: a captured log of a whole session contains neither the token, usernames, device ids nor envelope bytes.
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test ws`). Expected: FAIL.
- [ ] **Step 3: Implement** the route and the `authenticateToken` extraction. Existing tests must still pass unchanged.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` (whole server suite, since `app.ts` changed) three times for the websocket file and once for the rest. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): websocket delivery of queued envelopes`.

---

### Task 8: Close sockets when devices are revoked

**Files:**
- Modify: `apps/server/src/routes/devices.ts` (device removal), `routes/recovery.ts` (finish), `routes/account.ts` (account deletion)
- Test: `apps/server/test/revocation.test.ts`

**Interfaces:**
- Consumes: `ctx.notifier.close`, `ctx.notifier.closeAccount`, `openSocket` helper.
- Produces: after the transaction commits (never before), `DELETE /v1/devices/:id` calls `close(accountId, id, 'revoked')` when a row was actually deleted; `POST /v1/recovery/finish` calls `closeAccount` for the account (the new device has no socket yet); `DELETE /v1/account` calls `closeAccount`. A rollback or a failed request closes nothing.

- [ ] **Step 1: Write the failing tests**
  - With an authenticated socket for Bob's device 2: `DELETE /v1/devices/2` closes it with 4001; a repeated delete (already gone) closes nothing and does not throw; Bob's device 1 socket stays open.
  - Recovery finish closes every socket of the account with 4001; a recovery finish that fails (wrong code) closes nothing.
  - Account deletion closes all of the account's sockets with 4001 and leaves Alice's (another account, same device ids) open.
  - Queued envelopes of a removed device are gone and a new send to that account no longer includes it.
  - Queued envelopes are cascade-deleted by recovery finish and by account deletion (`queueDepth` 0).
- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test revocation`). Expected: FAIL.
- [ ] **Step 3: Implement** the three calls.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): close delivery sockets when devices are revoked`.

---

### Task 9: Hardening and end-to-end test

**Files:**
- Modify: `apps/server/test/hardening.test.ts` (route table, count assertion, log scan)
- Create: `apps/server/test/relay-e2e.test.ts`

**Interfaces:**
- Consumes: every route from Tasks 5–8, `@orbit/crypto` (`createInitiatorSession`, `sessionEncrypt`, `sessionDecrypt`, `decryptPreKeyMessage`, `sealSender`, `openSealedSender`, `identityDhPublic`, `generateSignedPreKey`, `generateOneTimePreKeys`, `MessageType`; read `packages/crypto/src/session.ts` and `sealed.ts` for exact signatures and `docs/protocol.md` §4.5 and §4.9 for the formats).

- [ ] **Step 1: Write the tests**
  - `hardening.test.ts`: add `GET /v1/bundles/:username` and `POST /v1/messages/:username` to the 13-body-shape garbage table with and without a valid token (and update its asserted route count), asserting status ∈ {400, 401, 404, 413, 429} and `{error: <known code>}`; add a WebSocket garbage test (every frame shape from the garbage list, sent before and after auth) asserting the server closes the socket without crashing and `GET /v1/health` stays 200; extend the whole-life log scan so the relay flow (bundle fetch, send, receive, ack) adds none of the usernames, IP `198.51.100.9`, tokens or envelope bytes to the logs.
  - `relay-e2e.test.ts` (Alice and Bob are separate fixtures with real keys; this uses `@orbit/crypto` directly, not a client library): Bob signs up and uploads 20 one-time prekeys; Alice signs up; Alice fetches Bob's bundle, verifies the device list with `verifyDeviceList` and the signed prekey with `verifyPreKeyBundle`, builds `createInitiatorSession`, encrypts "hello bob" with `sessionEncrypt`, wraps it with `sealSender` (recipient = Bob's identity key, content = Alice's username, device id, the message type and body), and sends it with `deviceListVersion`; Bob, connected over the WebSocket, receives it, `openSealedSender`, `decryptPreKeyMessage` (looking up the used signed and one-time prekey), reads "hello bob", acks; Bob replies on the same session (type Normal after Alice has sent the first message and Bob's reply arrives); Alice receives and decrypts it over her own socket; a second message from Alice is type 2 until Alice has received Bob's reply, then type 1; a replay of Alice's first envelope (sent again over HTTP) is rejected by the ratchet at Bob (`duplicate_message`) and does not break the socket; a one-time prekey is never reused for a second fetch.
  - Multi-device: Bob links a second device (`login`), publishes list `[1,2]` and keys for device 2, Alice re-fetches and sends one envelope per device (`409` first with the old version); both Bob devices receive and decrypt their own envelope; Alice's own second device receives a sync copy sent to her own username.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test hardening relay-e2e`. Expected: some FAIL where a route lets garbage through; fix those routes (schema tightening or `ApiError` mapping), not the tests.
- [ ] **Step 3: Run everything**: `pnpm typecheck && pnpm test` at the repository root (twice for the server suite). Expected: PASS with pristine output and no leftover `orbit_test_*` databases.
- [ ] **Step 4: Commit** `test(server): relay hardening and end-to-end messaging scenario`.

---

### Task 10: Documentation

**Files:**
- Modify: `docs/protocol.md` (new §9), `docs/superpowers/specs/2026-12-08-orbit-design.md` (§5.6 sending line), `README.md` (environment table)

- [ ] **Step 1: Write the docs**
  - `docs/protocol.md` §9 "Message relay (plan 03)": route table (method, path, auth, request, response, errors) for bundles, send and the WebSocket; the WebSocket frame table, close codes and ordering/acknowledgement/redelivery rules; the deliverable-set rule and the `409 stale_device_list` client procedure (refetch the bundle, re-encrypt, resend); the queue limits and 30-day expiry; the limiter table; the notifier interface; the log policy; and a "Known limitations (plan 03)" list: authenticated sends reveal the sender to the server until plan 07; a retried send can duplicate an envelope (the ratchet rejects it); bundle fetch tells an authenticated caller whether a username exists (rate-limited); prekey exhaustion is limited but not impossible; one node only, the notifier is in-process; envelope ids are per-database and ordered, not timestamps; a device that never reconnects loses envelopes at 30 days.
  - Parent spec §5.6: replace "Sending also uses the WebSocket." with "Sending uses HTTP; the WebSocket delivers queued envelopes to the device and receives acknowledgements." (one-line note that plan 03 chose this).
  - `README.md`: add the nine new environment variables with defaults to the existing table.
  - Check every status/error code in the new tables against `ERROR_STATUS` and the routes.
- [ ] **Step 2: Run** `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 3: Commit** `docs: message relay reference`.
