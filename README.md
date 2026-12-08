# Orbit

Orbit is an end-to-end encrypted messenger. The cryptographic core is a pure TypeScript library built on libsodium, developed in a pnpm monorepo.

## Layout

- `packages/crypto` - `@orbit/crypto`, the crypto library (primitives, X3DH, Double Ratchet, ...)
- `packages/protocol` - `@orbit/protocol`, the shared HTTP contract (wire types, limits, error codes, JSON schemas)
- `apps/server` - `@orbit/server`, the Orbit server (accounts, two-step login, devices, keys, backup, recovery)

## Getting started

```
pnpm install && pnpm test
```

## Dev database

The server tests need a running Postgres 16. Start it:

```
pg_ctlcluster 16 main start
```

Create the test role (an "already exists" error is fine):

```
su postgres -c "psql -c \"CREATE ROLE orbit_test LOGIN CREATEDB PASSWORD 'orbit_test'\""
```

Point the tests at it:

```
export TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres
```

Database tests never skip: with `TEST_DATABASE_URL` unset they fail with a clear message. Each test creates and drops its own `orbit_test_*` database.

## Running the server

The server needs Node 22 and a Postgres 16 database it may create tables in. It applies its migrations itself,
at startup, under an advisory lock, so several instances can start at once. There is no separate migration command.

```
export DATABASE_URL=postgres://orbit:secret@127.0.0.1:5432/orbit
export ORBIT_MASTER_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
pnpm --filter @orbit/server start
```

`start` runs `tsx src/main.ts` and listens on `0.0.0.0:$PORT`. SIGINT and SIGTERM stop it cleanly. Logs go to stdout
as one JSON line per request, with no address, username, token or body. The HTTP API is in
[docs/protocol.md](docs/protocol.md) section 8.

Keep `ORBIT_MASTER_KEY` safe and never change it: stored authenticator secrets are encrypted under a key derived from
it, and it also derives the fake salts and the retired-username hashes. It has no rotation. The server will not start
without it.

If the server is ever compiled to `dist`, `src/hasher-worker.mjs` must be copied next to the compiled `hasher.js`,
because the password-hashing worker threads load it by that relative path.

### Environment variables

| Variable | Required | Format and default |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://` or `postgresql://` URL |
| `ORBIT_MASTER_KEY` | yes | 32 random bytes as base64url (43 characters, no padding) |
| `PORT` | no | 1 to 65535, default `8080` |
| `ORBIT_CORS_ORIGINS` | no | comma-separated origins, default none |
| `ORBIT_TRUST_PROXY` | no | `1` or `true` to take the client address from `X-Forwarded-For` (leftmost entry); anything else is off. Only behind a proxy that overwrites that header. |
| `ORBIT_POW_DIFFICULTY_BITS` | no | sign-up proof of work, 0 to 256, default `20` |
| `ORBIT_POW_TTL_MS` | no | sign-up challenge lifetime, default `300000` |
| `ORBIT_PENDING_TTL_MS` | no | how long an unconfirmed sign-up holds its name, default `3600000` |
| `ORBIT_LIMIT_SIGNUP_PER_HOUR` | no | sign-ups per IP prefix per hour, default `5` |
| `ORBIT_LIMIT_FAILURES_PER_USERNAME_PER_HOUR` | no | failed attempts per username per rolling hour, default `10` |
| `ORBIT_LIMIT_FAILURES_PER_IP_PER_HOUR` | no | failed attempts per IP prefix per rolling hour, default `30` |
| `ORBIT_LIMIT_SALT_PER_IP_PER_MINUTE` | no | salt lookups per IP prefix per minute, default `60` |
| `ORBIT_HASH_OPS` | no | server-side Argon2id passes for new password verifiers, 1 to 1000, default `2` |
| `ORBIT_HASH_MEM_BYTES` | no | server-side Argon2id memory in bytes, 8192 to 2147483647, default `19922944` |
| `ORBIT_HASH_WORKERS` | no | hashing worker threads, 1 to 256, default `min(4, CPU count)` |
| `ORBIT_HASH_QUEUE_MAX` | no | hashing jobs that may wait, default `64`; more get `503 busy` |

The numeric limits are integers from 1 (0 for the proof-of-work bits) up to 2147483647 unless stated otherwise. A
missing or malformed value stops the server at startup with a message that never contains the value.

Licensed under AGPL-3.0-only.
