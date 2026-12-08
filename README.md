# Orbit

Orbit is an end-to-end encrypted messenger. The cryptographic core is a pure TypeScript library built on libsodium, developed in a pnpm monorepo.

## Layout

- `packages/crypto` - `@orbit/crypto`, the crypto library (primitives, X3DH, Double Ratchet, ...)
- `apps/` - applications (added later)

## Getting started

```
pnpm install && pnpm test
```

Licensed under AGPL-3.0-only.
