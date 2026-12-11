# Orbit 06: Linking and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A brand-new browser can join an Orbit account by typing a code shown on it into a signed-in device, or by using the recovery code; contacts travel in the backup; the three §10.9 gaps (13, 14, 15) are closed.

**Architecture:** `@orbit/crypto` gains a link module (code, request MAC, code-bound seal). The server gains a link mailbox (four routes, one table) and a sweep of unlisted devices; `recovery/start` also returns the next device id. `@orbit/client-core` gains an `awaiting-identity` state, link (new device and approver), recovery R1 and R2, a contact-carrying backup v2 kept current by every device holding the backup key, new-recovery-code with key propagation to own devices, own-list and backup high-water marks, and a logout report. `@orbit/web` adds the screens.

**Tech Stack:** TypeScript, pnpm workspace; libsodium (`@orbit/crypto`); Fastify 5 + Postgres (`apps/server`); Vitest; React 19 + react-router + Playwright (`apps/web`).

**Spec:** `docs/superpowers/specs/2026-12-11-orbit-06-linking-recovery-design.md` (approved). Background: `docs/protocol.md` §2, §4.8, §4.11, §8, §10; parent spec `docs/superpowers/specs/2026-12-08-orbit-design.md` §5.4–5.5.

## Global Constraints

- A secret (identity key, backup key, recovery code, link code, link private key, password, TOTP secret, token) never goes into a URL, localStorage, sessionStorage, a log line, an error message, or React state outside the component that needs it. The link code and link private key are never stored, not even in the encrypted store.
- No `console.*` in any `src/`; no `dangerouslySetInnerHTML`; no third-party script, font host, analytics or crash reporter; the service worker never handles API or WebSocket requests; one tab runs the client (Web Locks).
- `packages/client-core/src` stays platform-neutral: no `node:`, `Buffer`, `process.`, `console.`, `require(` (the `platform-rules` test).
- Crypto only from `@orbit/crypto`. New labels, used exactly as written: `Orbit_LinkCode_v1`, `Orbit_LinkRequest_v1`, `Orbit_LinkBundle_v1`. Each is added to `docs/protocol.md` §2.
- Every new server reply is validated by client-core before use; anything malformed is `bad_response` and never reaches the store.
- Link requests and bundles live 10 minutes (600 000 ms). Unlisted devices are swept 60 minutes (3 600 000 ms) after creation. A link bundle is at most 1 MiB (1 048 576 bytes). At most 5 open link requests per account.
- Link code: 12 characters of the recovery alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (60 bits), shown as `XXXX-XXXX-XXXX`, normalised like the recovery code (uppercase, drop whitespace and `-`, `O→0`, `I→1`, `L→1`).
- Backups keep the existing box (version byte `0x01`, ≤ 4 MiB). The plaintext becomes `{"v":2,...}`; `{"v":1,...}` still decodes.
- A pin is never chosen by timestamp: when merging a backup, the device's own contact record wins.
- Every task runs, before its commit: `pnpm -r typecheck` and the touched package's tests. Server and client-core tests need Postgres: `TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres` (start it with `pg_ctlcluster 16 main start` if `pg_lsclusters` shows it down).
- Commit trailers on every commit, exactly:
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01Sxts17RLQsaCkdGsXgRgVn`
- Never `git add .superpowers/`. Never run `playwright install`.

## Review Focus

1. **The user types the link code with lowercase letters, spaces, `O` for `0` or `I`/`L` for `1`** → it still matches (Task 1 normalisation test; Task 9 approver test with `" k7q2 m9xd-4trw "`-style input).
2. **The new browser is reloaded while it waits for the link** → it gets a new code and the old request is replaced on the server; the approver typing the old code gets `link_not_found`, never a bundle sent to a dead key (Task 3 replace test; Task 8 test).
3. **The recovery code belongs to another account, or is mistyped** → `invalid_recovery_code`, nothing stored, no server attempt burned for R1 (Task 10 tests).
4. **Two devices change contacts at the same time** → both uploads land (one retries after `version_conflict`), and neither device's pin is overwritten by the other's (Task 7 conflict test).
5. **Erase while offline** → the dialog warns and erasing still works; online erase shows no warning (Task 13 logout-report tests; Task 16 web tests).

---

### Task 1: Link crypto in `@orbit/crypto`

**Files:**
- Create: `packages/crypto/src/link.ts`
- Modify: `packages/crypto/src/index.ts` (export it), `packages/crypto/src/errors.ts` (add `'invalid_link_code'` to `CryptoErrorCode`)
- Test: `packages/crypto/test/link.test.ts`
- Docs: `docs/protocol.md` §2 (three labels), new §4.15 "Link (link.ts)"

**Interfaces:**
- Produces:
  - `LINK_CODE_LENGTH = 12`
  - `generateLinkCode(): string` — 12 normalised characters, each `RECOVERY_ALPHABET[randomByte & 31]`.
  - `formatLinkCode(code: string): string` — `XXXX-XXXX-XXXX`.
  - `normalizeLinkCode(input: string): string` — throws `CryptoError('invalid_link_code')` unless the result is 12 alphabet characters.
  - `linkRequestMac(code: string, username: string, deviceId: number, publicKey: Bytes): Bytes` (32 bytes)
  - `verifyLinkRequestMac(code: string, username: string, deviceId: number, publicKey: Bytes, mac: Bytes): boolean` (constant-time; `false`, never a throw, for a wrong-length mac)
  - `sealLinkBundle(recipientPublic: Bytes, code: string, plaintext: Bytes): Bytes`
  - `openLinkBundle(recipient: KeyPair, code: string, box: Bytes): Bytes`

Constructions (document verbatim in §4.15):

```
codeKey  = HKDF(ikm = utf8(normalised code), salt = empty, info = "Orbit_LinkCode_v1", L = 32)
mac      = HMAC-SHA-256(codeKey, utf8("Orbit_LinkRequest_v1") ‖ u8 L ‖ username (L) ‖ u32be deviceId ‖ publicKey (32))
bundle   = 0x01 ‖ E.pub (32) ‖ AEAD box(key, pt, AD = E.pub ‖ R)
  key    = HKDF(ikm = X25519(E, R) ‖ codeKey, salt = E.pub ‖ R, info = "Orbit_LinkBundle_v1", L = 32)
```

`openLinkBundle` checks in `openSeal`'s order (§4.8): key lengths → `bad_length`; input under 73 bytes → `decrypt_failed`; version byte → `bad_version`; weak `E.pub` → `decrypt_failed`; AEAD → `decrypt_failed`.

- [ ] **Step 1: Write the failing tests** in `packages/crypto/test/link.test.ts`:
  - `generateLinkCode` returns 12 characters from the alphabet; 200 calls give 200 distinct codes.
  - `normalizeLinkCode(' k7q2-m9xd 4trw ')` equals `'K7Q2M9XD4TRW'`; `'OIL'`-style mapping: `normalizeLinkCode('O1I2L3ABCDEF')` equals `'011213ABCDEF'`; 11 or 13 characters, or `'U'`, throw `invalid_link_code`.
  - `formatLinkCode('K7Q2M9XD4TRW')` equals `'K7Q2-M9XD-4TRW'`.
  - MAC: verifies for the same inputs; `false` for a different code, username, device id, public key, or a 31-byte mac.
  - Bundle round-trip with the right code; `decrypt_failed` with another code; `decrypt_failed` when opened with another key pair; `bad_version` when byte 0 is `0x02`; `decrypt_failed` for 72 bytes.
  - A fixed-vector test: with a seeded code `'0123456789AB'`, username `alice`, device id 7 and public key `32 × 0x09`, the MAC hex is pinned (compute once, paste the value into the test, and paste the same vector into §4.15).
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test -- link` — expect FAIL (module missing).
- [ ] **Step 3: Implement `packages/crypto/src/link.ts`** with the signatures above, reusing `hkdf`, `hmacSha256`, `x25519`, `x25519KeyPair`, `aeadEncrypt/aeadDecrypt` and the recovery normalisation rules (factor the shared normaliser out of `secrets.ts` rather than copying it). Constant-time compare via `sodium().memcmp`.
- [ ] **Step 4: Run** `pnpm --filter @orbit/crypto test` — expect PASS (all, including the existing 180).
- [ ] **Step 5: Update `docs/protocol.md`** §2 and §4.15; commit `feat(crypto): link code, request MAC and code-bound bundle seal`.

### Task 2: Protocol wire types and schemas

**Files:**
- Modify: `packages/protocol/src/types.ts`, `packages/protocol/src/schemas.ts`, `packages/protocol/src/constants.ts`, `packages/protocol/src/errors.ts`, `packages/protocol/src/content.ts`
- Test: `packages/protocol/test/schemas.test.ts`, `packages/protocol/test/content.test.ts`

**Interfaces:**
- Produces:
  - `LIMITS.maxLinkBundleBytes = 1_048_576`, `LIMITS.linkTtlMs = 600_000`, `LIMITS.maxOpenLinkRequests = 5`
  - `ErrorCode` gains `'forbidden'` with `ERROR_STATUS.forbidden = 403`
  - `interface LinkRequestWire { publicKey: string; mac: string }` (both 32 bytes base64url)
  - `interface LinkRequestsResponse { requests: { deviceId: number; publicKey: string; mac: string; createdAt: number }[] }`
  - `interface PutLinkBundleRequest { bundle: string }` (≤ `maxLinkBundleBytes`)
  - `interface LinkBundleResponse { bundle: string }`
  - `RecoveryStartResponse` gains `nextDeviceId: number`
  - `schemas.postLinkRequest`, `schemas.putLinkBundle`
  - Content: `MessageContent` becomes a union: the existing text content, or `{ id: string; t: number; kind: 'backup_key'; key: string }` (`key` is 32 bytes base64url; no `body`, no `syncTo`). `encodeContent`/`decodeContent` handle both; everything else about padding and ids is unchanged.

- [ ] **Step 1: Write failing tests**: schema accept/reject for both new bodies (a 31-byte key, an extra property and a bundle over the limit are rejected); `decodeContent(encodeContent({id, t, kind:'backup_key', key}))` round-trips; a `backup_key` content with a `body` or `syncTo`, or a 31-byte key, decodes to `null`; `ERROR_STATUS.forbidden === 403`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/protocol test` — expect FAIL.
- [ ] **Step 3: Implement** the additions above.
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test && pnpm -r typecheck` — expect PASS. Fix any exhaustive `switch` on `kind` the union breaks in client-core by narrowing to `'text'` where only text is meant (receive handles `backup_key` in Task 12; until then it is dropped as `unsupported`).
- [ ] **Step 5: Commit** `feat(protocol): link routes, forbidden code, backup_key content, next device id`.

### Task 3: Server link mailbox

**Files:**
- Create: `apps/server/migrations/0003_link.sql`, `apps/server/src/routes/link.ts`
- Modify: `apps/server/src/app.ts` (register), `apps/server/src/config.ts` + `context.ts` (limiter), `apps/server/src/routes/recovery.ts` (`nextDeviceId`), `apps/server/src/accounts.ts` (sweep helper for expired link rows)
- Test: `apps/server/test/link.test.ts`, extend `apps/server/test/recovery.test.ts`, `apps/server/test/config.test.ts`

**Interfaces:**
- Consumes: Task 2 types and schemas.
- Produces (all Bearer):

| Route | Caller | Answer | Errors |
|---|---|---|---|
| `POST /v1/link/requests` body `LinkRequestWire` | a device **not** in the account's list | `204`; replaces this device's open request (and drops any bundle for it) | `forbidden` (listed caller), `rate_limited` (5 open per account, or `linkPerAccountPerHour`) |
| `GET /v1/link/requests` | a listed device | `200 LinkRequestsResponse` (unexpired only, oldest first) | `forbidden` |
| `PUT /v1/link/requests/:deviceId/bundle` body `PutLinkBundleRequest` | a listed device | `204` | `forbidden`, `not_found` (no unexpired request for that device), `too_large` |
| `GET /v1/link/bundle` | the requesting device | `200 LinkBundleResponse` | `not_found` (no request or no bundle yet) |

Table `link_requests (account_id uuid, device_id int, public_key bytea, mac bytea, bundle bytea NULL, created_at bigint, expires_at bigint, PRIMARY KEY (account_id, device_id), FOREIGN KEY (account_id, device_id) REFERENCES devices (account_id, id) ON DELETE CASCADE)`. "Listed" means `device_id = ANY(accounts.device_list_ids)`. Writes lock the caller as the other write routes do (`lockCaller`). Config: `limits.linkPerAccountPerHour` from `ORBIT_LIMIT_LINK_PER_ACCOUNT_PER_HOUR`, default 30. Expired rows are deleted by the existing sweep interval. `recovery/start` adds `nextDeviceId` (the account's `next_device_id`).

- [ ] **Step 1: Write failing tests** in `apps/server/test/link.test.ts` (use the existing helpers that sign up and log in devices):
  - an unlisted device posts a request → `204`; the listed device's `GET /v1/link/requests` shows it with the same `publicKey` and `mac`.
  - a listed device posting a request → `403 forbidden`; an unlisted device listing → `403`; an unlisted device posting a bundle → `403`.
  - posting a second request from the same device replaces the first (one entry, new key) and clears an earlier bundle.
  - bundle to a device with no request → `404 not_found`; bundle over 1 MiB → `413 too_large`.
  - after the bundle is posted, the new device's `GET /v1/link/bundle` returns it, and a second GET returns it again.
  - with the clock moved 600 001 ms ahead, the request is gone from the list and the bundle GET is `404`.
  - a sixth open request in one account → `429 rate_limited`.
  - deleting the device removes its request (cascade).
  - another account's listed device never sees this account's requests.
  - `recovery/start` answers `nextDeviceId` equal to the id that `recovery/finish` then accepts.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- link recovery` — expect FAIL.
- [ ] **Step 3: Implement** the migration, routes, limiter and recovery field.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` — expect PASS (all).
- [ ] **Step 5: Document** the four routes in `docs/protocol.md` §8.2 (route table and notes) and the limit in §8.7; commit `feat(server): link mailbox and next device id at recovery start`.

### Task 4: Server sweep of unlisted devices

**Files:**
- Modify: `apps/server/src/accounts.ts` (add `sweepUnlistedDevices`), `apps/server/src/app.ts` (run it on the sweep interval), `apps/server/src/config.ts` (`unlistedDeviceTtlMs` from `ORBIT_UNLISTED_DEVICE_TTL_MS`, default 3 600 000)
- Test: `apps/server/test/sweep-unlisted.test.ts`, `apps/server/test/config.test.ts`

**Interfaces:**
- Produces: `sweepUnlistedDevices(pool: Pool, nowMs: number, ttlMs: number): Promise<{ accountId: string; deviceId: number }[]>` — deletes every device created at or before `nowMs - ttlMs` that is not in its account's current `device_list_ids`, returning what it deleted; `app.ts` calls `ctx.notifier.close(accountId, deviceId, 'revoked')` for each.

- [ ] **Step 1: Write failing tests**: a device logged in but never listed is deleted after 3 600 000 ms and kept at 3 599 999 ms; a listed device of the same age is kept; a device dropped from the list (still a row) older than the TTL is deleted; its open WebSocket is closed with the revocation code; its token then gets `401`; its link request is gone.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- sweep-unlisted` — expect FAIL.
- [ ] **Step 3: Implement** the sweep and config.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` — expect PASS.
- [ ] **Step 5: Document** in `docs/protocol.md` §8.8 (device list semantics: unlisted devices expire) and §8.9; commit `feat(server): sweep devices that never joined the signed list`.

### Task 5: client-core state, high-water marks and the awaiting-identity record

**Files:**
- Modify: `packages/client-core/src/state.ts`, `src/account.ts` (`verifiedList`, `accountStatus`), `src/client.ts` (`AccountStatus`, token getter), `src/errors.ts`, `src/api.ts`
- Test: `packages/client-core/test/state.test.ts`, `test/account.test.ts`, `test/api.test.ts`, `test/hostile-server.test.ts`

**Interfaces:**
- Produces:
  - `AccountRecord` (still `v: 1`) gains optional `backupKey?: string` (32 bytes base64url), `ownListVersion?: number` (own-list high-water; absent = none seen yet), `backupDirty?: boolean`. The existing `backupVersion` becomes the backup high-water mark (the highest version read or written).
  - `ContactRecord` gains optional `updatedAt?: number` (absent reads as 0); every write that changes `identityKey` or `state` sets it to `clock.now()`.
  - `keys.awaitingIdentity = 'awaiting-identity'`; `interface AwaitingIdentityRecord { v: 1; username: string; deviceId: number; token: string }`.
  - `AccountStatus.state` gains `'awaiting_identity'` (with `username`, `deviceId`).
  - `OrbitErrorCode` gains `'link_not_found' | 'invalid_recovery_code' | 'backup_off'`.
  - `verifiedList(username, identity, res, minVersion?: number)`: `bad_response` when the list's version is below `minVersion`, or the list is absent while `minVersion > 0`. Every own-list read passes the stored `ownListVersion` and, after a successful read or publish, stores the higher version (one batch with whatever else the call writes).
  - The `Api` token getter reads the account token, else the awaiting record's token.
  - `Api` gains: `getBackup(): Promise<{ backup: Bytes; version: number }>`, `putBackup(box: Bytes, baseVersion: number): Promise<number>`, `putRecovery(req: PutRecoveryRequest): Promise<number>`, `recoveryStart(req): Promise<RecoveryStartResponse>`, `recoveryFinish(req): Promise<SessionResponse>`, `postLinkRequest(req: LinkRequestWire): Promise<void>`, `linkRequests(): Promise<LinkRequestsResponse>`, `putLinkBundle(deviceId: number, bundle: Bytes): Promise<void>`, `linkBundle(): Promise<Bytes | null>` (`null` on `404`). Each validates its reply as the existing calls do.

- [ ] **Step 1: Write failing tests**:
  - state: a stored contact without `updatedAt` parses; `AwaitingIdentityRecord` round-trips.
  - high-water: with `ownListVersion: 5` stored, a `GET /v1/devices` answering a valid list at version 4 makes `devices.list()` reject `bad_response`; a `null` list rejects too; a valid list at 6 passes and stores `ownListVersion: 6`; with no mark stored, version 1 is accepted and stored (trust once).
  - hostile server: each new `Api` call rejects `bad_response` for a malformed reply (wrong field type, wrong length, extra garbage status).
  - status: a store with only an awaiting record reports `{ state: 'awaiting_identity', username, deviceId }`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- state account api hostile` — expect FAIL.
- [ ] **Step 3: Implement** the records, the `verifiedList` mark, the token getter and the `Api` calls.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS (all 365+).
- [ ] **Step 5: Commit** `feat(client-core): awaiting-identity record, own-list high-water mark, backup and link api calls`.

### Task 6: client-core login without identity, and logout from it

**Files:**
- Modify: `packages/client-core/src/account.ts` (`login`, `logout`, `localSignOut`), `src/client.ts` (`start` refuses `awaiting_identity` with `invalid_state`)
- Test: `packages/client-core/test/account.test.ts`

**Interfaces:**
- Consumes: Task 5 records.
- Produces: `login` on a store with no account, no pending sign-up and no awaiting record signs in to the server and stores an `AwaitingIdentityRecord` (nothing else); it resolves normally. A store holding another account still rejects `identity_required`; a store already awaiting rejects `invalid_state`. `logout()` in the awaiting state `DELETE`s its own device (no list publish) and removes the awaiting record; `wipe` also empties the store. A `401` on any call while awaiting removes the awaiting record and emits `signedOut` (the existing unauthorized path).

- [ ] **Step 1: Write failing tests** (against the real test server world): login on an empty store → status `awaiting_identity`, the server shows one more device, not in the list; `start()` rejects `invalid_state`; `logout()` → status `signed_out`, the device is gone on the server; login with another account's identity in the store → `identity_required`; the awaiting device's token, once the server sweeps it (move the server clock 3 600 001 ms and run the sweep), makes `account.status()` stay awaiting until the next request, whose `401` turns it `signed_out` with a `signedOut` event.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- account` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): sign in on a browser without the identity`.

### Task 7: client-core backup v2: codec, merge and upload

**Files:**
- Create: `packages/client-core/src/backup.ts`
- Modify: `src/account.ts` (sign-up stores `backupKey` and writes a v2 backup), `src/identity.ts` and the receive path (mark the backup dirty when a pin is set or changed), `src/client.ts` (run pending upload at `start()`, debounce 2 000 ms after a change while running), `src/account.ts` (`completeSetup` and `republish` callers mark dirty after a publish)
- Test: `packages/client-core/test/backup.test.ts`

**Interfaces:**
- Produces:
  - `interface BackupContact { username: string; identityKey: string; updatedAt: number }`
  - `interface BackupContent { v: 2; identityPrivateKey: string; contacts: BackupContact[]; ownListVersion: number }`
  - `encodeBackup(c: BackupContent): Bytes` (UTF-8 JSON) and `decodeBackup(plain: Bytes): BackupContent` — a `{v:1, identityPrivateKey}` decodes to `{ v: 2, identityPrivateKey, contacts: [], ownListVersion: 0 }`; anything else malformed throws `bad_response`.
  - `mergeBackup(local: { contacts: ContactRecord[]; ownListVersion: number }, remote: BackupContent): { contactsToAdd: BackupContact[]; content: BackupContent }` — the merge rule of spec §5.4 (only-remote contacts added; local contacts keep their pin and state and are written into `content`; contacts without a pinned key left out; `ownListVersion` the maximum).
  - `uploadBackup(core: Core): Promise<'uploaded' | 'off' | 'key_outdated'>` — read `GET /v1/backup` (version below `account.backupVersion` → `bad_response`), decrypt with `account.backupKey` (failure → `'key_outdated'`, upload nothing, keep dirty), merge, apply `contactsToAdd` as `trusted` contacts, encrypt, `PUT` with the read version as base; `version_conflict` re-reads and retries up to 3 times; on success store `backupVersion` and clear `backupDirty` in one batch. No `backupKey` → `'off'`.
  - `restoredContacts(content: BackupContent, now: number): ContactRecord[]` — `trusted` records under the pinned keys (used by Tasks 8, 10, 11).

- [ ] **Step 1: Write failing tests**:
  - codec round-trip; v1 decodes with empty contacts; garbage → `bad_response`.
  - merge: remote-only contact added; a local contact with a different pin keeps the local pin and writes it into `content`; `ownListVersion` is the max; a local contact with `identityKey: null` is left out.
  - upload against the server world: after sign-up, `uploadBackup` stores contacts; a second device from `world.addDevice(base)` (`test/helpers/world.ts`; copy `backupKey` with the identity) and the first each pin a different contact, then upload concurrently → both succeed, the final backup holds both contacts, neither device's pins changed (Review Focus 4).
  - a backup encrypted under another key → `'key_outdated'`, server backup unchanged.
  - a server answering `GET /v1/backup` at a version below the stored high-water → `bad_response`, nothing uploaded.
  - sign-up now stores `backupKey` and the server backup decodes as v2.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- backup` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): contact backup v2, merged and kept current`.

### Task 8: client-core link, new-device side

**Files:**
- Create: `packages/client-core/src/link.ts`
- Modify: `src/client.ts` (facade `link`)
- Test: `packages/client-core/test/link.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 5, 6, 7.
- Produces on `OrbitClient`:
  - `link.request(): Promise<{ code: string }>` — awaiting state only (`invalid_state` otherwise). Generates the X25519 pair and code in memory, posts the request with `linkRequestMac(code, username, deviceId, publicKey)`, returns `formatLinkCode(code)`. A second call replaces the first (old key and code forgotten).
  - `link.poll(): Promise<'waiting' | 'linked'>` — `GET /v1/link/bundle`; `null` → `'waiting'`; otherwise opens it with the in-memory key and code, decodes the link payload, checks it (below), then in one batch writes the `AccountRecord` (`setup: 'keys'`, the awaiting device id and token, fresh signed prekey and 100 one-time prekeys as `login` makes them, `backupKey` if present, `ownListVersion`), the restored contacts, and deletes the awaiting record; then runs `completeSetup` (which publishes the list adding this device) and returns `'linked'`. A payload that fails any check is `bad_response` and nothing is stored.
  - `link.cancel(): void` — forgets the in-memory key and code.
  - Link payload (JSON inside the bundle): `{ v: 1, username: string, identityPrivateKey: string, backupKey: string | null, ownListVersion: number, contacts: BackupContact[] }`.
  - Checks on receipt: `username` equals the awaiting username; `GET /v1/devices` returns a list that verifies under the payload's identity at a version ≥ `ownListVersion` (`verifiedList` with that minimum).

- [ ] **Step 1: Write failing tests** (with Task 9's approver stubbed by building and posting the bundle directly through `@orbit/crypto` and the `Api`):
  - happy path: after `poll()` → `'linked'`, status `signed_in`, the server list names the new device, contacts are present and `trusted`, the store holds no link code or link key (scan every stored value for the code and the private key's base64url).
  - before the bundle: `poll()` → `'waiting'`.
  - a bundle sealed under another code → `bad_response`, still awaiting.
  - a payload whose identity does not sign the account's list → `bad_response`, nothing stored.
  - a payload for another username → `bad_response`.
  - `request()` twice → the first request's key can no longer open a bundle posted for it (Review Focus 2).
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- link` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): a new browser receives the identity through a link`.

### Task 9: client-core link, approver side

**Files:**
- Modify: `packages/client-core/src/link.ts`, `src/devices.ts`, `src/client.ts`
- Test: `packages/client-core/test/link.test.ts`, `test/hostile-server.test.ts`, `test/scenario.test.ts`

**Interfaces:**
- Produces: `devices.approveLink(code: string): Promise<{ deviceId: number }>` — signed-in and set-up only (`not_signed_in` / `invalid_state`). Normalises the code (`invalid_link_code` from crypto maps to `link_not_found`), reads `GET /v1/link/requests`, keeps the requests whose MAC verifies under (code, own username, request device id, public key); none → `link_not_found`; more than one → `link_not_found` as well (refuse, never guess). Builds the link payload (Task 8 shape) from the stored identity, `backupKey ?? null`, `ownListVersion ?? 0` and the trusted contacts with keys, seals it with `sealLinkBundle`, posts it. Does not publish a list. Returns the device id.

- [ ] **Step 1: Write failing tests**:
  - two clients A (signed in) and B (awaiting): `B.link.request()` → code; `A.devices.approveLink(code with lowercase and spaces)` → `{ deviceId: B's id }`; `B.link.poll()` → `'linked'`; then a third account C sends one message to A's user and both A and B receive it (spec §7 two-device scenario, in `scenario.test.ts`).
  - a wrong code → `link_not_found`, no bundle posted.
  - hostile server: the server replaces the request's public key with its own (keeping the mac) → `link_not_found`; the server adds a request with a garbage mac → ignored; a malformed requests reply → `bad_response`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- link scenario hostile` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): approve a link with the code`.

### Task 10: client-core recovery R1 and turning the backup on

**Files:**
- Modify: `packages/client-core/src/account.ts` (or a new `src/recovery.ts`), `src/client.ts`
- Test: `packages/client-core/test/recovery.test.ts`

**Interfaces:**
- Produces on `account`:
  - `restore(a: { recoveryCode: string }): Promise<void>` — awaiting state only. Derives the keys from the code (a malformed code → `invalid_recovery_code`), `GET /v1/backup`, decrypts (failure → `invalid_recovery_code`), decodes, verifies the account's list under the identity at a version ≥ the backup's `ownListVersion` (`bad_response` otherwise, including a backup for another identity), then stores exactly as `link.poll()` does (with `backupKey` from the code and `backupVersion` from the reply) and runs `completeSetup`.
  - `enableBackup(a: { recoveryCode: string }): Promise<void>` — signed in only; derives the backup key, decrypts the current backup to check it (`invalid_recovery_code` otherwise), stores `backupKey`, marks dirty.
  - `backupState(): Promise<{ state: 'on' } | { state: 'off'; reason: 'no_key' | 'key_outdated' }>` — `key_outdated` when the last upload attempt reported it (store that fact as `backupKeyOutdated?: true` on the account record; cleared by `enableBackup` and by Task 12's key message).

- [ ] **Step 1: Write failing tests**: R1 on a fresh store after sign-in restores the identity, contacts come back `trusted`, the list names both the old and the new device, the old device is still signed in and both receive a message; a mistyped code → `invalid_recovery_code` and the server's failure counters are untouched (call `login` with the right password afterwards and it is not rate-limited); a valid code of another account → `invalid_recovery_code`; `enableBackup` on an account made before this plan (simulate by deleting `backupKey` from the stored account) turns `backupState()` to `on` and the next upload carries contacts.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- recovery` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): restore a new browser from the recovery code`.

### Task 11: client-core recovery R2 (password or authenticator lost)

**Files:**
- Modify: `packages/client-core/src/recovery.ts` (or `account.ts`), `src/client.ts`
- Test: `packages/client-core/test/recovery.test.ts`

**Interfaces:**
- Produces on `account`:
  - `recoverBegin(a: { username: string; recoveryCode: string }): Promise<{ totp: { secret: string; otpauthUri: string } }>` — allowed on an empty store, or on a signed-out account of the same username (otherwise `identity_required` for another account, `invalid_state` when signed in or awaiting). Calls `recovery/start`; decrypts and decodes the backup (`invalid_recovery_code`); with a stored identity, the backup's identity must equal it (`bad_response`). Keeps `{ username, recovery keys, decoded backup, backupVersion, deviceListVersion, nextDeviceId }` **in memory only**; a second call replaces it.
  - `recoverFinish(a: { password: string; code: string }): Promise<void>` — needs a begun recovery (`invalid_state`). Refuses `bad_response` when `deviceListVersion + 1 <= backup.ownListVersion` (spec §5.3 step 4). Generates a new salt and auth key, a signed prekey and 100 one-time prekeys, the list `[nextDeviceId]` at `deviceListVersion + 1`, the re-encrypted v2 backup with the merged contacts; posts `recovery/finish` with `backupBaseVersion = backupVersion`; stores the account (`setup: 'complete'`, `backupKey`, `ownListVersion`, `backupVersion + 1`), the keys and the restored contacts in one batch (existing local contacts win per the merge rule); clears the in-memory state.

- [ ] **Step 1: Write failing tests**: R2 on a fresh store: begin → TOTP; finish with a code from that secret → signed in, the old device's next request gets `401` and its client emits `signedOut`, contacts restored, the old password no longer signs in and the new one does; begin with a wrong code → `invalid_recovery_code`; finish without begin → `invalid_state`; a hostile `recovery/start` reporting `deviceListVersion` below the backup's mark → `bad_response` at finish, nothing posted; no recovery secret appears in the store after begin (scan for the code and the TOTP secret).
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- recovery` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): recover with the recovery code when the password or authenticator is lost`.

### Task 12: client-core new recovery code and backup-key propagation

**Files:**
- Modify: `packages/client-core/src/recovery.ts`, `src/outbox.ts` (a `backup_key` entry kind), `src/receive.ts` (accept `backup_key` from own devices), `src/state.ts` (`OutboxRecord.kind?: 'text' | 'backup_key'`), `src/client.ts`
- Test: `packages/client-core/test/recovery.test.ts`, `test/receive.test.ts`

**Interfaces:**
- Produces: `account.newRecoveryCode(a: { password: string }): Promise<{ recoveryCode: string }>` — signed in only. Generates the code, derives the new recovery auth key and backup key, builds the merged v2 backup (as `uploadBackup` does, decrypting the current backup with the old `backupKey` when it has one, else from local state alone), calls `PUT /v1/recovery` with the current auth key from `password` (salt from `POST /v1/auth/salt`), stores the new `backupKey`, `backupVersion` and clears `backupKeyOutdated` in one batch, then queues one outbox entry of kind `backup_key` addressed to the own username whose only legs are the own-device sync legs (the outbox already builds those for text). Returns the formatted code once; it is never stored.
- Receive: a `backup_key` content is accepted only when the sender username is the account's own username (the sealed sender is an own listed device, verified as today); it stores `backupKey`, clears `backupKeyOutdated` and marks the backup dirty. It creates no message and emits no event. From anyone else it is dropped as `unsupported`.

- [ ] **Step 1: Write failing tests**: two linked devices A and B; `A.account.newRecoveryCode({password})` returns a 24-character code; R1 with the old code now fails `invalid_recovery_code` and with the new one succeeds; B receives the key message, its `backupState()` is `on`, and a contact added on B appears in the backup decrypted with the new code; a wrong password → `invalid_credentials`; a `backup_key` content from another account is dropped (no store change); no message for the key ever appears in `messages()` or `conversations()`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- recovery receive` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): make a new recovery code and share its backup key with own devices`.

### Task 13: client-core logout report, documentation and hardening

**Files:**
- Modify: `packages/client-core/src/account.ts` (`logout` returns a report), `src/client.ts`, `packages/client-core/README.md`, `docs/protocol.md` §10.7, §10.8, §10.9
- Test: `packages/client-core/test/account.test.ts`, `test/hostile-server.test.ts`, `test/log-scan.test.ts`

**Interfaces:**
- Produces: `account.logout(o?: { wipe?: boolean }): Promise<{ server: boolean }>` — `server` is `true` when the device is gone on the server (the `DELETE` succeeded or met `401`) and, if a list publish was needed, it succeeded or met `401`; `false` otherwise. Behaviour is otherwise unchanged; callers that ignore the result still work.

- [ ] **Step 1: Write failing tests**: logout online → `{ server: true }`; logout with the transport failing every request → `{ server: false }` and the local sign-out still happened; the same with `wipe` → `{ server: false }` and the store is empty; hostile-server additions for every reply added in Tasks 5–12 that is not already covered; the log-scan test also scans for link codes and backup keys.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- account hostile log-scan` — expect FAIL.
- [ ] **Step 3: Implement**, then update `docs/protocol.md`: §10.7 (login without identity, link, R1, R2, backup upkeep, new recovery code), §10.8 (new keys and fields), §10.9 (items 3, 13, 14, 15 rewritten as closed or narrowed; the trust-once rule for a missing high-water mark as a new limitation), and the README's API list.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): report whether logout reached the server; document linking and recovery`.

### Task 14: Web: session state, FakeClient and "Link this browser"

**Files:**
- Modify: `apps/web/src/app/session.ts` (`Phase` gains `'awaiting_identity'`; `boot()` enters it from the status), `apps/web/src/app/routes.tsx` (every route shows `LinkThisBrowser` in that phase), `apps/web/src/test-support/fake-client.ts` (all new client calls, with scripted outcomes), `apps/web/src/app/errors.ts` (copy for `link_not_found`, `invalid_recovery_code`, `backup_off`; `identity_required` copy unchanged)
- Create: `apps/web/src/screens/LinkThisBrowser.tsx`
- Test: `apps/web/test/link-this-browser.test.tsx`, `apps/web/test/session.test.ts`, `apps/web/test/fake-client.test.ts`

**Interfaces:**
- Consumes: Tasks 8, 10 client calls.
- Produces: `LinkThisBrowser` (no props): on mount calls `link.request()` and shows the code (large, spaced, `aria-label` reading it group by group), the line "On a device where you're signed in, open Devices → Link a device and type this code.", a waiting indicator, a "Use your recovery code instead" button that swaps to a recovery-code field (`TextField`, uncontrolled, read at submit) calling `account.restore`, and "Sign out" (`logout()` then `boot()`). It polls `link.poll()` every 2 500 ms while visible; on `'linked'` (or a successful restore) calls `session.boot()`. It shows: "Without another signed-in device or your recovery code, this account can't be opened here." Unmount calls `link.cancel()`. The code lives only in this component's state.

- [ ] **Step 1: Write failing tests**: in the `awaiting_identity` phase every URL shows the screen; the code shown equals the FakeClient's; a scripted `'linked'` on the third poll boots into the chat list; restore with a wrong code shows the `invalid_recovery_code` copy and keeps the field's focus; restore success boots in; Sign out returns to the sign-in screen; the code is not in `localStorage`, `sessionStorage` or the URL; the heading takes focus on mount; axe-clean.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- link-this-browser session fake-client` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test && pnpm --filter @orbit/web typecheck` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): link this browser`.

### Task 15: Web: recovery when the password or authenticator is lost

**Files:**
- Create: `apps/web/src/screens/Recover.tsx`, route `/recover` in `apps/web/src/app/routes.tsx`
- Modify: `apps/web/src/screens/SignInForm.tsx` (link "Forgot your password or lost your authenticator?"), reuse `apps/web/src/screens/create/StepAuthenticator.tsx` and the QR component for the new authenticator step
- Test: `apps/web/test/recover.test.tsx`

**Interfaces:**
- Consumes: Task 11 (`recoverBegin`, `recoverFinish`).
- Produces: `/recover`, three steps with the create-account step list style: (1) username and recovery code → `recoverBegin`; (2) the new authenticator (QR and key, as sign-up step 2) plus new password, repeat, and a six-digit code, with the warning "Every other device signed in to this account will be signed out." shown before the button "Reset and sign in"; (3) a notice "Your recovery code still works. Make a new one in Settings." with "Open Orbit". The leave guard of create-account applies while the TOTP secret is on screen. Errors use the copy table.

- [ ] **Step 1: Write failing tests**: the sign-in link opens `/recover`; begin with a scripted `invalid_recovery_code` shows the error and stays on step 1; the warning text is visible before finishing; finish success shows step 3 and then the chat list; the TOTP secret and the recovery code are in no storage or URL; Back on step 2 stays and explains (as create-account); axe-clean.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- recover` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): recover an account with the recovery code`.

### Task 16: Web: Devices, Settings, erase warning and copy

**Files:**
- Modify: `apps/web/src/screens/Devices.tsx` ("Link a device" form; rows not in the list read "Waiting to link"), `apps/web/src/screens/Settings.tsx` (contact backup state; "Enter your recovery code"; "Make a new recovery code" with password, then the code shown once with the "I've stored my recovery code somewhere safe" check, reusing `StepRecovery`'s code display), `apps/web/src/app/erase.ts` + `apps/web/src/ui/EraseDialog.tsx` (offline warning), `apps/web/src/screens/create/StepAccount.tsx` (beta note replaced by "If this browser's data is lost, your recovery code brings back your account and contacts."), `apps/web/src/screens/create/StepRecovery.tsx` (copy: the code restores the account and contacts)
- Test: `apps/web/test/devices.test.tsx`, `apps/web/test/settings.test.tsx`, `apps/web/test/erase.test.tsx`, `apps/web/test/create-account.test.tsx`

**Interfaces:**
- Consumes: Tasks 9, 10, 12, 13.
- Produces:
  - Devices "Link a device": a code `TextField` (autocomplete off, `autocapitalize="characters"`), "Link" → `devices.approveLink`; success shows "Sent. The new browser finishes on its own." and re-reads `devices.list()` every 2 500 ms for up to 60 s, then shows "Linked" when the id is listed; `link_not_found` shows "No device is waiting with that code. Check it and try again."
  - Settings backup row: `backupState()` → "Contact backup: on" or "Contact backup: off" with the reason ("This browser doesn't have the backup key." / "The recovery code changed on another device.") and the two buttons.
  - Erase: `erase()` reads the logout report; with `server: false` the dialog shows "Orbit couldn't reach the server. This browser will stay in your device list until you remove it from another device." and the buttons "Erase anyway" and "Cancel"; with `server: true` it proceeds as today. (Because `logout` already ran locally when the report arrives, the warning is shown after the server attempt and before the store is wiped: split `erase` so it calls `logout()` without `wipe`, reads the report, then wipes on confirmation.)

- [ ] **Step 1: Write failing tests**: link success and failure copy; a device row not in the list reads "Waiting to link"; backup on/off states and both reasons; "Make a new recovery code" with a wrong password shows the credentials error, with the right one shows a 24-character grouped code once and leaving clears it from the DOM; erase with a scripted `server: false` shows the warning and "Erase anyway" erases; `server: true` erases without it (Review Focus 5); the create-account beta note is gone and the new line is present.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- devices settings erase create-account` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test` — expect PASS.
- [ ] **Step 5: Commit** `feat(web): link from Devices, backup and recovery code in Settings, offline erase warning`.

### Task 17: Web end-to-end, docs and roadmap

**Files:**
- Modify: `apps/web/e2e/app.spec.ts` (or a new `apps/web/e2e/link.spec.ts`), `apps/web/e2e/helpers.ts` (replace `addDeviceInBrowser` with `linkThroughUi(source, target, world, account)`; update its callers), `apps/web/e2e/a11y.spec.ts` (axe on the new screens), `apps/web/README.md`, `docs/superpowers/roadmap.md` (plan 06 implemented), root `README.md` if it lists features
- Test: Playwright, Chromium

**Interfaces:**
- Consumes: everything above.
- Produces: `linkThroughUi(source: Page, target: Page, world: World, account: Account): Promise<void>` — signs in on `target`, reads the code from the screen, types it on `source` under Devices, waits for `target` to reach the chat list.

- [ ] **Step 1: Write the e2e tests** (each in its own browser context):
  - link: A signs up; B signs in and links from A; C sends A's user a message; it appears in A and in B.
  - R1: A signs up, adds a contact by messaging C; a fresh context D signs in, chooses the recovery code, reaches the chat list, and C appears as a contact (open New chat → C's identity is `trusted`, no key-changed banner).
  - R2: a fresh context E recovers through `/recover` with a new password and authenticator; A's next action shows the signed-out screen.
  - new recovery code from Settings, then R1 in a fresh context with the new code succeeds.
  - offline erase: with `context.setOffline(true)`, Erase shows the warning; "Erase anyway" erases.
  - a11y: axe on Link this browser, Recover steps 1–2, Devices with the link form, Settings backup row.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web build && pnpm --filter @orbit/web e2e` — expect the new tests to pass and the existing 60 to stay green.
- [ ] **Step 3: Update docs**: `apps/web/README.md` (features, the new screens), `docs/superpowers/roadmap.md` (plan 06 implemented; plan 05 row and the PR column brought up to date).
- [ ] **Step 4: Run the full suite**: `pnpm -r typecheck && pnpm -r test && pnpm --filter @orbit/web e2e` — expect PASS.
- [ ] **Step 5: Commit** `test(web): linking and recovery end to end; docs`.
