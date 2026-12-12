# Orbit 07: Sealed Sender, Message Requests and Safety Codes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Contacts' messages reach each other without the server learning the sender; a stranger's first message waits in Requests, checked against the server's signed record of that name; contacts can be verified by comparing safety codes.

**Architecture:** `@orbit/protocol` gains the delivery-token header, new routes' types, and two content kinds (`profile_key`, `contact_state`). The server stores a hash of each account's delivery token, adds token-gated sealed send and bundle routes, an identity lookup that consumes no prekeys, and a daily distinct-recipient limit on authenticated sends. `@orbit/client-core` gains profile keys, sealed/authenticated send routing with fallback, the request check and request states, block with key rotation, safety codes and verification, decision sync to own devices, and backup v3. `@orbit/web` adds Requests, the safety-code sheet, the verified mark and the blocked list.

**Tech Stack:** TypeScript, pnpm workspace; libsodium (`@orbit/crypto`, unchanged); Fastify 5 + Postgres (`apps/server`); Vitest; React 19 + react-router + Playwright (`apps/web`).

**Spec:** `docs/superpowers/specs/2026-12-12-orbit-07-sealed-sender-requests-design.md` (approved). Background: `docs/protocol.md` §4.9–4.11, §8, §9, §10.3–10.5; parent spec `docs/superpowers/specs/2026-12-08-orbit-design.md` §5.6.

## Global Constraints

- A secret (identity key, backup key, recovery code, password, TOTP secret, device token, **profile key, delivery token**) never goes into a URL, localStorage, sessionStorage, a log line, an error message, or React state outside the component that needs it. The safety number is not logged.
- The delivery token travels only in the header `Orbit-Delivery-Token` (unpadded base64url of 16 bytes). The server stores only `SHA-256(token)` and never stores a sender for any send.
- A sealed route refuses any request that carries an `Authorization` header (`400 bad_request`), and answers one `401 bad_delivery_token` for a wrong, missing or malformed token, an unknown username, and an account without a token.
- No `console.*` in any `src/`; no `dangerouslySetInnerHTML`; no third-party script, font host, analytics or crash reporter; no new runtime dependency in any package; the service worker never handles API or WebSocket requests; one tab runs the client (Web Locks). No camera access and no QR decoder.
- `packages/client-core/src` stays platform-neutral (the `platform-rules` test). Crypto only from `@orbit/crypto` (`generateProfileKey`, `deriveDeliveryToken`, `safetyNumber`, `formatSafetyNumber`, `safetyQrPayload` already exist).
- Every new server reply is validated by client-core before use; anything malformed is `bad_response` and never reaches the store.
- Limits (env name, default): `ORBIT_LIMIT_DELIVERY_TOKEN_PER_ACCOUNT_PER_HOUR` 10; `ORBIT_LIMIT_SEALED_SENDS_PER_IP_PER_HOUR` 600; `ORBIT_LIMIT_SEALED_BUNDLES_PER_IP_PER_HOUR` 120; `ORBIT_LIMIT_SEALED_SENDS_PER_RECIPIENT_PER_HOUR` 1000; `ORBIT_LIMIT_SEND_TARGETS_PER_ACCOUNT_PER_DAY` 20. A wrong token costs 10 units of the per-IP sealed limit of its route. IP keys use the existing `ipPrefix(req.ip)`.
- Client caps: at most 50 open requests (`TIMING.maxOpenRequests = 50`) and 20 stored messages per request (`TIMING.maxRequestMessages = 20`); further envelopes are acknowledged and dropped.
- Backup plaintext becomes `{"v":3,...}`; v1 and v2 still decode. Requests are never backed up. Local wins on merge.
- Every task runs, before its commit: `pnpm -r typecheck` and the touched package's tests. Server and client-core tests need Postgres: `TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres` (start it with `pg_ctlcluster 16 main start` if `pg_lsclusters` shows it down).
- Commit trailers on every commit, exactly:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01Sxts17RLQsaCkdGsXgRgVn`
- Never `git add .superpowers/`. Never run `playwright install`.

## Review Focus

1. **A contact blocks you, or rotates their key, while you have messages queued to them** → the queued message is still delivered on the authenticated route, never lost and never looping between routes (Task 7 test "401 falls back once").
2. **The request check cannot reach the server (offline, 5xx, 429)** → the stranger's message is not lost and not shown unchecked; it arrives after reconnecting (Task 8 test "lookup failure leaves envelope unacknowledged").
3. **Someone forges a stranger's name, or a device id that is not in that name's list** → nothing is stored and no request appears (Task 8 forged-name tests).
4. **Two own devices: one accepts a request, the other blocks the same person** → both devices end in the state of the decision that arrived last, and a decision for a different key is ignored (Task 10 sync test).
5. **A verified contact's key changes and the user accepts the new key** → the contact is no longer verified on every own device and the warning says they had been verified (Task 10 test; Task 13 web test).

---

### Task 1: Protocol wire types, content kinds and errors

**Files:**
- Modify: `packages/protocol/src/types.ts`, `schemas.ts`, `constants.ts`, `errors.ts`, `content.ts`
- Test: `packages/protocol/test/schemas.test.ts`, `test/content.test.ts`

**Interfaces:**
- Produces:
  - `DELIVERY_TOKEN_HEADER = 'orbit-delivery-token'` (lowercase, as Node exposes it) and `LIMITS.deliveryTokenBytes = 16`.
  - `ErrorCode` gains `'bad_delivery_token'` with `ERROR_STATUS.bad_delivery_token = 401`.
  - `interface PutDeliveryTokenRequest { token: string }` (16 bytes base64url); `schemas.putDeliveryToken`.
  - `interface IdentityResponse { identityKey: string; deviceList: <the type of the bundle answer's signed list field, reused, not redeclared> }`.
  - Content union gains `ProfileKeyContent { id; t; kind: 'profile_key'; key: string }` (32 bytes, no `body`/`syncTo`) and `ContactStateContent { id; t; kind: 'contact_state'; username: string; identityKey: string; state: 'trusted' | 'blocked' | 'deleted'; verified: boolean }` (`username` normalised, `identityKey` 32 bytes; no `body`/`syncTo`).

- [ ] **Step 1: Write failing tests**: `schemas.putDeliveryToken` accepts a 16-byte token and rejects 15 or 17 bytes and an extra property; `ERROR_STATUS.bad_delivery_token === 401`; both new content kinds round-trip through `encodeContent`/`decodeContent`; `decodeContent` returns `null` for a `profile_key` with a 31-byte key or a `body`, a `contact_state` with `state: 'request'`, a non-normalised username, a non-boolean `verified`, or a `syncTo`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/protocol test` — expect FAIL.
- [ ] **Step 3: Implement** the additions. In client-core, narrow any exhaustive switch on `kind` so the new kinds are dropped as `unsupported` until Tasks 6 and 10 handle them.
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test && pnpm -r typecheck && pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(protocol): delivery token, identity lookup, profile_key and contact_state content`.

### Task 2: Server delivery-token registration

**Files:**
- Create: `apps/server/migrations/0004_sealed.sql`, `apps/server/test/delivery-token.test.ts`
- Modify: `apps/server/src/routes/account.ts`, `src/routes/recovery.ts`, `src/config.ts`, `src/context.ts`, `test/config.test.ts`, `test/recovery.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: column `accounts.delivery_token_hash bytea NULL` (32 bytes when set). `PUT /v1/account/delivery-token` (Bearer, body `PutDeliveryTokenRequest`) → `204`; stores `SHA-256(token)`, replacing any earlier hash; `429 rate_limited` past `limits.deliveryTokenPerAccountPerHour` (10). Recovery finish (R1 reset path and R2) sets the column to `NULL`. Helper `deliveryTokenMatches(stored: Buffer | null, token: Buffer): boolean` in `src/accounts.ts` (constant-time, `false` when `stored` is null).

- [ ] **Step 1: Write failing tests**: a PUT then a direct DB read shows the SHA-256 of the token and never the token; a second PUT replaces it; an eleventh PUT in an hour is `429`; a malformed body is `400`; without a Bearer token `401 unauthorized`; after recovery finish the column is `NULL`; `deliveryTokenMatches` is false for null, wrong and right-length-wrong-value tokens; config reads the new env var with default 10.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- delivery-token recovery config` — expect FAIL.
- [ ] **Step 3: Implement** the migration, route, limiter and recovery reset.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` — expect PASS.
- [ ] **Step 5: Commit** `feat(server): register a delivery token hash`.

### Task 3: Server sealed send and sealed bundle routes

**Files:**
- Create: `apps/server/src/routes/sealed.ts`, `apps/server/test/sealed.test.ts`
- Modify: `apps/server/src/routes/messages.ts`, `src/routes/bundles.ts` (extract the shared send and bundle bodies into functions both routes call), `src/app.ts`, `src/config.ts`, `src/context.ts`

**Interfaces:**
- Consumes: Task 2 `deliveryTokenMatches`.
- Produces:
  - `POST /v1/sealed/messages/:username` and `GET /v1/sealed/bundles/:username`, no Bearer; header `Orbit-Delivery-Token`. Same request body, answers, `409 stale_device_list`, queue bound, envelope limits and notifier call as the authenticated routes (shared code, not copied).
  - Order of checks: `Authorization` present → `400 bad_request`; per-IP limit → `429`; token header missing/malformed, unknown or invalid username, null hash or mismatch → `401 bad_delivery_token` and 10 units charged to the per-IP limit; per-recipient limit (sends only) → `429`; then the shared body.
  - Limits: `sealedSendsPerIpPerHour` 600, `sealedBundlesPerIpPerHour` 120, `sealedSendsPerRecipientPerHour` 1000, with the env names in Global Constraints.
  - Log lines: only the existing fixed messages; no token, name or address.

- [ ] **Step 1: Write failing tests** in `sealed.test.ts`:
  - with a registered token, a sealed send delivers to the recipient's WebSocket exactly like an authenticated send, and the envelope row has no sender column populated (assert the table's columns are unchanged from 0002).
  - sealed bundle returns the same shape and consumes one one-time prekey per device.
  - wrong token, missing header, 15-byte token, unknown username, an account with no token → identical `401 {"error":"bad_delivery_token"}` bodies.
  - an `Authorization` header plus a valid token → `400`.
  - after the recipient PUTs a new token, the old one is `401`.
  - `409 stale_device_list` on a wrong `deviceListVersion`.
  - 60 wrong-token requests from one address exhaust the 600 per-IP send budget (the 61st is `429`); per-recipient limit at 1000 (use a config override of 3 to test).
  - captured logs contain neither the token nor the username.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- sealed` — expect FAIL.
- [ ] **Step 3: Implement** the extraction and the two routes.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` — expect PASS (all existing message and bundle tests unchanged).
- [ ] **Step 5: Commit** `feat(server): sealed send and bundle routes gated by delivery token`.

### Task 4: Server identity lookup and the daily first-contact limit

**Files:**
- Create: `apps/server/src/routes/identity.ts`, `apps/server/test/identity.test.ts`
- Modify: `apps/server/src/routes/messages.ts`, `src/app.ts`, `src/config.ts`, `src/context.ts`, `test/messages.test.ts`, `test/config.test.ts`
- Docs: `docs/protocol.md` §8 (route table: delivery token, sealed routes, identity; §8.7 limits; error table), §9.10 item 1 rewritten as closed for contacts, new limitation "network correlation" (spec §3)

**Interfaces:**
- Produces:
  - `GET /v1/identity/:username` (Bearer) → `200 IdentityResponse`; `404 not_found` for unknown or invalid names. Charges the same buckets as `GET /v1/bundles` (per account, per distinct target, per IP); consumes no prekeys.
  - Authenticated `POST /v1/messages/:username` also enforces `sendTargetsPerAccountPerDay` (20): a 21st distinct recipient in 24 hours is `429 rate_limited` with `Retry-After`; repeat sends to an already counted recipient are not limited by it.

- [ ] **Step 1: Write failing tests**: identity returns the same key and signed list the bundle route returns, and the recipient's one-time prekey count is unchanged afterwards; unknown name `404`; without Bearer `401`; 61 lookups in an hour hit the bundle account limit; 20 distinct recipients pass, the 21st is `429`, a 22nd send to the 1st recipient passes; the counter resets after 24 h (move the limiter clock).
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- identity messages config` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` — expect PASS.
- [ ] **Step 5: Update `docs/protocol.md`** for Tasks 2–4; commit `feat(server): identity lookup and daily first-contact limit`.

### Task 5: client-core records and API calls

**Files:**
- Modify: `packages/client-core/src/state.ts`, `src/api.ts`, `src/errors.ts`, `src/constants.ts`, `src/types.ts`
- Test: `packages/client-core/test/state.test.ts`, `test/api.test.ts`, `test/hostile-server.test.ts`

**Interfaces:**
- Produces:
  - `AccountRecord` gains `profileKey?: string` (32 bytes base64url), `deliveryTokenRegistered?: boolean`, `rotationPending?: boolean`, `profileKeyShared?: boolean` (existing contacts got the key once).
  - `ContactRecord.state` becomes `'trusted' | 'changed' | 'request' | 'blocked'`; gains `profileKey?: string`, `verified?: boolean`, `verifiedKey?: string`, `requestCount?: number`.
  - `OutboxRecord.kind` gains `'profile_key' | 'contact_state'`; `OutboxLeg` gains `route?: 'sealed' | 'auth'` (absent = decided at send time).
  - `TIMING.maxOpenRequests = 50`, `TIMING.maxRequestMessages = 20`.
  - `Api` gains: `putDeliveryToken(token: Bytes): Promise<void>`; `identity(username): Promise<IdentityResponse>` (validated like a bundle's list; `404` → `OrbitError('not_found')`); `sealedBundle(username, token: Bytes)` and `sealedSend(username, token: Bytes, req)` returning the same results as `bundle`/`send`, plus `{ kind: 'bad_delivery_token' }` for that `401`. Sealed calls never attach `Authorization` and never trigger `onUnauthorized`.

- [ ] **Step 1: Write failing tests**: old records without the new fields parse; a sealed call's transport request has the header and no `authorization`; a sealed `401 bad_delivery_token` returns that result and does not emit `signedOut`; hostile-server: malformed identity answers (wrong key length, list for another name, extra fields) reject `bad_response`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- state api hostile` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): profile key and request records, sealed and identity api calls`.

### Task 6: client-core profile-key lifecycle and the `profile_key` message

**Files:**
- Create: `packages/client-core/src/profile.ts`, `packages/client-core/test/profile.test.ts`
- Modify: `src/client.ts` (`start`), `src/outbox.ts`, `src/receive.ts`, `src/account.ts` (sign-up, login, link, restore paths)

**Interfaces:**
- Consumes: Task 5.
- Produces:
  - Recovery R1 and R2 set `deliveryTokenRegistered = false` (the server cleared the hash, Task 2).
  - `ensureProfileKey(core): Promise<void>` — runs in `start()`: generates and stores a profile key if absent, registers its token while `deliveryTokenRegistered` is not true, and once (`profileKeyShared`) queues a `profile_key` entry to every `trusted` contact with a pin. A failed registration leaves the flag false and retries at the next start.
  - `queueProfileKey(core, to: string, batch: StoreOp[]): void` — adds a `profile_key` outbox entry (no message record, no sync leg).
  - `client.send(username, text)` to a name we hold no contact record for (or a record without our key shared) queues a `profile_key` entry first, then the text, in the same batch.
  - Receive: `profile_key` from a pinned sender stores `profileKey` on their record (no message, no event); from an own device it is ignored except as defined in Task 9.

- [ ] **Step 1: Write failing tests** (real-server world): after sign-up and `start()`, the server holds the hash of `deriveDeliveryToken(profileKey)`; alice sends to bob (no contact yet) → two outbox entries, `profile_key` before text, both delivered, bob's record of alice holds alice's profile key; restarting does not re-register or re-share; an upgraded store (contacts present, no profile key) shares the key with each pinned contact exactly once; registration failing with a network error is retried on the next start; after `recoverFinish` (R2, which clears the server's hash) the same profile key is registered again at the next start.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- profile` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): profile key, delivery token registration and sharing`.

### Task 7: client-core send routing

**Files:**
- Modify: `packages/client-core/src/outbox.ts`, `src/recipients.ts`
- Test: `packages/client-core/test/send-routing.test.ts`

**Interfaces:**
- Consumes: Tasks 5–6.
- Produces: per leg, the route is sealed when the target is the own account (own token) or the contact record holds `profileKey`; otherwise authenticated. Bundle fetches for that leg use the same route. A sealed `bad_delivery_token` in one batch deletes the contact's `profileKey`, keeps the leg's stored envelopes (they do not depend on the route), and the same delivery step retries once on the authenticated route. Network failures never drop a profile key.

- [ ] **Step 1: Write failing tests**: with bob's key held, alice's send and bundle fetch carry the token header and no Authorization (inspect the transport log); sync legs to alice's second device are sealed with her own token; "401 falls back once": bob re-registers a new token, alice's queued message is delivered via the authenticated route, alice's record of bob has no profile key, the next send is authenticated, and the transport log shows exactly one sealed attempt; a network failure on a sealed send keeps the profile key and the route; a `404` on the authenticated fallback is `failed`/`unknown_recipient`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- send-routing` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS (existing send and outbox-state tests unchanged).
- [ ] **Step 5: Commit** `feat(client-core): sealed routes for contacts with authenticated fallback`.

### Task 8: client-core request check and request state on receive

**Files:**
- Create: `packages/client-core/src/requests.ts`, `packages/client-core/test/requests-receive.test.ts`
- Modify: `src/receive.ts`, `src/connection.ts` (leave an envelope unacknowledged and skip that claimed name for the rest of the connection), `src/history.ts` (`conversations()` excludes `request` and `blocked`)

**Interfaces:**
- Produces:
  - `checkStranger(core, claimed: string, deviceId: number, remoteIdentityKey: Bytes): Promise<'ok' | 'forged' | 'retry'>` — `GET /v1/identity`, verify list (minimum version 0), device id in list, key equal. `'retry'` on network failure, `5xx` or `429`.
  - A first decryptable envelope from a name with no record → `ok`: one batch writes the contact (`state: 'request'`, pin, list version and ids), the session, the message, `requestCount = 1`; emits `requestReceived { username }`. `forged`: acknowledge, drop, emit nothing. `retry`: no write, no ack.
  - Further envelopes from a `request` contact store messages until `requestCount` reaches 20; past it they are acknowledged and dropped. A 51st new request is dropped. A `request` contact under another key follows the existing held/changed path.
  - Envelopes whose claimed name has a `blocked` record are acknowledged and dropped before decryption.
  - `ClientEvents` gains `requestReceived: { username: string }` and `requestChanged: { username: string }`.

- [ ] **Step 1: Write failing tests**: a stranger's message creates a request and no conversation; a forged sender name (sealed by mallory claiming alice) is dropped with no record; a claimed device id not in the list is dropped; "lookup failure leaves envelope unacknowledged": with the identity route failing (transport fault), the envelope is redelivered on reconnect and then becomes a request, and no one-time prekey was consumed twice (the session works); 21st message in a request and 51st request are dropped; a blocked name's envelope is dropped without touching sessions.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- requests-receive` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): check strangers and hold their messages as requests`.

### Task 9: client-core request decisions, block and rotation

**Files:**
- Modify: `packages/client-core/src/requests.ts`, `src/profile.ts`, `src/client.ts`, `src/types.ts`
- Test: `packages/client-core/test/requests.test.ts`, `test/rotation.test.ts`

**Interfaces:**
- Produces on `OrbitClient`:
  - `requests.list(): Promise<{ username: string; count: number; last: Message | null }[]>` (newest first); `messages(username)` also reads a request's messages.
  - `requests.accept(username)`: `request` → `trusted`, queues our `profile_key` to them; emits `requestChanged`. Sending to a `request` contact accepts it first.
  - `requests.delete(username)`: one batch deletes the record, sessions and messages.
  - `contacts.block(username)` (works on `request`, `trusted`, `changed`): keeps only the pin, state `blocked`, deletes sessions, messages, held envelopes, outbox entries to them, `profileKey`, `verified`; then rotates. `contacts.unblock(username)` deletes the record. `contacts.blocked(): Promise<string[]>`.
  - `rotateProfileKey(core)`: new key, `rotationPending = true` in the same batch; register; on success one batch stores the key, clears the flag and queues one `profile_key` entry per `trusted` contact plus one to the own account's other devices (sync leg). `start()` resumes a pending rotation.
  - Receive: a `profile_key` from an own device replaces the account's profile key (no re-registration; the sender registered it).

- [ ] **Step 1: Write failing tests**: accept moves the chat into `conversations()` and bob then receives alice's key and sends sealed; delete removes everything and a later message is a new request; block from a request and from a trusted contact; after block bob's sealed send gets `401` and falls back, and alice drops it; carol (another trusted contact) receives the new key and her next send is sealed with the new token; a rotation interrupted after the key was generated but before registration resumes at `start()`; alice's second device ends with the same profile key.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- requests rotation` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): accept, delete and block requests; rotate the profile key on block`.

### Task 10: client-core safety codes, verification and decision sync

**Files:**
- Create: `packages/client-core/src/verify.ts`, `packages/client-core/test/verify.test.ts`, `test/contact-sync.test.ts`
- Modify: `src/identity.ts` (`accept` clears verification; `status` reports it), `src/requests.ts`, `src/receive.ts`, `src/client.ts`, `src/types.ts`

**Interfaces:**
- Produces:
  - `contacts.safetyCode(username): Promise<{ digits: string; formatted: string; qr: Uint8Array }>` — `safetyNumber(own username, own key, their username, pinned key)`, `formatSafetyNumber`, `safetyQrPayload`; `invalid_state` without a pin.
  - `contacts.verify(username)` / `contacts.unverify(username)` (`trusted` contacts only, else `invalid_state`).
  - `IdentityStatus` gains `verified: boolean` and `wasVerified: boolean` (true while `changed` if the old key had been verified).
  - `identity.accept` clears `verified` and `verifiedKey`.
  - Every accept, delete, block, unblock, verify and unverify queues a `contact_state` entry to the own account's other devices (sync leg only). Receiving one from an own device: applied in arrival order when its `identityKey` equals the local pin or there is no local record (then created in that state, with the pin); `deleted` deletes; a different key is ignored.

- [ ] **Step 1: Write failing tests**: alice's and bob's `safetyCode` digits are equal; formatting is 12 groups of 5; verify then status shows `verified: true`; a key change on a verified contact: status `changed` with `wasVerified: true`, accept clears it; sync: alice-1 accepts, alice-2 (which also has the request) shows it accepted; alice-1 blocks after alice-2 accepted → both blocked; a `contact_state` naming another key is ignored; verify on one device shows verified on the other.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- verify contact-sync` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): safety codes, verification and contact decision sync`.

### Task 11: client-core backup v3, documentation and hardening

**Files:**
- Modify: `packages/client-core/src/backup.ts`, `src/recovery.ts`, `test/backup.test.ts`, `test/recovery.test.ts`, `test/log-scan.test.ts`, `test/scenario.test.ts`, `docs/protocol.md` §10

**Interfaces:**
- Produces: backup content `{ v: 3, identityPrivateKey, contacts: BackupContact[], ownListVersion, seq, profileKey? }`; `BackupContact` gains `state?: 'trusted' | 'blocked'`, `verified?: boolean`, `verifiedKey?: string`, `profileKey?: string`. `request` contacts are left out. v1 and v2 decode with the new fields absent. Restore stores the own profile key, sets `deliveryTokenRegistered = false` so `start()` re-registers, and keeps `verified` only when `verifiedKey` equals the final pin. Pin changes, state, verification and profile keys make the backup dirty.

- [ ] **Step 1: Write failing tests**: round-trip v3; a v2 box decodes; requests are absent from an uploaded backup; restore on a new device gives the same profile key, re-registers, and keeps verification for an unchanged pin but not for a changed one; a blocked contact stays blocked after restore; log-scan covers the new paths (no profile key, token or safety digits in any emitted string); scenario: stranger → request → accept → sealed chat → block.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- backup recovery log-scan scenario` — expect FAIL.
- [ ] **Step 3: Implement**; rewrite `docs/protocol.md` §10.4 "The stranger limitation" as the request check, document routing, requests, rotation, verification, sync and backup v3 in §10, and the new events.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): backup v3 with contact decisions and profile key; docs`.

### Task 12: Web: Requests and the blocked list

**Files:**
- Create: `apps/web/src/screens/Requests.tsx`, `apps/web/src/screens/RequestView.tsx`, `apps/web/src/screens/BlockedSection.tsx`
- Modify: `apps/web/src/test-support/fake-client.ts`, `src/app/hooks.ts`, `src/app/routes.tsx`, `src/ui/layout/nav.tsx`, `src/ui/layout/TabBar.tsx`, `src/screens/ChatList.tsx`, `src/screens/Settings.tsx`, `src/styles/screens.css`
- Test: `apps/web/src/screens/Requests.test.tsx`, `RequestView.test.tsx`, `BlockedSection.test.tsx`

**Interfaces:**
- Consumes: Tasks 8–10 client API.
- Produces:
  - Routes `/requests` and `/requests/:username`.
  - Phone: the tab bar gains "Requests" between Chats and Devices, with a count badge when non-zero. Wide layout: a "Requests" section (heading and rows) above the chat list when any exist; the rail has no Requests item.
  - Request view: the full message text, read only (no composer), and buttons "Accept", "Delete", "Block". Line under the messages: "Accepting lets <name> message you like a contact." Block opens a confirm dialog: title "Block <name>?", text "They won't be able to message you. They aren't told.", buttons "Block" and "Cancel". After any action, navigate to `/`.
  - Settings: "Blocked people" section listing names with "Unblock"; hidden when empty.
  - `useRequests()` hook re-reads on `requestReceived` and `requestChanged`.

- [ ] **Step 1: Write failing tests** (FakeClient): a request appears in Requests and not in chats; accepting calls `requests.accept` and the chat appears; delete and block (after confirm) call the client and leave the view; the phone tab shows the count; the wide layout shows the section only when requests exist; Settings lists blocked names and Unblock calls `contacts.unblock`; no request text is rendered via `dangerouslySetInnerHTML` (existing scan).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- Requests RequestView BlockedSection` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): message requests and blocked people`.

### Task 13: Web: safety-code sheet and verified mark

**Files:**
- Create: `apps/web/src/screens/SafetyCodeSheet.tsx`, test `SafetyCodeSheet.test.tsx`
- Modify: `apps/web/src/screens/ContactDetails.tsx`, `src/screens/Conversation.tsx` (header mark), `src/screens/KeyChangedSheet.tsx`, `src/ui/KeyChangedBanner.tsx`, FakeClient, styles

**Interfaces:**
- Produces:
  - Contact details: button "Verify safety code" (or "Safety code" when verified) opening the sheet, and a "Verified" pill when verified. Conversation header shows the same pill.
  - Sheet: title "Safety code with <name>"; the code in 12 groups of 5 as a 4 × 3 grid (monospace, `aria-label` reading the digits in groups); the QR from `ui/qr` of `qr`; text "Compare these numbers with <name>, in person or on a call. If they match, your chat is end-to-end encrypted with the right person."; button "I compared the numbers" (calls `contacts.verify`) or, when verified, "Mark as not verified" (`contacts.unverify`).
  - Key-changed sheet and banner: when `wasVerified`, an extra line "You verified <name> before. Compare the new safety code after accepting."

- [ ] **Step 1: Write failing tests**: the sheet shows 60 digits grouped and the QR; the button calls verify and the pill appears in details and header; unverify removes it; the key-changed sheet shows the extra line only when `wasVerified`; the safety code is not stored in any React state above the sheet (the sheet calls `contacts.safetyCode` itself on open).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- SafetyCodeSheet ContactDetails KeyChanged` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): safety codes and verified contacts`.

### Task 14: Web end-to-end, docs and roadmap

**Files:**
- Create: `apps/web/e2e/requests.spec.ts`
- Modify: `apps/web/e2e/a11y.spec.ts`, `apps/web/README.md`, `docs/superpowers/roadmap.md`

**Interfaces:**
- Consumes: everything above; e2e helpers in `apps/web/e2e/helpers.ts` and `world.ts`.

- [ ] **Step 1: Write the e2e tests** (Chromium, real server): alice writes to bob, who has never talked to her → bob sees one request with the text and no chat; bob accepts, replies, and alice sees the reply (and the server's request log shows bob's reply arrived on the sealed route: assert via the test server's route counter); a second stranger is blocked and their next message never appears; alice and bob open the safety-code sheet, the digits match, alice marks bob verified and the pill shows. a11y: the Requests list, request view, block dialog and safety-code sheet pass the existing axe checks.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web e2e -- --trace off requests a11y` — expect PASS after fixes; then `--repeat-each=3` on `requests.spec.ts`.
- [ ] **Step 3: Update docs**: `apps/web/README.md` (Requests, safety codes); `docs/superpowers/roadmap.md`: plans 05 and 06 "merged (magicbf/Orbit#3)", plan 07 "implemented" with a one-line summary.
- [ ] **Step 4: Run** `pnpm -r typecheck && pnpm -r test` — expect PASS.
- [ ] **Step 5: Commit** `test(web): requests and safety code end to end; docs and roadmap`.
