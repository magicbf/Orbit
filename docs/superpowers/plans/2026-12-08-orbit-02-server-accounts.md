# Orbit Server Accounts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@orbit/protocol` and `@orbit/server`: sign-up with proof-of-work and mandatory TOTP, one-request login, device sessions, prekeys, signed device lists, encrypted key backup, recovery reset, password change and account deletion.

**Architecture:**
- `apps/server` is a Fastify app built by `buildApp(deps)`. Every dependency (Postgres pool, clock, config, password hasher) is injected, so tests control time and hashing.
- State lives in Postgres through plain SQL. Rate-limit counters and spent proof-of-work ids live in memory only.
- Argon2id never runs on the event loop: a `worker_threads` pool does the hashing in production, an inline hasher does it in tests.
- Login is one request. Every failure is the same `401 invalid_credentials`, and unknown accounts cost the same work as known ones.

**Tech Stack:** Node 22, pnpm 10.28.0, TypeScript 5.9.3 (strict), Vitest 5.1.2, Fastify 5.12.8, `@fastify/cors` 11.4.3, `pg` 8.23.1, `@types/pg` 8.23.1, `libsodium-wrappers-sumo` 0.8.4 (worker only), `tsx` 4.23.15 (run the server), `ajv` 8.20.0 (protocol schema tests only), PostgreSQL 16.

**Spec:** `docs/superpowers/specs/2026-12-08-orbit-02-server-accounts-design.md` (approved). Parent spec: `docs/superpowers/specs/2026-12-08-orbit-design.md`. Crypto reference: `docs/protocol.md`.

## Global Constraints

- License: AGPL-3.0-only in every new `package.json`.
- Crypto comes from `@orbit/crypto`. The only other crypto the server uses is `libsodium-wrappers-sumo@0.8.4` inside the hashing worker, and `node:crypto` HMAC-SHA1 for TOTP. No other crypto library, no hand-written primitives.
- No ORM. Plain `pg` and plain `.sql` migrations.
- Wire encoding: JSON, base64url without padding for every binary value, paths under `/v1`. Non-canonical base64url (trailing bits set) is rejected.
- Usernames: `^[A-Za-z0-9_]{3,32}$`, then ASCII-lowercased. Only the lowercase form is stored, signed and compared.
- Fixed values:

  | Item | Value |
  |---|---|
  | TOTP | HMAC-SHA1, 6 digits, 30 s step, 20-byte secret, accept steps t-1, t, t+1 |
  | Server password hash | Argon2id, ops 2, 19 MiB (`19922944` bytes), stored per row |
  | Pending account lifetime | 3 600 000 ms |
  | Sign-up challenge | lifetime 300 000 ms, difficulty 20 bits |
  | Salt, and fake salt for unknown accounts | 16 bytes, `HMAC-SHA-256(fakeSaltKey, utf8(username))[0..16]` |
  | Session token | 32 random bytes, stored as SHA-256 |
  | Devices per account | 64 |
  | One-time prekeys | ≤ 100 per request, ≤ 200 stored per device, ids `1 … 2^32−1` |
  | Backup | box starts `0x01`, 41 bytes to 4 MiB (`4194304`) |
  | Body limits | 64 KiB, 6 MiB for `PUT /v1/backup` |

- Server subkey info labels (exact): `Orbit_Server_FakeSalt_v1`, `Orbit_Server_PowChallenge_v1`, `Orbit_Server_RetiredName_v1`, `Orbit_Server_TotpKey_v1`. TOTP-secret AEAD associated data: `Orbit_Server_Totp_v1` ‖ utf8(accountId). Recovery verifier: `SHA-256(utf8("Orbit_Server_RecoveryVerifier_v1") ‖ recoveryAuthKey)`.
- Rate-limit defaults: sign-up 5 per hour per IP prefix; failures 10 per rolling hour per username and 30 per rolling hour per IP prefix; salt lookups 60 per minute per IP prefix.
- Logs never contain IP addresses, usernames, tokens, headers, query strings or bodies.
- All timestamps are `bigint` milliseconds from the injected clock, never `now()` in SQL.
- Success with no data returns `204`. Every other success returns `200` with JSON.

## Review Focus

1. **Username spelling.** `Alice`, `alice` and ` alice` must not become three accounts or one 500: case-insensitive uniqueness, and anything outside `[A-Za-z0-9_]` (spaces, fullwidth letters, `é`, 2 or 33 characters) is `400 invalid_request`. Tested in Tasks 1 and 9.
2. **Authenticator code formats.** `"007890"` (leading zeros) works; `" 123456"`, `"12345"`, `"1234567"`, Arabic-Indic digits and a JSON number are `400`/`401`, never accepted and never a crash. Tested in Tasks 1 and 3.
3. **Two people claiming the same username at once.** Five parallel sign-ups for one name give exactly one `200` and four `409`, not a `500` from a unique-constraint error. Tested in Task 9.
4. **Garbage input never gives a 500.** Wrong lengths, padded or non-url-safe base64, huge arrays, wrong content type and invalid JSON on every route return `400`, `401` or `413`. Tested in Task 16.
5. **Device ids repeat across accounts.** Both Alice and Bob have a device `1`. Alice's token deleting `/v1/devices/1`, or listing a device in a signed list, must only ever touch Alice's rows. Tested in Task 12.

---

## File Structure

```
package.json, pnpm-workspace.yaml     (modify) workspace already lists packages/* and apps/*
.github/workflows/ci.yml              (modify) add a Postgres 16 service
README.md                             (modify) layout and dev database setup
docs/protocol.md                      (modify) add the HTTP layer section

packages/protocol/                    @orbit/protocol, no dependencies
  src/index.ts                        re-exports
  src/constants.ts                    USERNAME_PATTERN, normalizeUsername, LIMITS
  src/errors.ts                       ErrorCode, ERROR_STATUS
  src/types.ts                        request/response interfaces
  src/schemas.ts                      JSON Schemas, one per request body
  test/*.test.ts

apps/server/                          @orbit/server
  migrations/0001_init.sql
  src/config.ts   src/secrets.ts   src/totp.ts   src/db.ts   src/migrate.ts
  src/hasher.ts   src/hasher-worker.mjs   src/credentials.ts
  src/ratelimit.ts   src/pow.ts   src/wire.ts   src/errors.ts
  src/app.ts      src/context.ts   src/accounts.ts
  src/routes/{signup,auth,devices,keys,backup,account,recovery}.ts
  src/main.ts                         process entry point
  test/helpers/{testdb.ts,clock.ts,fixture.ts,http.ts}
  test/*.test.ts
```

---

### Task 1: Workspace, `@orbit/protocol` constants, errors, wire types and schemas

**Files:**
- Create: `packages/protocol/{package.json,tsconfig.json,vitest.config.ts}`
- Create: `packages/protocol/src/{index,constants,errors,types,schemas}.ts`
- Test: `packages/protocol/test/{constants,schemas}.test.ts`
- Modify: `README.md` (layout line for `packages/protocol` and `apps/server`)

**Interfaces:**
- Produces from `@orbit/protocol` (all later tasks use these names):
  - `USERNAME_PATTERN: RegExp`; `normalizeUsername(input: unknown): string | null` (lowercase form, or `null` when invalid).
  - `LIMITS` object with: `saltBytes: 16`, `keyBytes: 32`, `signatureBytes: 64`, `maxDevices: 64`, `maxOneTimePreKeysPerRequest: 100`, `maxOneTimePreKeysStored: 200`, `minBackupBytes: 41`, `maxBackupBytes: 4194304`, `totpDigits: 6`, `totpPeriodSeconds: 30`, `totpSecretBytes: 20`.
  - `type ErrorCode = 'invalid_request' | 'invalid_credentials' | 'invalid_pow' | 'username_unavailable' | 'version_conflict' | 'stale_device_list' | 'duplicate_prekey' | 'too_many_devices' | 'unknown_device' | 'bad_signature' | 'too_large' | 'rate_limited' | 'busy' | 'internal'`
  - `ERROR_STATUS: Record<ErrorCode, number>`: 400, 401, 400, 409, 409, 409, 409, 409, 422, 422, 413, 429, 503, 500 in that order.
  - Wire types (all binary fields are base64url `string`). Exactly these names and fields:
    ```ts
    interface SignedPreKeyWire { id: number; publicKey: string; signature: string }
    interface OneTimePreKeyWire { id: number; publicKey: string }
    interface SignedDeviceListWire { username: string; version: number; deviceIds: number[]; signature: string }
    interface TotpEnrollment { secret: string; otpauthUri: string }
    interface SignupChallengeResponse { challenge: string; difficultyBits: number; expiresAt: number }
    interface CreateAccountRequest { username: string; salt: string; authKey: string; recoveryAuthKey: string; identityKey: string; pow: { challenge: string; nonce: number } }
    interface CreateAccountResponse { totp: TotpEnrollment }
    interface ConfirmAccountRequest { username: string; authKey: string; code: string; signedPreKey: SignedPreKeyWire; oneTimePreKeys: OneTimePreKeyWire[]; signedDeviceList: SignedDeviceListWire; backup: string }
    interface SessionResponse { token: string; deviceId: number }
    interface SaltRequest { username: string }  interface SaltResponse { salt: string }
    interface LoginRequest { username: string; authKey: string; code: string }
    interface DevicesResponse { devices: { id: number; createdAt: number }[]; deviceList: SignedDeviceListWire | null; deviceListVersion: number }
    interface PutDeviceListResponse { version: number }
    interface PutKeysRequest { signedPreKey?: SignedPreKeyWire; oneTimePreKeys?: OneTimePreKeyWire[] }
    interface KeyCountResponse { oneTimePreKeys: number }
    interface PutBackupRequest { backup: string; baseVersion: number }
    interface BackupResponse { backup: string; version: number }
    interface VersionResponse { version: number }
    interface PutPasswordRequest { currentAuthKey: string; newSalt: string; newAuthKey: string }
    interface PutRecoveryRequest { currentAuthKey: string; newRecoveryAuthKey: string; backup: string; baseVersion: number }
    interface RecoveryStartRequest { username: string; recoveryAuthKey: string }
    interface RecoveryStartResponse { totp: TotpEnrollment; backup: string; backupVersion: number; deviceListVersion: number }
    interface RecoveryFinishRequest { username: string; recoveryAuthKey: string; newSalt: string; newAuthKey: string; code: string; signedPreKey: SignedPreKeyWire; oneTimePreKeys: OneTimePreKeyWire[]; signedDeviceList: SignedDeviceListWire; backup: string; backupBaseVersion: number }
    interface DeleteAccountRequest { authKey: string; code: string }
    ```
  - `schemas`: one JSON Schema object per request type above (`schemas.createAccount`, `.confirmAccount`, `.salt`, `.login`, `.putDeviceList`, `.putKeys`, `.putBackup`, `.putPassword`, `.putRecovery`, `.recoveryStart`, `.recoveryFinish`, `.deleteAccount`). Each has `additionalProperties: false` and every field required except the optional ones above. Only `createAccount` puts `USERNAME_PATTERN` on the wire; every other request takes `username` as `{ type: 'string', maxLength: 255 }` and the handler normalizes it (an invalid name is treated as an unknown account, never a `400`). Binary fields are `{ type: 'string', pattern: '^[A-Za-z0-9_-]+$', minLength: n, maxLength: n }` with `n = ceil(bytes*4/3)` (16 bytes → 22, 32 → 43, 64 → 86). `code` is `{ type: 'string', pattern: '^[0-9]{6}$' }`. `backup` is a base64url string with `maxLength` 5592406 (4 MiB encoded). Arrays carry `maxItems` (prekeys 100, device ids 64).

- [ ] **Step 1: Create the two packages' manifests**
  - `packages/protocol/package.json`: name `@orbit/protocol`, `"private": true`, `"license": "AGPL-3.0-only"`, `"type": "module"`, `"exports": { ".": "./src/index.ts" }`, scripts `test` (`vitest run`) and `typecheck` (`tsc --noEmit`), devDependencies `vitest@5.1.2`, `@types/node@22`, `ajv@8.20.0`. Same `tsconfig.json` and `vitest.config.ts` shape as `packages/crypto` (no `setupFiles`).
  - Run `pnpm install`. Expected: lockfile updated, no errors.

- [ ] **Step 2: Write the failing tests**
  - `constants.test.ts`:
    - `normalizeUsername('Alice_01')` is `'alice_01'`.
    - `normalizeUsername` returns `null` for `'al'`, a 33-character name, `' alice'`, `'alice '`, `'ali ce'`, `'alicé'`, `'ａｌｉｃｅ'` (fullwidth), `'al-ice'`, `''`, `undefined`, `42`.
    - `ERROR_STATUS.rate_limited === 429` and every `ErrorCode` has a status.
  - `schemas.test.ts` (validates with `ajv`):
    - A valid `CreateAccountRequest` sample (built with 22/43/43/43-character strings) validates.
    - `authKey` of 42 characters, `authKey` ending in `=`, `authKey` with `+`, an extra property, and a missing `pow` each fail.
    - `schemas.login` rejects `code` values `"12345"`, `"1234567"`, `" 123456"`, `"١٢٣٤٥٦"`, `123456` (number) and accepts `"007890"`.
    - `schemas.putKeys` rejects 101 one-time prekeys and accepts an empty object.

- [ ] **Step 3: Run the tests to verify they fail**
  - Run: `pnpm --filter @orbit/protocol test`
  - Expected: FAIL, modules not found.

- [ ] **Step 4: Implement the package**
  - `constants.ts`, `errors.ts`, `types.ts`, `schemas.ts`, `index.ts` exactly as the Interfaces block says. `schemas.ts` builds fields with small helpers `b64(bytes)` and `b64Max(bytes)` so every pattern and length comes from one place.
  - Update `README.md` layout list.

- [ ] **Step 5: Run the tests and typecheck**
  - Run: `pnpm --filter @orbit/protocol test && pnpm --filter @orbit/protocol typecheck`
  - Expected: PASS, no type errors.

- [ ] **Step 6: Commit**
  ```bash
  git add packages/protocol README.md pnpm-lock.yaml
  git commit -m "feat(protocol): wire types, limits, error codes and JSON schemas"
  ```

---

### Task 2: Server package, config and server secrets

**Files:**
- Create: `apps/server/{package.json,tsconfig.json,vitest.config.ts}`, `apps/server/test/setup.ts`
- Create: `apps/server/src/{config,secrets}.ts`
- Test: `apps/server/test/{config,secrets}.test.ts`

**Interfaces:**
- Consumes: `hkdf`, `hmacSha256`, `sha256`, `aeadEncrypt`, `aeadDecrypt`, `randomBytes`, `utf8`, `concat`, `fromBase64Url` from `@orbit/crypto`.
- Produces:
  - `interface Config { databaseUrl: string; masterKey: Uint8Array; port: number; corsOrigins: string[]; trustProxy: boolean; powDifficultyBits: number; powTtlMs: number; pendingTtlMs: number; limits: { signupPerHour: number; failuresPerUsernamePerHour: number; failuresPerIpPerHour: number; saltPerIpPerMinute: number }; hash: { opsLimit: number; memLimitBytes: number; workers: number; queueMax: number } }`
  - `loadConfig(env: Record<string, string | undefined>): Config`. Throws `ConfigError` (exported class) for a missing or malformed `DATABASE_URL`, a missing master key, or a master key that is not 32 bytes of base64url.
  - Environment names: `DATABASE_URL`, `ORBIT_MASTER_KEY`, `PORT` (default 8080), `ORBIT_CORS_ORIGINS` (comma list, default empty), `ORBIT_TRUST_PROXY` (`1`/`true`), `ORBIT_POW_DIFFICULTY_BITS` (default 20), `ORBIT_POW_TTL_MS` (300000), `ORBIT_PENDING_TTL_MS` (3600000), `ORBIT_LIMIT_SIGNUP_PER_HOUR` (5), `ORBIT_LIMIT_FAILURES_PER_USERNAME_PER_HOUR` (10), `ORBIT_LIMIT_FAILURES_PER_IP_PER_HOUR` (30), `ORBIT_LIMIT_SALT_PER_IP_PER_MINUTE` (60), `ORBIT_HASH_OPS` (2), `ORBIT_HASH_MEM_BYTES` (19922944), `ORBIT_HASH_WORKERS` (default `min(4, cpus)`), `ORBIT_HASH_QUEUE_MAX` (64).
  - `interface ServerKeys { fakeSalt: Bytes; pow: Bytes; retiredName: Bytes; totp: Bytes }`
  - `deriveServerKeys(master: Bytes): ServerKeys`: `HKDF(master, empty, label, 32)` with the labels in Global Constraints.
  - `fakeSalt(keys: ServerKeys, username: string): Bytes` (16 bytes), `retiredNameHmac(keys: ServerKeys, username: string): Bytes` (32 bytes).
  - `encryptTotpSecret(keys: ServerKeys, accountId: string, secret: Bytes): Bytes` and `decryptTotpSecret(keys: ServerKeys, accountId: string, box: Bytes): Bytes`. Wrong account id throws.
  - `recoveryVerifier(recoveryAuthKey: Bytes): Bytes` (32 bytes).

- [ ] **Step 1: Create `apps/server` manifest**
  - Name `@orbit/server`, AGPL-3.0-only, `"type": "module"`. Dependencies: `@orbit/crypto` and `@orbit/protocol` as `workspace:*`, `fastify@5.12.8`, `@fastify/cors@11.4.3`, `pg@8.23.1`, `libsodium-wrappers-sumo@0.8.4`. DevDependencies: `@types/pg@8.23.1`, `@types/node@22`, `vitest@5.1.2`. Scripts `test` and `typecheck`; Task 8 adds `start`.
  - `test/setup.ts` calls `await initCrypto()`. `vitest.config.ts` uses `setupFiles: ['test/setup.ts']` and `testTimeout: 60000`.
  - Run `pnpm install`. Expected: success.

- [ ] **Step 2: Write the failing tests**
  - `config.test.ts`: a minimal valid env yields the defaults listed above; each of: no `DATABASE_URL`, no master key, a 31-byte master key, `PORT=abc`, `ORBIT_POW_DIFFICULTY_BITS=300` throws `ConfigError`; `ORBIT_CORS_ORIGINS='https://a.example, https://b.example'` gives two trimmed origins.
  - `secrets.test.ts`:
    - `deriveServerKeys` is deterministic, the four keys differ from each other and are 32 bytes.
    - `fakeSalt(keys,'alice')` is 16 bytes, stable across calls, differs for `'bob'`, and differs under a different master key.
    - `encryptTotpSecret` then `decryptTotpSecret` round-trips; decrypting with another account id throws; a flipped byte throws.
    - `recoveryVerifier` is 32 bytes, deterministic, and changes with one input bit.

- [ ] **Step 3: Run to verify failure**
  - Run: `pnpm --filter @orbit/server test`
  - Expected: FAIL, modules not found.

- [ ] **Step 4: Implement `config.ts` and `secrets.ts`** as specified above.

- [ ] **Step 5: Run tests and typecheck**
  - Run: `pnpm --filter @orbit/server test && pnpm --filter @orbit/server typecheck`
  - Expected: PASS.

- [ ] **Step 6: Commit**
  ```bash
  git add apps/server pnpm-lock.yaml
  git commit -m "feat(server): package skeleton, config loader and server subkeys"
  ```

---

### Task 3: TOTP

**Files:**
- Create: `apps/server/src/totp.ts`
- Test: `apps/server/test/totp.test.ts`

**Interfaces:**
- Consumes: `randomBytes` from `@orbit/crypto`; `createHmac`, `timingSafeEqual` from `node:crypto`.
- Produces:
  - `generateTotpSecret(): Bytes` (20 random bytes).
  - `base32Encode(bytes: Bytes): string`. RFC 4648, uppercase, no padding.
  - `hotp(secret: Bytes, counter: number, digits?: number): string`. Zero-padded; default 6.
  - `totpStep(nowMs: number): number` (`floor(nowMs / 30000)`).
  - `matchTotp(secret: Bytes, code: string, nowMs: number): number | null`. Returns the matching step (one of `t-1`, `t`, `t+1`) or `null`. Checks all three steps every time (no early exit) and compares in constant time. Any `code` that isn't exactly six ASCII digits returns `null`.
  - `otpauthUri(username: string, secretBase32: string): string` giving `otpauth://totp/Orbit:<username>?secret=<secret>&issuer=Orbit&algorithm=SHA1&digits=6&period=30`.

- [ ] **Step 1: Write the failing tests**
  - HOTP, RFC 4226 secret `"12345678901234567890"` (ASCII), counters 0 to 9: `755224, 287082, 359152, 969429, 338314, 254676, 287922, 162583, 399871, 520489`.
  - TOTP, RFC 6238 SHA1, same secret, 8 digits via `hotp(secret, floor(t/30), 8)`: t=59 → `94287082`, 1111111109 → `07081804`, 1111111111 → `14050471`, 1234567890 → `89005924`, 2000000000 → `69279037`, 20000000000 → `65353130`.
  - `base32Encode(utf8('foobar'))` is `MZXW6YTBOI`; the 20-byte RFC secret encodes to `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`.
  - `matchTotp` at `nowMs = 59000` for code `hotp(secret, 1)` returns 1; the code for step 0 (previous) returns 0; the code for step 2 (next) returns 2; the code for step 3 returns `null`.
  - (Review Focus 2) `matchTotp` returns `null` for `' 123456'`, `'12345'`, `'1234567'`, `'١٢٣٤٥٦'`, `''`; a code with leading zeros (a vector whose `hotp` starts with `0`, found by searching counters from 0) matches as a string.
  - `otpauthUri('alice', 'ABC')` equals the exact URI above.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test totp`). Expected: FAIL.

- [ ] **Step 3: Implement `totp.ts`** per the signatures. Dynamic truncation per RFC 4226 (offset from low nibble of last byte, 31-bit big-endian, modulo 10^digits).

- [ ] **Step 4: Run tests** (`pnpm --filter @orbit/server test totp`). Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/totp.ts apps/server/test/totp.test.ts
  git commit -m "feat(server): RFC 6238 TOTP with replay-safe step matching"
  ```

---

### Task 4: Postgres pool, migrations, test database helper, CI

**Files:**
- Create: `apps/server/src/{db,migrate}.ts`, `apps/server/migrations/0001_init.sql`
- Create: `apps/server/test/helpers/testdb.ts`
- Test: `apps/server/test/migrate.test.ts`
- Modify: `.github/workflows/ci.yml`, `README.md`

**Interfaces:**
- Produces:
  - `type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }` (satisfied by `Pool` and `PoolClient`).
  - `createPool(url: string): Pool`
  - `withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T>`. `BEGIN`, run, `COMMIT`; on throw `ROLLBACK` and rethrow; always release.
  - `migrate(pool: Pool): Promise<string[]>`. Takes `pg_advisory_lock(7003)`, creates `schema_migrations` if absent, applies each `migrations/*.sql` not yet recorded, in filename order, each in its own transaction, and returns the names it applied.
  - Test helper `createTestDatabase(): Promise<{ url: string; pool: Pool; drop(): Promise<void> }>`. Reads `TEST_DATABASE_URL`, creates `orbit_test_<random hex>`, migrates it, and fails with a clear message (never skips) when the variable is missing.
  - Tables from the spec §5.11, with these exact column names (all time columns `bigint` ms):
    - `accounts(id uuid primary key, username text not null unique, state text not null check (state in ('pending','active')), pending_expires_at bigint, salt bytea not null, password_verifier bytea not null, kdf_salt bytea not null, kdf_ops int not null, kdf_mem int not null, recovery_verifier bytea not null, identity_key bytea not null, totp_secret_enc bytea not null, pending_totp_secret_enc bytea, last_totp_step bigint not null default 0, backup bytea, backup_version bigint not null default 0, device_list_version bigint not null default 0, device_list_ids int[] not null default '{}', device_list_signature bytea, next_device_id int not null default 1, created_at bigint not null)`
    - `devices(account_id uuid references accounts on delete cascade, id int, token_hash bytea not null unique, signed_prekey_id int, signed_prekey bytea, signed_prekey_signature bytea, created_at bigint not null, primary key (account_id, id))`
    - `one_time_prekeys(account_id uuid, device_id int, id bigint, public_key bytea not null, primary key (account_id, device_id, id), foreign key (account_id, device_id) references devices on delete cascade)`
    - `retired_usernames(name_hmac bytea primary key, retired_at bigint not null)`

- [ ] **Step 1: Start the dev database** (run each command on its own)
  - `pg_ctlcluster 16 main start`
  - `su postgres -c "psql -c \"CREATE ROLE orbit_test LOGIN CREATEDB PASSWORD 'orbit_test'\""` (an "already exists" error is fine)
  - `export TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres`
  - Verify: `PGPASSWORD=orbit_test psql -h 127.0.0.1 -U orbit_test -d postgres -c "select 1"` prints one row.

- [ ] **Step 2: Write the failing test** (`migrate.test.ts`, uses `createTestDatabase`)
  - First `migrate(pool)` returns `['0001_init.sql']`; a second returns `[]`.
  - The four tables and `schema_migrations` exist (query `information_schema.tables`).
  - Inserting an `accounts` row with `state = 'bogus'` rejects; two accounts with the same `username` reject with code `23505`.
  - Deleting an account cascades to its devices and one-time prekeys.
  - Two concurrent `migrate(pool)` calls on a fresh database both resolve and the schema exists once.
  - `withTx` rolls back: insert in a tx that then throws leaves no row.

- [ ] **Step 3: Run to verify failure.** Run: `pnpm --filter @orbit/server test migrate`. Expected: FAIL, modules not found.

- [ ] **Step 4: Implement** `db.ts`, `migrate.ts` (migrations folder resolved from `import.meta.url`), `0001_init.sql`, `testdb.ts`.

- [ ] **Step 5: Update CI and README**
  - `.github/workflows/ci.yml`: add `services.postgres` (`image: postgres:16`, env `POSTGRES_PASSWORD: postgres`, `ports: ['5432:5432']`, a `pg_isready` health check) and `env: TEST_DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres` on the test job.
  - `README.md`: a "Dev database" section with these commands in separate blocks: `pg_ctlcluster 16 main start`, then `su postgres -c "psql -c \"CREATE ROLE orbit_test LOGIN CREATEDB PASSWORD 'orbit_test'\""`, then `export TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres`.

- [ ] **Step 6: Run the tests**
  - Run: `pnpm --filter @orbit/server test migrate`, then `pnpm test` at the repo root.
  - Expected: PASS in every package.

- [ ] **Step 7: Commit**
  ```bash
  git add apps/server .github README.md
  git commit -m "feat(server): Postgres pool, migrations, schema and test database helper"
  ```

---

### Task 5: Password hashing off the event loop, and credential checks

**Files:**
- Create: `apps/server/src/{hasher.ts,credentials.ts}`, `apps/server/src/hasher-worker.mjs`
- Test: `apps/server/test/{hasher,credentials}.test.ts`

**Interfaces:**
- Consumes: `argon2id`, `randomBytes`, `equal` from `@orbit/crypto`.
- Produces:
  - `interface PasswordHasher { hash(secret: Bytes, salt16: Bytes, opsLimit: number, memLimitBytes: number): Promise<Bytes> }` (32-byte Argon2id13 output).
  - `class BusyError extends Error`.
  - `createInlineHasher(): PasswordHasher`. Calls `argon2id` directly; for tests only.
  - `createPoolHasher(opts: { workers: number; queueMax: number }): PasswordHasher & { close(): Promise<void> }`. A fixed set of `worker_threads` running `hasher-worker.mjs`, a plain ES module that imports `libsodium-wrappers-sumo` itself (no TypeScript, so Node can load it without a build). Jobs beyond `workers` running plus `queueMax` waiting reject immediately with `BusyError`.
  - `interface VerifierRow { password_verifier: Bytes; kdf_salt: Bytes; kdf_ops: number; kdf_mem: number }`
  - `class Credentials { constructor(hasher: PasswordHasher, params: { opsLimit: number; memLimitBytes: number }); makeVerifier(authKey: Bytes): Promise<VerifierRow>; check(row: VerifierRow | null, authKey: Bytes): Promise<boolean> }`. `check(null, …)` hashes against a fixed random dummy verifier, so it costs the same, and always returns `false`. The comparison is constant time.

- [ ] **Step 1: Write the failing tests**
  - `hasher.test.ts`:
    - The pool hasher and the inline hasher return identical bytes for the same input (use ops 1, 8 MiB).
    - **Busy:** a pool with `workers: 1, queueMax: 1` given three simultaneous 64 MiB jobs resolves two and rejects the third with `BusyError`.
    - **Event loop (spec review focus 8):** while a pool of 2 workers hashes 4 jobs at 64 MiB / ops 3, a `setInterval(…, 10)` ticker's largest gap stays under 500 ms.
    - `close()` terminates the workers and later `hash` calls reject.
  - `credentials.test.ts` (inline hasher, ops 1, 8 MiB):
    - `makeVerifier(k)` then `check(row, k)` is `true`; a different key is `false`; two `makeVerifier(k)` calls give different `kdf_salt`.
    - `check(null, k)` is `false` and calls the hasher exactly once (use a counting wrapper). A known row also calls it exactly once.
    - The row carries `kdf_ops` and `kdf_mem` matching the params, and a row made with other params still verifies.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test hasher credentials`). Expected: FAIL.

- [ ] **Step 3: Implement** `hasher.ts`, `hasher-worker.mjs`, `credentials.ts`. The pool resolves the worker path with `new URL('./hasher-worker.mjs', import.meta.url)`.

- [ ] **Step 4: Run tests** (`pnpm --filter @orbit/server test hasher credentials`). Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): worker-pool Argon2id hasher and credential checks"
  ```

---

### Task 6: In-memory rate limiters

**Files:**
- Create: `apps/server/src/ratelimit.ts`
- Test: `apps/server/test/ratelimit.test.ts`

**Interfaces:**
- Produces:
  - `ipPrefix(ip: string): string`. `'203.0.113.7'` → `'203.0.113'`; `'2001:db8:1:2::9'` → `'2001:db8:1'`; `'::ffff:203.0.113.7'` → `'203.0.113'`; anything unparseable → the input unchanged.
  - `class SlidingWindowCounter { constructor(opts: { max: number; windowMs: number; maxKeys: number; now: () => number }); add(key: string): void; count(key: string): number; isLimited(key: string): boolean; retryAfterSeconds(key: string): number }`. `isLimited` is `count >= max`. When `maxKeys` is exceeded it drops expired keys first, then the oldest-inserted key.
  - `class FailureGuard { constructor(cfg: { perUsername: number; perIp: number; windowMs: number; maxKeys: number }, now: () => number); retryAfter(username: string, ip: string): number; fail(username: string, ip: string): void }`. `retryAfter` returns 0 when allowed, else the larger of the two limiters' seconds. `ip` is already a prefix. The username counter exists for any string, known or not.

- [ ] **Step 1: Write the failing tests** (fake clock `{ now, advance }` defined inline)
  - `ipPrefix` cases above.
  - Counter: 5 `add`s with `max: 5` make `isLimited` true; after `advance(windowMs + 1)` it is false and `count` is 0; entries age out one by one (a sliding, not fixed, window); `retryAfterSeconds` equals ceil of the oldest entry's remaining time.
  - Memory bound: with `maxKeys: 100`, adding 1000 distinct keys never leaves more than 100 keys (expose `size()` for the test).
  - `FailureGuard`: 10 `fail('ghost', ip)` calls make `retryAfter('ghost', otherIp)` positive (username limit), and 30 failures from one ip across 30 different usernames make `retryAfter('fresh', ip)` positive; a successful path never calls `fail`, so nothing is recorded.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test ratelimit`). Expected: FAIL.

- [ ] **Step 3: Implement `ratelimit.ts`.** Use a `Map<string, number[]>` of timestamps; prune on access.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/ratelimit.ts apps/server/test/ratelimit.test.ts
  git commit -m "feat(server): sliding-window counters and failure guard"
  ```

---

### Task 7: Stateless proof-of-work challenges

**Files:**
- Create: `apps/server/src/pow.ts`
- Test: `apps/server/test/pow.test.ts`

**Interfaces:**
- Consumes: `hmacSha256`, `solvePow`, `verifyPow`, `randomBytes`, `concat`, `u64be`, `toBase64Url`, `fromBase64Url`, `equal` from `@orbit/crypto`; `ServerKeys.pow`.
- Produces:
  - `class PowService { constructor(opts: { key: Bytes; difficultyBits: number; ttlMs: number; now: () => number }); issue(): { challenge: string; difficultyBits: number; expiresAt: number }; redeem(challenge: string, nonce: number): boolean }`.
  - Challenge bytes: `0x01 ‖ u64be(expiresAtMs) ‖ random16 ‖ HMAC-SHA-256(key, 0x01 ‖ u64be(expiresAtMs) ‖ random16)` (57 bytes), base64url. The proof-of-work input is these raw 57 bytes.
  - `redeem` returns `false` for: malformed base64 or length, a wrong MAC, an expired challenge, a bad nonce, an already-redeemed challenge. It marks the challenge spent only when everything else passes. Spent ids are kept in memory until the challenge's expiry and then dropped.

- [ ] **Step 1: Write the failing tests** (fake clock, difficulty 6 for speed)
  - `issue()` returns `expiresAt = now + ttlMs`; two issues differ.
  - A solved challenge (`solvePow(fromBase64Url(challenge), 6)`) redeems `true` once and `false` the second time.
  - A wrong nonce returns `false` and does not spend the challenge: the right nonce afterwards still works.
  - One flipped bit in the challenge, a truncated challenge, a challenge MAC'd under another key, and an expired challenge (clock advanced past `expiresAt`) all return `false`.
  - After expiry the spent set no longer holds the id (expose `spentSize()`).

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test pow`). Expected: FAIL.

- [ ] **Step 3: Implement `pow.ts`.**

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server/src/pow.ts apps/server/test/pow.test.ts
  git commit -m "feat(server): signed single-use sign-up proof-of-work challenges"
  ```

---

### Task 8: App core: errors, logging, auth hook, context, health

**Files:**
- Create: `apps/server/src/{errors,wire,context,app,main}.ts`
- Create: `apps/server/test/helpers/{clock,http,config}.ts`
- Test: `apps/server/test/app.test.ts`
- Modify: `apps/server/package.json` (add the `tsx@4.23.15` dependency and the `start` script `tsx src/main.ts`)

**Interfaces:**
- Consumes: `Config`, `ServerKeys`, `PowService`, `FailureGuard`, `SlidingWindowCounter`, `Credentials`, `PasswordHasher`, `Pool`, `ERROR_STATUS`, `ErrorCode`.
- Produces:
  - `class ApiError extends Error { code: ErrorCode; retryAfterSeconds?: number; constructor(code: ErrorCode, retryAfterSeconds?: number) }`
  - `b64in(value: string, expectedLength?: number): Bytes`. Decodes base64url, throws `ApiError('invalid_request')` for padding, non-url-safe characters, non-canonical trailing bits (re-encoding must equal the input) or a wrong length. `b64out = toBase64Url`.
  - `interface AppContext { config: Config; pool: Pool; keys: ServerKeys; now: () => number; hasher: PasswordHasher; credentials: Credentials; pow: PowService; failures: FailureGuard; signupLimiter: SlidingWindowCounter; saltLimiter: SlidingWindowCounter }`
  - `interface AppDeps { config: Config; pool: Pool; hasher: PasswordHasher; now?: () => number; logStream?: NodeJS.WritableStream }`
  - `buildApp(deps: AppDeps): Promise<FastifyInstance>`. The instance has `app.ctx: AppContext`. Registers routes via `registerSignupRoutes(app)`, `registerAuthRoutes(app)`, `registerDeviceRoutes(app)`, `registerKeyRoutes(app)`, `registerBackupRoutes(app)`, `registerAccountRoutes(app)`, `registerRecoveryRoutes(app)` (each in `src/routes/*.ts`; empty stubs here, filled by later tasks).
  - `requireDevice` (a `preHandler`): reads `Authorization: Bearer <token>`, looks up `devices` by `SHA-256(token)` joined to an `active` account, sets `req.device = { accountId: string; deviceId: number; username: string }`; anything else is `ApiError('invalid_credentials')`.
  - Behaviour: `GET /v1/health` returns `{ ok: true }`. Fastify's `trustProxy` follows `config.trustProxy`. `bodyLimit` is 65536 (routes may override). CORS allows only `config.corsOrigins`. Fastify validation errors → `400 invalid_request`; content-length over the limit → `413 too_large`; unknown route → `404 {error:'invalid_request'}`; any other thrown error → `500 {error:'internal'}` with only the code logged. Responses with `retryAfterSeconds` set `Retry-After`. Logger serializers log only `{ requestId, method, route, status, latency }`.
  - Test helpers: `testConfig(overrides?: Partial<Config>): Config` (in `helpers/config.ts`) with `powDifficultyBits: 4`, hash params ops 1 / 8 MiB, one hashing worker and a fixed 32-byte master key; `FakeClock { now(): number; advance(ms: number): void }` starting at a fixed `1_800_000_000_000`; `http(app)` returning `{ get, post, put, del }`, each `(url, body?, token?, opts?: { ip?: string }) => Promise<{ status: number; body: any; headers: Record<string,string> }>` over `app.inject`.

- [ ] **Step 1: Write the failing tests** (`app.test.ts`, real test database, inline hasher)
  - `GET /v1/health` is `200 {ok:true}`.
  - A route throwing `new ApiError('rate_limited', 7)` (register a test-only route) gives `429`, body `{error:'rate_limited'}` and `Retry-After: 7`. A route throwing `Error('boom with secret-token')` gives `500 {error:'internal'}` and the log output contains neither `boom` nor `secret-token`.
  - `b64in`: accepts a canonical 32-byte value; rejects `'AAAA='`, `'AA+/'`, a value with non-zero trailing bits (e.g. 43 characters ending in `B` for 32 bytes), a wrong length, and `''` when a length is expected.
  - Auth hook: a test route behind `requireDevice` returns `401 invalid_credentials` for no header, `Bearer`, a random token and a token whose device row was deleted; `200` for a valid inserted device (insert an account and device row directly with a known token hash).
  - **Logs:** with a `logStream` collecting output and requests sent with `ip: '198.51.100.9'`, a request carrying `Authorization: Bearer abc`, a body containing `"username":"zed_user"` and a query string `?q=secret`, the combined log contains none of `198.51.100.9`, `abc`, `zed_user`, `secret`.
  - Bodies over 64 KiB give `413 too_large`; invalid JSON and a wrong `content-type` give `400 invalid_request`.
  - CORS: a request with `Origin` not in the list gets no `access-control-allow-origin` header; one in the list does.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test app`). Expected: FAIL.

- [ ] **Step 3: Implement** `errors.ts`, `wire.ts`, `context.ts` (builds `AppContext` from deps and config), `app.ts`, empty route registrars, `main.ts` (loads config, creates the pool and pool hasher, migrates, starts listening, closes on SIGINT/SIGTERM), and the test helpers.

- [ ] **Step 4: Run tests and typecheck**
  - Run: `pnpm --filter @orbit/server test app && pnpm --filter @orbit/server typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server pnpm-lock.yaml
  git commit -m "feat(server): app core with error mapping, redacted logging and device auth"
  ```

---

### Task 9: Sign-up challenge and account creation

**Files:**
- Create: `apps/server/src/routes/signup.ts`, `apps/server/src/accounts.ts`
- Create: `apps/server/test/helpers/fixture.ts`
- Test: `apps/server/test/signup-begin.test.ts`

**Interfaces:**
- Consumes: Tasks 1–8. From `@orbit/crypto`: `generateIdentityKeyPair`, `derivePasswordAuthKey`, `generateRecoveryCode`, `deriveRecoveryKeys`, `solvePow`, `randomBytes`.
- Produces:
  - Routes `GET /v1/signup/challenge` → `SignupChallengeResponse` and `POST /v1/accounts` (`schemas.createAccount`) → `CreateAccountResponse`.
  - `POST /v1/accounts` order: sign-up limiter for the IP prefix (`429` when `count >= limit`, every request that reaches it counts) → schema → `pow.redeem` (`400 invalid_pow`) → one transaction that deletes an expired pending row for this username if any, then inserts the pending account. A `23505` unique violation, a retired username or a live pending/active username all give `409 username_unavailable`. The row gets `pending_expires_at = now + pendingTtlMs`, `Credentials.makeVerifier(authKey)`, `recoveryVerifier(recoveryAuthKey)`, a new `generateTotpSecret()` stored with `encryptTotpSecret`, `salt` as sent, and `identity_key`. The response is `{ totp: { secret: base32, otpauthUri } }`.
  - `sweepExpiredPending(pool: Pool, nowMs: number): Promise<number>` in `accounts.ts` deletes pending rows past `pending_expires_at` and returns how many. `buildApp` starts a 60 s `setInterval` calling it and clears it in `onClose`.
  - `isUsernameRetired(q: Queryable, keys: ServerKeys, username: string): Promise<boolean>` in `accounts.ts`.
  - Test fixture (`fixture.ts`), used by every later route test:
    - `interface Fixture { username: string; password: string; salt: Bytes; authKey: Bytes; recoveryCode: string; recoveryAuthKey: Bytes; backupKey: Bytes; identity: IdentityKeyPair }`
    - `makeFixture(username?: string): Promise<Fixture>`. Uses a random 16-byte salt and the real `derivePasswordAuthKey` (once per fixture).
    - `signedPreKeyWire(f: Fixture, id: number): SignedPreKeyWire`, `oneTimePreKeysWire(startId: number, count: number): OneTimePreKeyWire[]`, `signedListWire(f: Fixture, version: number, deviceIds: number[]): SignedDeviceListWire`, `backupWire(f: Fixture, payload?: Bytes): string` (an `encryptBackup` box, base64url).
    - `beginSignup(app, clock, f: Fixture, opts?: { ip?: string }): Promise<{ status: number; body: any }>`: fetches the challenge, solves it with `solvePow`, posts `/v1/accounts`.

- [ ] **Step 1: Write the failing tests**
  - `GET /v1/signup/challenge` returns a challenge, `difficultyBits: 4`, `expiresAt = clock.now() + 300000`.
  - Begin succeeds: `200`, `totp.secret` is base32 of 32 characters, `otpauthUri` starts `otpauth://totp/Orbit:<username>?secret=`. The row is `pending`, `password_verifier` is not the `authKey`, and `totp_secret_enc` doesn't contain the raw secret bytes.
  - Reusing the same solved challenge for another username gives `400 invalid_pow`. A bad nonce, an expired challenge and a tampered challenge give `400 invalid_pow`.
  - (Review Focus 1) After `Alice_1` begins, `alice_1` and `ALICE_1` give `409 username_unavailable`; names `' alice'`, `'alicé'`, `'ａｌｉｃｅ'`, `'al'`, a 33-character name give `400 invalid_request`.
  - A username held by an expired pending account (advance the clock 3 600 001 ms) can be claimed again and the old row is gone. A retired username (insert a `retired_usernames` row with `retiredNameHmac`) gives `409 username_unavailable`; the body is identical to the "taken" case.
  - (Review Focus 3) Five parallel begins for one username (five separately solved challenges) give exactly one `200` and four `409`, never a `500`.
  - The sixth sign-up from one IP prefix in an hour gives `429` with `Retry-After`; a different prefix still works; after advancing 1 h + 1 ms it works again.
  - `sweepExpiredPending` removes only expired pending rows and returns their count; an `active` row and an unexpired pending row survive.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test signup-begin`). Expected: FAIL.

- [ ] **Step 3: Implement** `routes/signup.ts` (begin part), `accounts.ts` helpers, the sweeper, and `fixture.ts`.

- [ ] **Step 4: Run tests** (`pnpm --filter @orbit/server test signup-begin`). Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): sign-up challenge and pending account creation"
  ```

---

### Task 10: Sign-up confirmation

**Files:**
- Modify: `apps/server/src/routes/signup.ts`, `apps/server/src/accounts.ts`, `apps/server/test/helpers/fixture.ts`
- Test: `apps/server/test/signup-confirm.test.ts`

**Interfaces:**
- Consumes: `matchTotp`, `decryptTotpSecret`, `Credentials.check`, `FailureGuard`, `verifyPreKeyBundle`, `verifyDeviceList`, `b64in`, `withTx`.
- Produces:
  - Route `POST /v1/accounts/confirm` (`schemas.confirmAccount`) → `SessionResponse` (`deviceId: 1`).
  - `consumeTotp(q: Queryable, accountId: string, secret: Bytes, code: string, nowMs: number): Promise<boolean>` in `accounts.ts`. Calls `matchTotp`; on a step it runs `UPDATE accounts SET last_totp_step = $1 WHERE id = $2 AND last_totp_step < $1` and returns `rowCount === 1`. Two parallel calls with one code can't both succeed.
  - `createDevice(q: Queryable, ctx: AppContext, accountId: string, keys?: { signedPreKey?: SignedPreKeyWire; oneTimePreKeys?: OneTimePreKeyWire[] }): Promise<{ deviceId: number; token: string }>` in `accounts.ts`: allocates `next_device_id` (incrementing it), inserts the device row and any prekeys, creates a random 32-byte token, stores `SHA-256(token)` on the row and returns the token as base64url. Later tasks reuse it.
  - Fixture additions: `totpCode(secretBase32: string, nowMs: number): string`; `signUp(app, clock, f: Fixture, opts?): Promise<{ token: string; deviceId: number; totpSecret: string }>` doing begin then confirm with a valid first device (signed prekey id 1, 20 one-time prekeys, list version 1 `[1]`, backup).

- [ ] **Step 1: Write the failing tests**
  - Happy path: begin then confirm returns `200 { token, deviceId: 1 }`; afterwards the row is `active`, `pending_expires_at` is null, `device_list_version` is 1, `device_list_ids` is `{1}`, `backup_version` is 1, the device has its prekeys (20 rows), `devices.token_hash` equals `SHA-256(token)` and the token itself appears nowhere in the database dump of that row.
  - Failures all return `401 invalid_credentials` with an identical body: wrong `authKey`; wrong code; a code from 31 s earlier than the previous step (outside ±1); unknown username; an expired pending account; an account already active. Each failure calls `FailureGuard.fail` (ten wrong codes then `429`).
  - A confirmed code cannot be reused: `last_totp_step` equals the matched step.
  - Validation failures give `422 bad_signature` (signed prekey signed by another identity; device list signed by another identity) or `400 invalid_request` (list version 2; ids `[1,2]`; a username that doesn't match; backup box not starting `0x01`; backup under 41 bytes). A failed confirm leaves the account `pending` and unchanged.
  - Two parallel confirms with the same valid code give exactly one `200`.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test signup-confirm`). Expected: FAIL.

- [ ] **Step 3: Implement** the route and helpers. Order: failure guard check → load pending, unexpired account (else dummy-check path and `invalid_credentials`) → `Credentials.check` → `consumeTotp` → signature checks → single transaction that activates the account, stores list and backup, calls `createDevice`. Any credential failure calls `FailureGuard.fail(username, ipPrefix)`.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): confirm sign-up with TOTP, first device and backup"
  ```

---

### Task 11: Salt lookup and login

**Files:**
- Create: `apps/server/src/routes/auth.ts`
- Modify: `apps/server/test/helpers/fixture.ts` (add `login`)
- Test: `apps/server/test/login.test.ts`

**Interfaces:**
- Produces:
  - `POST /v1/auth/salt` (`schemas.salt`) → `SaltResponse`. Limited by `saltLimiter` per IP prefix (`429`). Active account: its stored salt. Unknown, pending, deleted or retired: `fakeSalt(keys, username)`. Invalid usernames get a fake salt too (`200`), never `400`, so the endpoint can't be used to test username syntax; use `fakeSalt(keys, <raw lowercased input>)`.
  - `POST /v1/login` (`schemas.login`) → `SessionResponse`. Order: `FailureGuard.retryAfter` (`429` if positive) → load the active account by normalized username → `Credentials.check(row | null, authKey)` (always exactly one hash) → only if that passed, `consumeTotp` → on success a transaction calls `createDevice` (no prekeys); at 64 existing devices `409 too_many_devices`. Any earlier failure is `401 invalid_credentials` and calls `FailureGuard.fail`.
  - Fixture: `login(app, f: Fixture, totpSecret: string, clock, opts?): Promise<{ status; body }>`.

- [ ] **Step 1: Write the failing tests**
  - Salt: the real salt for an active account; `fakeSalt` for unknown, pending and deleted; the fake salt is identical on two calls; the salt for an active account differs from `fakeSalt(...)` of the same name; an invalid username (`'a b'`) still returns `200` with 22 characters.
  - Login success on a second device: advance the clock past the confirm code's step (31 s), then `200`, `deviceId: 2`, a different token; the new device row has no prekeys and is **not** in `device_list_ids`.
  - Every failure gives the same status and body: wrong password; right password with wrong code; unknown username; pending username; a code reused from sign-up; an invalid username syntax.
  - **Same work for unknown names:** with a counting hasher, a login for a known account with a wrong password, one for an unknown username and one with a wrong code each call `hash` exactly once; no TOTP check happens before the password passes (a wrong password with a valid code does not advance `last_totp_step`).
  - (Spec review focus 2) A valid code works once: logging in twice with the same code in one step gives `200` then `401`; two parallel logins with the same code give exactly one `200`. A code from the previous step is rejected after one from the next step was used.
  - Limits: ten failures for `ghost_user` (nonexistent) then the eleventh attempt gives `429`; an existing account behaves identically after ten failures, including with the **correct** credentials. A different IP prefix with 30 failures across usernames is limited. `Retry-After` is set.
  - The 65th device: with 64 device rows already present, login gives `409 too_many_devices`.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test login`). Expected: FAIL.

- [ ] **Step 3: Implement** `routes/auth.ts` and the fixture helper.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): salt lookup and one-request login"
  ```

---

### Task 12: Devices, signed device list, prekeys

**Files:**
- Create: `apps/server/src/routes/devices.ts`, `apps/server/src/routes/keys.ts`
- Test: `apps/server/test/devices.test.ts`, `apps/server/test/keys.test.ts`

**Interfaces:**
- Consumes: `requireDevice`, `verifyDeviceList`, `verifyPreKeyBundle`, `b64in`.
- Produces (all behind `requireDevice`):
  - `GET /v1/devices` → `DevicesResponse` (`deviceList` is `null` when none has been stored).
  - `DELETE /v1/devices/:id` → `204`, idempotent. Param must be an integer `0 … 2^32−1` (else `400`). Deletes only the row `(account_id = caller, id)`.
  - `PUT /v1/device-list` (`schemas.putDeviceList`) → `PutDeviceListResponse`. Verifies the signature against the account's identity key and that `username` matches (`422 bad_signature`); requires `version = stored + 1` (`409 stale_device_list`); requires every id to be a device row of this account (`422 unknown_device`). The update is a single `UPDATE … WHERE device_list_version = $stored`, so two racing writers can't both win.
  - `PUT /v1/keys` (`schemas.putKeys`) for the calling device → `KeyCountResponse`. Signed prekey signature checked against the identity key (`422 bad_signature`); it replaces the device's signed prekey. One-time prekeys: ≤ 100 per request (`400`), ≤ 200 stored per device (going over gives `400 invalid_request`; a duplicate id gives `409 duplicate_prekey`), ids `1 … 2^32−1`, 32 bytes each.
  - `GET /v1/keys/count` → `KeyCountResponse`.

- [ ] **Step 1: Write the failing tests**
  - Using `signUp` for Alice (device 1) and a login for a second device 2:
  - `GET /v1/devices` lists both with `createdAt` from the clock and the sign-up list at version 1.
  - Alice publishes version 2 with `[1,2]` signed with her identity: `200 {version: 2}`; `GET` now returns it. Version 2 again, version 4, a list signed by someone else's identity, a list for another username, and a list with an id that isn't a row (`[1,9]`) are rejected with `409`, `409`, `422 bad_signature`, `422 bad_signature`, `422 unknown_device`.
  - (Server cannot add a device) a list containing device 2 that was never signed by the identity key is rejected; the stored list never changes on failure.
  - Two parallel `PUT /v1/device-list` version 2 requests: one `200`, one `409`.
  - `DELETE /v1/devices/2` returns `204`; repeating gives `204`; device 2's token then gets `401`; device 2's prekeys are gone; the signed list is unchanged.
  - (Review Focus 5) Alice and Bob both have device 1. Bob's token `DELETE /v1/devices/1` removes only Bob's row (Alice's token still works). Bob's `PUT /v1/device-list` with a list for `[1]` signed by Bob's key succeeds without touching Alice's list. Bob cannot list a device id that exists only for Alice (`422 unknown_device`).
  - Keys: uploading 100 prekeys then 100 more reaches 200; one more gives `400`; a duplicate id gives `409 duplicate_prekey` and stores nothing from that request; id 0 and id `2^32` give `400`; a 31-byte key gives `400`; a new signed prekey replaces the old; one signed by another identity gives `422 bad_signature`. `GET /v1/keys/count` matches. Device 2 (no prekeys yet) can upload and count its own, separate from device 1's.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test devices keys`). Expected: FAIL.

- [ ] **Step 3: Implement both route files.**

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): device management, signed device lists and prekey upload"
  ```

---

### Task 13: Backup, password change, recovery-code regeneration

**Files:**
- Create: `apps/server/src/routes/backup.ts`, `apps/server/src/routes/account.ts` (password and recovery parts)
- Test: `apps/server/test/backup.test.ts`, `apps/server/test/account.test.ts`

**Interfaces:**
- Produces (behind `requireDevice`):
  - `PUT /v1/backup` (`schemas.putBackup`, `bodyLimit` 6 291 456) → `VersionResponse`. The decoded blob must start `0x01` and be 41 bytes to 4 MiB (`400`). `UPDATE … SET backup, backup_version = backup_version + 1 WHERE id = $1 AND backup_version = $baseVersion`; zero rows gives `409 version_conflict`.
  - `GET /v1/backup` → `BackupResponse`.
  - `PUT /v1/password` (`schemas.putPassword`) → `204`. Checks `currentAuthKey` with `Credentials.check` and the failure guard (keyed by the caller's username); wrong key is `401 invalid_credentials`. Replaces `salt`, and the verifier columns. Other devices keep their tokens.
  - `PUT /v1/recovery` (`schemas.putRecovery`) → `VersionResponse`. Checks `currentAuthKey`; one transaction replaces `recovery_verifier` and the backup with the same `baseVersion` rule as `PUT /v1/backup`.

- [ ] **Step 1: Write the failing tests**
  - Backup: sign-up leaves version 1; `PUT` with `baseVersion: 1` gives `{version: 2}` and `GET` returns the new blob; a stale `baseVersion: 1` again gives `409 version_conflict`; (race) two parallel `PUT`s with `baseVersion: 2` give one `200` and one `409`; blobs not starting `0x01`, 40 bytes long, and 4 MiB + 1 give `400`; a 4 MiB blob is accepted (and a `6 MiB` body limit is in force: a 7 MiB body gives `413`).
  - A backup written by the test with `encryptBackup(f.backupKey, …)` comes back byte-identical and decrypts.
  - Password change: wrong `currentAuthKey` gives `401` and counts as a failure; right key gives `204`; afterwards `/v1/auth/salt` returns the new salt, login with the old `authKey` fails and with the new works, and the first device's token still works.
  - Recovery regeneration: wrong `currentAuthKey` `401`; right key replaces the verifier so `recoveryVerifier(old)` no longer matches the row and the new one does; the backup version increments; a stale `baseVersion` gives `409` and changes nothing (verifier unchanged).

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test backup account`). Expected: FAIL.

- [ ] **Step 3: Implement** the routes.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): key backup, password change and recovery-code regeneration"
  ```

---

### Task 14: Recovery reset

**Files:**
- Create: `apps/server/src/routes/recovery.ts`
- Test: `apps/server/test/recovery.test.ts`

**Interfaces:**
- Produces:
  - `POST /v1/recovery/start` (`schemas.recoveryStart`) → `RecoveryStartResponse`. Failure guard first. The recovery verifier is compared in constant time against `recoveryVerifier(recoveryAuthKey)` for an active account, or against a fixed dummy for any other username, so both do the same work. A mismatch or unknown account is `401 invalid_credentials` and calls `fail`. On a match it generates a new TOTP secret, stores it encrypted in `pending_totp_secret_enc` (overwriting any earlier one) and returns it with the backup blob, `backup_version` and `device_list_version`. The current password, TOTP secret and sessions are untouched.
  - `POST /v1/recovery/finish` (`schemas.recoveryFinish`) → `SessionResponse`. Re-checks the recovery key, requires a pending secret, checks `code` against it with `consumeTotp` semantics (`last_totp_step` updated), and validates the new prekey and list (`version = stored + 1`, `deviceIds` exactly `[newDeviceId]`) and the backup (`backupBaseVersion` must equal the stored version). In one transaction it: sets `salt`, the verifier columns, `totp_secret_enc = pending`, `pending_totp_secret_enc = NULL`, deletes **every** device row (cascading prekeys), calls `createDevice` (new id from `next_device_id`, never reused), stores the list and the backup (version + 1). Any failure leaves the old password, TOTP and devices intact.

- [ ] **Step 1: Write the failing tests**
  - Full flow: Alice signs up and logs in on a second device; she then runs start with her `recoveryAuthKey`: `200` with a new TOTP secret different from the old one, the backup she uploaded and versions. She decrypts the backup with `backupKey`, signs a list `version = deviceListVersion + 1` with the new device id (`3`: ids 1 and 2 were used, never reused), and calls finish with a new password. Result: `200 { deviceId: 3 }`.
  - Afterwards: the old password does not log in; the new password with the **new** TOTP secret does; the old TOTP secret does not; both old tokens get `401`; the device list in `GET /v1/devices` is `[3]` at the new version; the old recovery code still passes `start` (it remains valid).
  - Wrong recovery key, unknown username, pending username and deleted username all give the same `401` body; each counts toward the limiters, and ten failures give `429` even for the right key.
  - `finish` with a wrong code, a list at the wrong version, a list not containing exactly the new device, a bad signature, or a stale `backupBaseVersion` fails and changes nothing: the old password still logs in and the old tokens still work, and `pending_totp_secret_enc` is still set (a retry with fixed input then succeeds).
  - `start` called twice overwrites the pending secret: the first secret's code is rejected by `finish`.
  - `finish` without a prior `start` gives `401 invalid_credentials`.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test recovery`). Expected: FAIL.

- [ ] **Step 3: Implement** `routes/recovery.ts`.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): recovery-code reset of password and authenticator"
  ```

---

### Task 15: Account deletion

**Files:**
- Modify: `apps/server/src/routes/account.ts`
- Test: `apps/server/test/delete-account.test.ts`

**Interfaces:**
- Produces: `DELETE /v1/account` (`schemas.deleteAccount`, behind `requireDevice`) → `204`. Needs `authKey` and a fresh TOTP `code` (`consumeTotp`); any failure is `401 invalid_credentials` and counts against the limiters. One transaction inserts `(retiredNameHmac(keys, username), now)` into `retired_usernames` and deletes the account row (cascading devices and prekeys).

- [ ] **Step 1: Write the failing tests**
  - Success path (advance the clock past the sign-up step first): `204`; no row for the account in `accounts`, `devices` or `one_time_prekeys` (count queries by account id); a `retired_usernames` row exists whose `name_hmac` equals `retiredNameHmac(...)` and no column anywhere contains the plaintext username (search every text/bytea column of every table for the username bytes).
  - Afterwards: every token of the account gets `401`; `/v1/auth/salt` returns the fake salt; login, recovery start and sign-up for that name give `401`, `401` and `409 username_unavailable`, and the sign-up `409` body is identical to the "taken" body.
  - Wrong `authKey`, wrong code and a replayed code (same step as the last use) leave everything intact and give `401`.
  - Only the caller's account is deleted: Bob's account and his device `1` survive Alice's deletion.

- [ ] **Step 2: Run to verify failure** (`pnpm --filter @orbit/server test delete-account`). Expected: FAIL.

- [ ] **Step 3: Implement** the route.

- [ ] **Step 4: Run tests.** Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server
  git commit -m "feat(server): account deletion with permanent username retirement"
  ```

---

### Task 16: Hardening tests, end-to-end scenario, protocol documentation

**Files:**
- Create: `apps/server/test/{hardening,scenario}.test.ts`
- Modify: `docs/protocol.md` (new section 8), `README.md`

**Interfaces:**
- Consumes: every route and fixture from Tasks 9–15.

- [ ] **Step 1: Write the tests**
  - (Review Focus 4) **Garbage never gives a 500.** A table-driven test sends to each of the 18 routes (`GET /v1/signup/challenge`, `POST /v1/accounts`, `/v1/accounts/confirm`, `/v1/auth/salt`, `/v1/login`, `GET /v1/devices`, `DELETE /v1/devices/:id`, `PUT /v1/device-list`, `PUT /v1/keys`, `GET /v1/keys/count`, `PUT /v1/backup`, `GET /v1/backup`, `PUT /v1/password`, `PUT /v1/recovery`, `POST /v1/recovery/start`, `/v1/recovery/finish`, `DELETE /v1/account`, plus `GET /v1/health`) each of: an empty body, `null`, `[]`, `"x"`, invalid JSON, a body with `content-type: text/plain`, a body with every field replaced by `""`, by a 5 000-character string, by a base64 string with padding, by a standard-base64 string with `+/`, by `-1`, by `1e99` and by a 20 000-element array. Assertion for every request: status is one of `400, 401, 404, 413, 429` and never `>= 500`, and the response body is `{error: <known ErrorCode>}`.
  - **Enumeration equivalence.** For `/v1/login`, `/v1/recovery/start`, `/v1/accounts/confirm` and `/v1/auth/salt`: responses (status, body and the set of response header names excluding `date` and `content-length`) for unknown, pending, deleted, wrong-credential cases are deep-equal (for `salt`: equal shape and length). Sign-up's taken, pending and retired cases are deep-equal.
  - **Log scan over a whole life.** With a captured log stream and requests from `198.51.100.9`: sign up, log in, change the password, upload a backup, reset via recovery and delete the account; the log output contains none of the username, the IP, any token, any `authKey` encoding or the TOTP secret.
  - **Scenario (`scenario.test.ts`)**: Alice and Bob sign up; Alice logs in on a phone, links it by publishing a list `[1,2]`, uploads prekeys for device 2, publishes backup updates; her phone is removed (`DELETE /v1/devices/2` then a list `[1]`); she changes her password; she regenerates the recovery code and then recovers with the new one; she deletes her account. Bob is unaffected throughout, and no step produces a `5xx`.
  - **Production wiring:** one test builds the app with the real `createPoolHasher({workers: 2, queueMax: 8})` (ops 1, 8 MiB) and completes a sign-up and login through it.

- [ ] **Step 2: Run to verify failure or pass.** Run: `pnpm --filter @orbit/server test hardening scenario`. Expected: some FAIL where a route lets garbage through; fix those routes (schema tightening or `ApiError` mapping), not the tests.

- [ ] **Step 3: Document the HTTP layer.** `docs/protocol.md` gets a section "8. HTTP API (plan 02)": the route table (method, path, auth, request, response, errors), the error-code table from the design §5.10, the sign-up challenge byte layout, the login and recovery sequences, the server subkey labels, and a "Known limitations (plan 02)" list: per-account lockout can be used to lock out login; no master-key rotation; tokens never expire; TOTP step monotonicity rejects a second login in the same step; the username counter map evicts oldest keys under flood. `README.md` gets the server run instructions (`pnpm --filter @orbit/server start`, required environment variables).

- [ ] **Step 4: Run everything**
  - Run: `pnpm typecheck && pnpm test`
  - Expected: all packages PASS, no type errors.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/server docs README.md
  git commit -m "test(server): hardening, end-to-end scenario; docs: HTTP API reference"
  ```
