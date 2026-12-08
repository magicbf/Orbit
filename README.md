# Orbit

Orbit is an end-to-end encrypted messenger. The cryptographic core is a pure TypeScript library built on libsodium, developed in a pnpm monorepo.

## Layout

- `packages/crypto` - `@orbit/crypto`, the crypto library (primitives, X3DH, Double Ratchet, ...)
- `packages/protocol` - `@orbit/protocol`, the shared HTTP contract (wire types, limits, error codes, JSON schemas)
- `apps/server` - the Orbit server (accounts, sessions, key directory; added later)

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

Licensed under AGPL-3.0-only.
