<p align="center">
  <img src="docs/assets/readme-hero.svg" alt="Orbit — end-to-end encrypted messaging. No phone number, no email, just a username." width="100%">
</p>

# Orbit

Orbit is an end-to-end encrypted messenger. The cryptographic core is a pure TypeScript library built on libsodium, developed in a pnpm monorepo.

<p align="center">
  <img src="docs/assets/readme-features.svg" alt="Private by design, sealed sender, verified contacts, clean photos" width="100%">
</p>

<p align="center">
  <img src="docs/assets/readme-app.svg" alt="The Orbit web app: a chat with a photo, a Read tick, a verified contact and the privacy switches" width="100%">
</p>

## Layout

- `packages/crypto` - `@orbit/crypto`, the crypto library (primitives, X3DH, Double Ratchet, ...)
- `packages/protocol` - `@orbit/protocol`, the shared HTTP contract (wire types, limits, error codes, JSON schemas)
- `packages/client-core` - `@orbit/client-core`, the headless client (accounts, keys, 1:1 messaging, outbox, identity pinning); see its [README](packages/client-core/README.md)
- `apps/server` - `@orbit/server`, the Orbit server (accounts, two-step login, devices, keys, backup, recovery)
- `apps/web` - `@orbit/web`, the browser client (React, Vite, installable PWA) on top of `@orbit/client-core`, with sign-up, device linking and account recovery; its Playwright end-to-end tests (`pnpm --filter @orbit/web e2e`) need Postgres with `TEST_DATABASE_URL` set (see Dev database) and a Chromium installed for Playwright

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

## Web end-to-end tests

The Playwright tests of `apps/web` run in Chromium against a real server. They need the Postgres of "Dev database"
with `TEST_DATABASE_URL` exported, and the Chromium of Playwright 1.63.0 (set `PLAYWRIGHT_CHROMIUM_PATH` to use another
Chromium binary). The storage contract (`e2e/idb-store.spec.ts`) is also listed for the `firefox` and `webkit`
projects, which skip it when their Playwright browser is not installed. Engines tested so far: Chromium only; Firefox
and WebKit are not installed in the development container and have not been run.

```
export TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres
pnpm --filter @orbit/web e2e
```

The run starts everything itself: the Vite dev server on port 5173 (dev-only spike pages under `apps/web/spike`), a
production build served by `vite preview` on port 4173 (built with `VITE_ORBIT_API=http://127.0.0.1:8787`), and, inside
the single Playwright worker, the Orbit server on `127.0.0.1:8787` with its own `orbit_test_*` database and a fake
clock. Those three ports must be free.

## Putting Orbit online

To run Orbit on your own hosting (one Docker container plus a PostgreSQL database), follow [docs/deploy.md](docs/deploy.md).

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
| `ORBIT_WEB_DIR` | no | folder of the built web app (`apps/web/dist`); when set, the server also serves the app, with its security headers, on every path outside `/v1/` |
| `ORBIT_TRUST_PROXY` | no | unset, `0` or `false`: off, the client address is the socket address. `1` to `8`: the number of reverse proxies in front of the server that append to `X-Forwarded-For`; the client address is the entry that many hops from the right. Anything else (`true` included) stops the server. |
| `ORBIT_POW_DIFFICULTY_BITS` | no | sign-up proof of work, 0 to 256, default `20` |
| `ORBIT_POW_TTL_MS` | no | sign-up challenge lifetime, default `300000` |
| `ORBIT_PENDING_TTL_MS` | no | how long an unconfirmed sign-up holds its name, default `3600000` |
| `ORBIT_LIMIT_SIGNUP_PER_HOUR` | no | sign-ups per IP prefix per hour, default `5` |
| `ORBIT_LIMIT_FAILURES_PER_USERNAME_PER_HOUR` | no | failed attempts per username per rolling hour, default `10` |
| `ORBIT_LIMIT_FAILURES_PER_IP_PER_HOUR` | no | failed attempts per IP prefix per rolling hour, default `30` |
| `ORBIT_LIMIT_SALT_PER_IP_PER_MINUTE` | no | salt lookups per IP prefix per minute, default `60` |
| `ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR` | no | prekey bundle fetches per caller account per hour, default `60` |
| `ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR` | no | distinct usernames one account may fetch bundles for per hour, default `30` |
| `ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR` | no | bundle fetches per IP prefix per hour, default `300` |
| `ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE` | no | message sends per sender account per minute, default `120` |
| `ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR` | no | distinct recipient usernames per sender account per hour, default `50` |
| `ORBIT_BLOB_STORE` | no | where photo blobs are kept: `disk` (default) or `s3` |
| `ORBIT_BLOB_DIR` | with `disk` | directory for blob files |
| `ORBIT_S3_ENDPOINT`, `ORBIT_S3_BUCKET`, `ORBIT_S3_ACCESS_KEY_ID`, `ORBIT_S3_SECRET_ACCESS_KEY` | with `s3` | S3-compatible store (path-style URLs) |
| `ORBIT_S3_REGION` | no | signing region, default `us-east-1` |
| `ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR` | no | blob uploads per account per hour, default `60` |
| `ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY` | no | blob bytes per account per day, default `524288000` |
| `ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR` | no | blob downloads per IP prefix per hour, default `2000` |
| `ORBIT_QUEUE_MAX_PER_DEVICE` | no | envelopes queued for one device; a send that would exceed it gets `429 queue_full`, default `5000` |
| `ORBIT_WS_ACK_WINDOW` | no | unacknowledged envelopes in flight per WebSocket, 1 to 1000, default `100` |
| `ORBIT_WS_AUTH_TIMEOUT_MS` | no | time a WebSocket has to send its auth frame, default `5000` |
| `ORBIT_WS_PING_INTERVAL_MS` | no | WebSocket ping interval, default `30000`; a socket that misses one pong is closed |
| `ORBIT_HASH_OPS` | no | server-side Argon2id passes for new password verifiers, 1 to 1000, default `2` |
| `ORBIT_HASH_MEM_BYTES` | no | server-side Argon2id memory in bytes, 8192 to 2147483647, default `19922944` |
| `ORBIT_HASH_WORKERS` | no | hashing worker threads, 1 to 256, default the available parallelism capped at 4 (at least 1) |
| `ORBIT_HASH_QUEUE_MAX` | no | hashing jobs that may wait, default `64`; more get `503 busy` |

Behind reverse proxies, set `ORBIT_TRUST_PROXY` to N, the number of proxies in front of the server that append to
`X-Forwarded-For`. The proxy nearest the client must overwrite or append to the header (never pass a client's value
on unchanged as its own), and the server must be reachable only through the proxies: it uses the entry N hops from
the right, so a client can still put anything to the left of it, and a client that reaches the server directly could
supply all N entries. A wrong N makes the per-IP limits key on a proxy (too low) or on a value the client chose (too
high).

The numeric limits are integers from 1 (0 for the proof-of-work bits) up to 2147483647 unless stated otherwise. A
missing or malformed value stops the server at startup with a message that never contains the value.

Licensed under AGPL-3.0-only.
