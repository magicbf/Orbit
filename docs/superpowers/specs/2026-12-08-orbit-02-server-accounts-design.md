# Orbit plan 02: Server accounts and two-step login (design)

Date: 2026-12-08
Status: Approved by owner
Parent spec: `docs/superpowers/specs/2026-12-08-orbit-design.md` (§5.3, §5.4, §5.5, parts of §5.6 and §5.13)
Builds on: `@orbit/crypto` (plan 01), reference in `docs/protocol.md`

## 1. Intent

Plan 02 gives Orbit its first server: accounts that sign up with a username, a password and a mandatory
authenticator code, log in, manage their devices and keys, and recover from a lost password. It stops before any
message moves. Messaging (queues, WebSocket, sealed sender, prekey bundle fetch) is plan 03.

The reason to cut here: this slice holds the security-critical password and TOTP flow. It can be tested against a
real Postgres and reviewed on its own, before anything depends on it.

## 2. Goals, non-goals, anti-goals

### Goals

- Sign-up with proof-of-work, per-IP-prefix limits and TOTP enrollment (QR plus confirm).
- Login with password and TOTP in one request. Same answer for every kind of failure.
- Device sessions: random 256-bit token, stored only as a hash, listed and revoked by the user.
- Prekey upload, and a signed, versioned device list that the server stores but can never forge.
- Encrypted key backup (opaque blob) with optimistic concurrency.
- Recovery-code reset of password and TOTP. Recovery-code regeneration. Password change.
- Account deletion, with the username retired for good.
- `packages/protocol`: the shared HTTP types, limits and error codes that `client-core` will import in plan 03.

### Non-goals (later plans)

- WebSocket, delivery queues, sealed sender, delivery tokens, profile storage. Plan 03.
- Fetching or consuming another user's prekey bundle. Plan 03.
- The device-linking channel, identity-key rotation ("lost or stolen"), and the fresh-identity path. Plan 03/05.
- Re-enrolling TOTP while logged in (recovery covers a lost authenticator for now).
- Device labels. The list shows device id and creation time only.
- Attachments and the blob store, push, message requests.
- Docker image, compose file and hosting. Plan 04. This plan adds a Postgres service to CI and dev instructions.
- Master-key rotation.

### Anti-goals (failure even if it "works")

- Any response, status code, header or timing that tells a stranger whether a username has an account.
- The server holding anything that lets it log in as a user or read a backup: no plaintext password, authKey,
  recovery code, backup key or identity private key, ever, in the database or in logs.
- IP addresses, usernames or request bodies in logs.
- A TOTP code that works twice.
- A server that can add a device to a user's signed list.
- Blocking the event loop with password hashing.

## 3. Constraints

- Node 22, TypeScript strict, pnpm workspace, Vitest. Same tooling as plan 01.
- Fastify and plain `pg`. No ORM.
- Crypto comes from `@orbit/crypto` (libsodium). The server adds no other crypto library. TOTP's HMAC-SHA1 comes from
  `node:crypto`, because libsodium has no SHA-1.
- Tests run against a real Postgres 16, not an emulator.
- AGPL-3.0-only in every new `package.json`.

## 4. Approaches considered

The main choice was how login is shaped. The mockups show two screens (password, then code boxes), which fits both.

| Approach | Summary | Trade-off | Decision |
|---|---|---|---|
| **1. One request** | `POST /v1/login` takes username, `authKey` and TOTP code together. The client keeps `authKey` in memory between its two screens. | Every failure is the same 401. No half-logged-in state on the server. A user can't learn "password OK" before typing a code. | **Chosen by owner** |
| 2. Ticket | The password step returns a short-lived ticket; the code step redeems it. | Early "wrong password". Needs a ticket store, and a wrong password becomes distinguishable from a wrong code. | Rejected |

Other approaches considered and rejected: an ORM (more dependencies, hides the SQL that auditors need to read);
`pg-mem` or SQLite for tests (not the real engine, and the spec asks for real Postgres); a stored (not HMAC-signed)
sign-up challenge (needs a table for no gain).

## 5. Design

### 5.1 Layout

```
packages/protocol/            @orbit/protocol: request/response types, JSON Schemas, limits, error codes
apps/server/                  @orbit/server
  migrations/NNNN_*.sql       plain SQL, applied in order inside a transaction under an advisory lock
  src/app.ts                  buildApp(deps): Fastify instance; deps = db pool, clock, config, hasher
  src/config.ts               env parsing and validation
  src/db.ts, migrate.ts
  src/routes/*.ts             one file per area (signup, auth, devices, keys, backup, recovery, account)
  src/totp.ts                 RFC 6238 + base32 + otpauth URI
  src/secrets.ts              subkeys from the master key, TOTP-secret encryption, fake salts, retired-name HMAC
  src/pow.ts                  stateless signed challenges + spent-challenge memory
  src/ratelimit.ts            in-memory counters
  src/hasher.ts               PasswordHasher interface; inline and worker-pool implementations
  test/                       integration tests; a small "test client" built on @orbit/crypto
```

`@orbit/protocol` depends on nothing. `@orbit/server` depends on `@orbit/protocol`, `@orbit/crypto`, `fastify`
and `pg`.

### 5.2 Conventions

- JSON over HTTPS, all paths under `/v1`. Binary values are base64url without padding (`toBase64Url`).
- `Authorization: Bearer <token>` for authenticated routes. No cookies. CORS allows only origins listed in
  `ORBIT_CORS_ORIGINS` (default: none).
- Usernames: `^[A-Za-z0-9_]{3,32}$`, then ASCII-lowercased. The lowercase form is the only form stored, signed in
  device lists, and used in safety numbers. Anything else is `invalid_request`.
- Errors: `{ "error": "<code>" }` with a status from the table in §5.10. Messages never echo input.
- Body limits: 64 KiB by default, 6 MiB (6 291 456 bytes) for `PUT /v1/backup`, `PUT /v1/recovery` and
  `POST /v1/recovery/finish`. (Amended in Task 16: the last two also carry a backup of up to 4 MiB.)
- Time comes from an injected clock so tests can move it.

### 5.3 Server secrets

One 32-byte `ORBIT_MASTER_KEY` (base64url) in the environment. Subkeys are `HKDF(master, empty, info, 32)`:

| Subkey | Info label | Used for |
|---|---|---|
| fake-salt key | `Orbit_Server_FakeSalt_v1` | HMAC-SHA-256 of the username, first 16 bytes, for unknown accounts |
| PoW key | `Orbit_Server_PowChallenge_v1` | MAC on sign-up challenges |
| retired-name key | `Orbit_Server_RetiredName_v1` | HMAC of a retired username |
| TOTP key | `Orbit_Server_TotpKey_v1` | encrypts TOTP secrets at rest |

The server refuses to start without a valid master key. Rotating it is out of scope (it would change every fake
salt and break stored TOTP secrets); `docs/` notes this as a limitation.

### 5.4 Sign-up

1. `GET /v1/signup/challenge` returns `{ challenge, difficultyBits, expiresAt }`.
   `challenge = 0x01 ‖ u64be(expiresAtMs) ‖ random16 ‖ HMAC(powKey, 0x01 ‖ expiry ‖ random16)` (base64url).
   Default difficulty is 20 bits and the lifetime 5 minutes (both config). A solved challenge is single use: its
   `random16` goes into an in-memory spent set until it expires.
2. `POST /v1/accounts` with `{ username, salt, authKey, recoveryAuthKey, identityKey, pow: { challenge, nonce } }`.
   - Checks, in order: IP-prefix sign-up limit, body shape, challenge MAC and expiry, `verifyPow`, not spent,
     username free.
   - "Free" means no row (active, or pending and not expired) and no retired entry. Taken, pending and retired all
     give the same `409 username_unavailable`.
   - It creates a **pending** account (expires after 1 hour): `salt` (16 bytes the client chose),
     `Argon2id(authKey, serverSalt)` as the password verifier, `SHA-256("Orbit_Server_RecoveryVerifier_v1" ‖
     recoveryAuthKey)` as the recovery verifier, the identity key, and a fresh 20-byte TOTP secret encrypted under
     the TOTP key with AD `Orbit_Server_Totp_v1 ‖ accountId`.
   - It returns `{ totp: { secret (base32), otpauthUri } }`. The URI is
     `otpauth://totp/Orbit:<username>?secret=…&issuer=Orbit&algorithm=SHA1&digits=6&period=30`.
3. `POST /v1/accounts/confirm` with `{ username, authKey, code, signedPreKey, oneTimePreKeys, signedDeviceList, backup }`.
   - Verifies `authKey`, then the TOTP code (§5.6), then the signed prekey signature against the account's identity
     key, then the device list (`verifyDeviceList`, version exactly 1, ids exactly `[1]`, username matches).
   - `backup` is required: it is the first encrypted key backup, and recovery is impossible without the identity
     key inside it.
   - On success, in one transaction: account becomes `active`, device 1 is created, keys, list and backup are
     stored, and a session token is returned: `{ token, deviceId: 1 }`.

A background sweep (every minute) deletes expired pending accounts. A sign-up for a username held by an expired
pending account deletes that row first.

### 5.5 Login and sessions

- `POST /v1/auth/salt` with `{ username }` returns `{ salt }`: the stored salt for an active account, otherwise the
  fake salt. It is a POST so usernames don't end up in URL logs. Pending, deleted and unknown usernames all get the
  fake salt.
- `POST /v1/login` with `{ username, authKey, code }`.
  1. The per-username and per-IP failure limiters are checked first (§5.7). A limited request gets
     `429 rate_limited`, the same for known and unknown usernames.
  2. For an active account it verifies `authKey`; for an unknown, pending or deleted one it verifies against a
     fixed dummy verifier, so the work done is the same.
  3. It checks the TOTP code only after the password is right, but any failure (including an unknown account)
     returns `401 invalid_credentials`.
  4. Success creates a new device row (id from `next_device_id`, never reused), a random 32-byte token (stored as
     SHA-256), and returns `{ token, deviceId }`.
- The new device has **no prekeys and is not in the signed device list**. It can't sign a prekey, because it
  doesn't hold the identity key until it is linked (plan 03). An existing device publishes a new signed list that
  includes it (§5.8).
- Tokens have no expiry and carry no "last used" time (the spec keeps no last-seen data). They end only when the
  user removes the device, resets via recovery, or deletes the account.
- At most 64 device rows per account (the device-list limit). A 65th login gets `409 too_many_devices`.

### 5.6 TOTP

- RFC 6238: HMAC-SHA1, 6 digits, 30 s step, 20-byte secret. The server accepts steps `t-1`, `t`, `t+1`.
- **Each code works once, and codes can't go backwards:** the account stores `last_totp_step`. A code is accepted
  only if its matching step is greater than `last_totp_step`, and the row is updated in the same statement
  (`UPDATE … WHERE last_totp_step < $step`), so two parallel requests with the same code can't both win.
  Consequence: after a login with a code from step `t+1`, a code from step `t` is rejected. That is deliberate.
- Comparison of the code is constant time. The RFC 6238 test vectors are in the tests.
- The secret is decrypted only for the check and never logged or returned after sign-up (and recovery) responses.

### 5.7 Rate limits and hashing

All counters are in memory (spec §5.3). A restart resets them.

| Limiter | Default | Key |
|---|---|---|
| Sign-up attempts that reach the server | 5 per hour | IP prefix (/24 for IPv4, /48 for IPv6) |
| Failed login, confirm, recovery attempts | 10 per rolling hour | the username string, whether or not it exists |
| Same failures | 30 per rolling hour | IP prefix |
| Salt lookups | 60 per minute | IP prefix |

- The username limiter exists for unknown names too, with a bounded map, so lockout behaviour doesn't reveal
  which names exist. While limited, even correct credentials get `429`.
- **Known trade-off:** a per-account lockout lets anyone who knows a username lock that user out of *logging in*
  for up to an hour by failing on purpose. The spec asks for per-account limits, and the IP limiter and the
  hour-long window keep it bounded. Already-logged-in devices are unaffected. Recorded as a limitation.
- IP comes from the socket, or, when `ORBIT_TRUST_PROXY` is a proxy hop count N (1 to 8), from the `X-Forwarded-For`
  entry N hops from the right (never the client-chosen leftmost one).
- **Password hashing never runs on the event loop.** libsodium's Argon2id is synchronous, so a 64 MiB hash would
  stall every other request. Hashing sits behind a `PasswordHasher` interface. Production uses a pool of
  `worker_threads` (default: available parallelism capped at 4, at least 1), with a bounded queue of 64. A full queue returns `503 busy`. Tests use
  an inline hasher with small parameters, plus one test that exercises the real pool.
- Server-side verifier parameters are Argon2id with ops 2 and 19 MiB, stored per row (`kdf_ops`, `kdf_mem`) so they
  can be raised later. The `authKey` is already the output of the client's 64 MiB Argon2id, so the server hash only
  has to stop a database leak from being a login credential.

### 5.8 Devices, keys and the signed device list

All routes need a valid token. "Own" means the account the token belongs to.

- `GET /v1/devices` returns `{ devices: [{ id, createdAt }], deviceList: SignedDeviceList | null, deviceListVersion }`.
- `DELETE /v1/devices/:id` removes a device row, its token and its prekeys. It works for the caller's own device
  too (that is logout). It does not touch the signed list: the client publishes a new list.
- `PUT /v1/device-list` with a `SignedDeviceList`.
  - The server verifies the signature with the account's identity key (`verifyDeviceList`), the username, and that
    `version == stored version + 1` (first list is version 1). Otherwise `409 stale_device_list`.
  - Every listed id must be an existing device row of this account, else `422 unknown_device`.
  - The server only stores and serves lists. It has no key to sign one.
- `PUT /v1/keys` for the calling device: `{ signedPreKey?, oneTimePreKeys? }`.
  - A signed prekey is `{ id, publicKey, signature }`. The signature is checked against the identity key (§4.2 of
    `docs/protocol.md`). It replaces the device's current one.
  - One-time prekeys: at most 100 per request and 200 stored per device. Ids are `1 … 2^32−1` and unique per
    device. A duplicate id is `409 duplicate_prekey`. They are validated as 32-byte points.
- `GET /v1/keys/count` returns `{ oneTimePreKeys: n }` for the calling device.

### 5.9 Backup, password, recovery, deletion

- `PUT /v1/backup` with `{ backup, baseVersion }`. The blob must be a valid box shape (starts with `0x01`, at least
  41 bytes, at most 4 MiB). The server can't decrypt it. It succeeds only if `baseVersion` equals the stored version,
  then increments it and returns `{ version }`; otherwise `409 version_conflict`, which carries no version: the
  client re-reads it with `GET /v1/backup`.
  `GET /v1/backup` returns `{ backup, version }`.
- `PUT /v1/password` with `{ currentAuthKey, newSalt, newAuthKey }`. The current `authKey` is required, so a stolen
  token alone can't change the password. Other devices keep their tokens (their owner can remove them).
- `PUT /v1/recovery` (new recovery code) with `{ currentAuthKey, newRecoveryAuthKey, backup, baseVersion }`. It
  replaces the recovery verifier and the backup in one transaction.
- **Recovery reset**, for a user with the recovery code but not the password or authenticator:
  1. `POST /v1/recovery/start` with `{ username, recoveryAuthKey }`. If the verifier matches it creates a pending
     replacement TOTP secret (stored encrypted, overwriting any earlier one) and returns
     `{ totp: { secret, otpauthUri }, backup, backupVersion, deviceListVersion }`. The client decrypts the backup to
     get the identity key it needs to sign a new list. Failure is `401 invalid_credentials` and counts against the
     limiters.
  2. `POST /v1/recovery/finish` with `{ username, recoveryAuthKey, newSalt, newAuthKey, code, signedPreKey,
     oneTimePreKeys, signedDeviceList, backup, backupBaseVersion }`. It re-checks the recovery key, checks the
     TOTP code against the pending secret, then in one transaction: sets the new password verifier and salt,
     promotes the new TOTP secret, **deletes every existing device and token and prekey**, creates one new device,
     stores the new signed list (version must be stored version + 1, containing only that device) and the backup,
     and returns `{ token, deviceId }`.
  - The recovery code stays valid. The client should offer to generate a new one with `PUT /v1/recovery`.
- `DELETE /v1/account` with `{ authKey, code }` (password and a fresh TOTP code). One transaction deletes the
  account and everything that hangs off it, and inserts `HMAC(retiredNameKey, username)` into `retired_usernames`.
  The username is never issued again.

### 5.10 Error codes

| Code | Status | Meaning |
|---|---|---|
| `invalid_request` | 400 | Body fails schema, wrong lengths, bad encodings |
| `invalid_credentials` | 401 | Any wrong or unknown username, password, code or recovery key; also a missing or unknown token |
| `invalid_pow` | 400 | Bad, expired or spent challenge, or a wrong nonce |
| `username_unavailable` | 409 | Taken, pending, or retired |
| `version_conflict` | 409 | Backup `baseVersion` differs |
| `stale_device_list` | 409 | List version isn't stored + 1 |
| `duplicate_prekey` | 409 | One-time prekey id already stored |
| `too_many_devices` | 409 | 64 devices |
| `unknown_device` | 422 | Listed device id isn't a row of this account |
| `bad_signature` | 422 | A prekey or device-list signature fails |
| `too_large` | 413 | Body over the limit |
| `rate_limited` | 429 | A limiter tripped; `Retry-After` is set |
| `busy` | 503 | Hashing queue full |

### 5.11 Data model

Plain SQL migration `0001_init.sql`:

- `accounts`: `id uuid pk`, `username text unique`, `state` (`pending` | `active`), `pending_expires_at`, `salt bytea`,
  `password_verifier bytea`, `kdf_salt bytea`, `kdf_ops`, `kdf_mem`, `recovery_verifier bytea`, `identity_key bytea`,
  `totp_secret_enc bytea`, `pending_totp_secret_enc bytea null`, `last_totp_step bigint`, `backup bytea null`,
  `backup_version bigint`, `device_list_version bigint`, `device_list_ids integer[]`, `device_list_signature bytea`,
  `next_device_id integer`, `created_at`.
- `devices`: `(account_id, id)` pk, `token_hash bytea unique`, `signed_prekey_id`, `signed_prekey bytea`,
  `signed_prekey_signature bytea`, `created_at`. FK to accounts, `ON DELETE CASCADE`.
- `one_time_prekeys`: `(account_id, device_id, id)` pk, `public_key bytea`. Cascades.
- `retired_usernames`: `name_hmac bytea pk`, `retired_at`.
- `schema_migrations`: `name pk`, `applied_at`.

No IP address, no last-seen, and no message data column exists. `created_at` is the only timestamp users can see.

### 5.12 Logging

Fastify logs `{ requestId, method, route template, status, latency }`. No IP, no headers, no body, no query, no
username. Errors log the code and a stack, never the request. A test asserts the log output of a full sign-up and
login contains none of the username, the IP or the token.

### 5.13 Configuration

`DATABASE_URL`, `ORBIT_MASTER_KEY`, `PORT`, `ORBIT_CORS_ORIGINS`, `ORBIT_TRUST_PROXY`, `ORBIT_POW_DIFFICULTY_BITS`,
and the limiter numbers above. Parsed once, validated, with no defaults for secrets.

## 6. Testing

- **Unit:** TOTP against the RFC 6238 vectors, base32, otpauth URI, PoW challenge MAC and expiry, limiter windows,
  subkey derivation.
- **Integration (real Postgres):** each test file gets its own database, created from `TEST_DATABASE_URL` and
  dropped afterwards. Tests drive `app.inject` through a small test client that uses `@orbit/crypto` exactly as a
  real client would (Argon2id `authKey`, recovery keys, signed prekeys, signed lists, encrypted backup).
- **Review focus (what a reviewer should attack):**
  1. Enumeration: `/auth/salt`, `/login`, `/recovery/start` and sign-up give identical bodies and statuses for
     unknown, pending, deleted and wrong-credential cases. Work done is the same (dummy verify).
  2. TOTP: replay, backwards step, the ±1 boundary, parallel use of one code.
  3. Races: concurrent confirm, concurrent `PUT /v1/device-list` with the same version, concurrent backup writes.
  4. Device list: server can't add a device; version must be stored + 1; ids must be real rows; bad signatures.
  5. Recovery: old tokens die, old password dies, old TOTP dies, new list version continues.
  6. Deletion: nothing left behind, the username can't be re-registered, and the retired table holds no plaintext.
  7. Logs: no username, IP or token.
  8. Event loop: a burst of logins doesn't delay a health check; a full queue returns `503`.
- **CI:** a Postgres 16 service container in `.github/workflows`, `TEST_DATABASE_URL` set. `pnpm test` still runs
  every package.

## 7. Builder's calls (owner may override)

- Fastify, `pg`, plain SQL migrations, no ORM.
- TOTP implemented on `node:crypto`.
- Pending accounts expire after 1 hour. Sign-up challenge lifetime 5 minutes, difficulty 20 bits.
- Recovery verifier is a labelled SHA-256 of `recoveryAuthKey`, not Argon2id (its input already carries 120 bits).
- Server-side password hash parameters ops 2 and 19 MiB, in a worker pool.
- TOTP codes are accepted only at steps above `last_totp_step`.
- Username lookups for the salt use POST.
- Recovery reset deletes every existing device and session. A leaked recovery code gives an attacker the account
  anyway, and logging out the real devices is what would tell the owner something is wrong.
- Password change needs the current `authKey` and does not sign out other devices.
- Retired usernames are stored as HMACs.
- Tokens never expire on their own, because the spec keeps no last-seen data.
- Device row ids are never reused.
- Rate-limit numbers are defaults in config, not constants.

## 8. Left to the builder

- Exact JSON field names and JSON Schemas, consistent with the above.
- Column types, indexes, and the SQL for each route.
- How the server runs in production (a `tsc` build or `tsx`) and how the worker-pool entry is loaded in both
  production and Vitest. Packaging is plan 04.
- Whether the sweep timer and limiter cleanup use one scheduler.
- The `docs/protocol.md` additions for the HTTP layer.
