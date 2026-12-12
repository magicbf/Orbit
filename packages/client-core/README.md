# @orbit/client-core

The headless client of Orbit, an end-to-end encrypted messenger. It signs a user up, logs them in, keeps their keys
and sends and receives one-to-one text messages through an Orbit server. It has no UI and no platform code: the app
supplies a `Store` (where state lives) and a `Transport` (how to reach the server), and everything else, including
keeping messages from being lost or duplicated across crashes, lost connections and device-list changes, is done here.
Those guarantees have documented limits (protocol section 10.9): envelopes held beyond the per-contact cap are dropped,
a `seen` marker expires after 30 days, and events are not replayed after a crash.

It builds on `@orbit/crypto` (the cryptography) and `@orbit/protocol` (the wire types). The rules it follows are in
[docs/protocol.md](../../docs/protocol.md) section 10; the server API is sections 8 and 9. `src/` uses only standard
platform APIs (`fetch`, `WebSocket`, timers) and no `node:*` module, so it runs in browsers and Node 22.

## Usage

```ts
import { createClient, createFetchTransport, MemoryStore } from '@orbit/client-core';

const client = createClient({
  store: new MemoryStore(), // tests and examples only; real apps pass an encrypted adapter (see "Store")
  transport: createFetchTransport('https://orbit.example.com'),
});
await client.init(); // loads libsodium and the stored state; makes no request

// Sign-up takes two calls: the authenticator code comes in between.
const { recoveryCode, totp } = await client.account.signUpBegin({ username: 'alice', password });
// Show recoveryCode once (it is never stored) and totp.otpauthUri to the user, then ask for the 6-digit code.
await client.account.signUpConfirm({ password, code });

client.on('message', ({ message }) => console.log(message.conversation, message.body));
client.on('sent', ({ id, status, reason }) => console.log(id, status, reason));
client.on('identityChanged', ({ username }) => askTheUser(username));

await client.start(); // connects, delivers the outbox, reconnects with backoff until stop()
const { id } = await client.send('bob', 'hello'); // returns once saved locally as queued
const history = await client.messages('bob', { limit: 50 });
await client.stop();
```

Later runs: `init()`, then `start()` (an already signed-in account needs no login). After `logout`, or on a device
that still holds the identity, `client.account.login({ username, password, code })` signs in again. A brand-new device
that logs in is `awaiting_identity`: it gets the identity from another device (`link.request()`, approved there with
`devices.approveLink(code)`, then `link.poll()`) or from the recovery code (`account.restore`). A user who lost the
password or authenticator uses `account.recoverBegin` then `account.recoverFinish` (protocol section 10.7).

### API

| Call | What it does |
|---|---|
| `createClient({ store, transport, clock? })` | A client. `clock` is `{ now(), setTimeout(fn, ms) }`, default the system clock. |
| `init()` | Loads libsodium and checks the stored state. No network. |
| `account.signUpBegin / signUpConfirm / login / logout({ wipe? }) / status()` | Account lifecycle. `logout` removes the token, device id, sessions and prekeys and keeps identity, contacts and history; `wipe: true` removes everything and, if the server could not be reached, does not remember to revoke the device (it stays live on the server). `logout` resolves `{ server }`: `true` when the device is gone on the server, `false` when the server was not reached (the local sign-out or wipe happened anyway). `login` on a device without the identity signs in as `awaiting_identity`. `status()` gives `signed_out`, `pending_signup`, `awaiting_identity` or `signed_in`. |
| `account.restore({ recoveryCode })` | Awaiting state: restores the identity, contacts and backup key from the backup with the recovery code (`invalid_recovery_code` if it does not open). |
| `account.recoverBegin({ username, recoveryCode })` / `account.recoverFinish({ password, code })` | Recovery when the password or authenticator is lost: begin returns a new authenticator secret, finish sets the new password and signs every other device out. |
| `account.newRecoveryCode({ password })` / `account.enableBackup({ recoveryCode })` / `account.backupState()` | Replace the recovery code (returned once; the new backup key goes to the other devices), keep the backup key of a code on this device, and tell whether the backup is `on` or `off` (`no_key`, `key_outdated`). |
| `link.request() / poll() / cancel()` | New device: request a link code (shown `XXXX-XXXX-XXXX`, memory only), poll for the approver's bundle, forget the code. |
| `start()` / `stop()` | Run and stop the connection, the outbox and the prekey upkeep. `stop()` is idempotent and waits for work in progress. `start()` rejects with `not_signed_in` without an account. |
| `send(username, text)` | Queues a text (1 to 8 000 UTF-16 units) and returns `{ id }`. Delivery is in the background. |
| `retry(id)` / `discard(id)` | Put a `failed` message back to `queued`; delete a `queued` or `failed` message. |
| `conversations()` / `messages(username, { before?, limit? })` | Local history. `before` is a message `cursor`; `limit` is 1 to 500 (default 50). |
| `identity.status(username)` / `identity.accept(username, { expectedKey? })` / `identity.reject(username)` | Identity pinning: see "Identity changes". |
| `devices.list() / publishList(ids) / remove(id)` | Device-list operations. |
| `devices.approveLink(code)` | Approver side of linking: sends the identity, backup key and pinned contacts to the new device that shows `code`. |
| `on(event, fn)` | Subscribes; returns an unsubscribe function. |

Usernames are normalised to lowercase. A `message` is `{ id, conversation, direction: 'in' | 'out', body, at, cursor,
status: 'received' | 'queued' | 'sent' | 'failed', reason? }`.

### Identity changes

The first key seen for a contact is pinned. If it later differs (from a bundle or from an incoming message), the contact
becomes `changed`, `identityChanged` fires, sends to that user wait (`queued`, reason `identity_changed`) and incoming
messages from the new key are held, not shown. Show the user `identity.status(username)` and then call `identity.accept`
(pin the new key, store the held messages, let queued messages go) or `identity.reject` (drop the held messages, fail the
queued ones). Pass the `newIdentityKey` you showed as `accept(username, { expectedKey })`: anyone can claim a username,
so another key can replace the one on offer before the user decides (`identityChanged` fires again), and an accept
whose `expectedKey` no longer matches is refused with `invalid_state` instead of pinning a key the user never saw. The first message from a stranger pins whatever key it carries; there is no out-of-band verification in this
plan (protocol section 10.4).

## Store

```ts
interface Store {
  get(key: string): Promise<string | undefined>;
  list(prefix: string): Promise<{ key: string; value: string }[]>; // ascending key order
  batch(ops: ({ type: 'put'; key: string; value: string } | { type: 'del'; key: string })[]): Promise<void>;
}
```

- `batch` must be **atomic and durable when it resolves**: after a crash either every operation is visible or none is.
  The no-loss and no-duplicate guarantees rest on this. Reject the promise if the write failed.
- `list` returns every entry whose key starts with `prefix`, in ascending key order (`''` lists everything).
- Values are JSON strings. The store holds the identity private key, the access token, session and prekey private keys
  and the message texts in the clear, so **adapters must encrypt at rest** (web: a non-extractable WebCrypto key over
  IndexedDB; mobile: SQLCipher with the key in the platform keystore). Key names contain usernames; treat them as
  sensitive as well.
- `MemoryStore` is the in-memory implementation for tests and examples. The key namespaces are listed in protocol
  section 10.8.

## Transport

```ts
interface Transport {
  request(req: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; token?: string; body?: unknown }):
    Promise<{ status: number; body: unknown; retryAfterSeconds?: number }>;
  connect(handlers: { open(): void; frame(text: string): void; close(code: number, reason: string): void; error(): void }):
    { send(text: string): void; close(code?: number): void };
}
```

- `request` rejects only for a network failure (no response). Every HTTP response, 4xx and 5xx included, resolves.
  `body` is the parsed JSON, or `undefined` when empty or not JSON; `retryAfterSeconds` is the `Retry-After` header.
  `token`, when given, is sent as `Authorization: Bearer <token>`.
- `connect` opens the WebSocket of the relay (`/v1/messages/ws`). It takes no token: the client sends the auth frame
  itself when `open` fires. Text frames go to `frame`; `close` receives the close code.
- `createFetchTransport(baseUrl, { fetch?, WebSocket?, requestTimeoutMs? })` implements both over the global `fetch`
  and `WebSocket` (browsers and Node 22). The request timeout defaults to 30 s.

## Events

| Event | Payload | When |
|---|---|---|
| `message` | `{ message }` | An incoming message, or a sync copy of a message sent from another device of the account, is stored. |
| `sent` | `{ id, conversation, status, reason? }` | An outgoing message changes status (`queued`, `sent`, `failed`) or its queued reason. |
| `connection` | `{ state }` | `connecting`, `online` (the server sent `ready`) or `offline`. |
| `identityChanged` | `{ username }` | A contact's key changed, or the new key on offer was replaced by yet another one (each time `identity.status(username).newIdentityKey` takes a new value). |
| `undecryptable` | `{ reason }` | An envelope was dropped: `unreadable` or `unsupported` (unknown content version or kind). |
| `signedOut` | `{}` | The server revoked this device's token (4001 or a `401`; a 4002 is checked with a request first, since it also answers a late auth frame); the local session was removed. |
| `replaced` | `{}` | Another instance of this device connected (4000); this client stopped. |
| `rateLimited` | `{ retryAfterSeconds }` | The server answered `429` with a wait. |

Events are notifications, not a log: after a crash between storing a message and acknowledging it they are not
replayed. Read `conversations()` and `messages()` at startup. A handler that throws does not affect the client.

## Errors

Calls reject with `OrbitError`, whose `code` is stable and whose `message` equals the code. It never contains keys,
tokens, passwords, usernames or message text. `retryAfterSeconds` is set when the server sent one.

| Code | Meaning |
|---|---|
| The server's codes | `invalid_request`, `invalid_credentials`, `invalid_pow`, `username_unavailable`, `version_conflict`, `stale_device_list`, `duplicate_prekey`, `too_many_devices`, `unknown_device`, `bad_signature`, `too_large`, `rate_limited`, `not_found`, `queue_full`, `busy`, `internal` (protocol section 8.3) pass through. `invalid_request` is also raised locally for a bad username, text, id or argument. |
| `network` | No response was received. |
| `bad_response` | The server's answer was malformed, did not verify, or was inconsistent (including a device list or bundle that fails verification). |
| `not_signed_in` | The call needs a signed-in account. |
| `identity_required` | `recoverBegin` on a store that holds another account. |
| `invalid_recovery_code`, `link_not_found` | The recovery code is malformed or does not open the backup; no open link request matches the code (or several do). |
| `unknown_recipient` | The recipient does not exist. In this plan it is a `reason` on a failed message and a failure of the bundle fetch, not something `send()` throws. |
| `invalid_state` | The call does not fit the current state: `retry` on a message that is not `failed`, `discard` of a `sent` message, `accept` for an unknown contact, a `trusted` one with nothing held (an interrupted accept is resumed instead) or an `expectedKey` that is not the key on offer, `reject` for a contact that is not `changed`, `signUpBegin` over an existing account, or a stored record that does not parse. |
| `identity_changed`, `cancelled` | Reserved in the code list. In this plan `identity_changed` appears only as a message `reason`, and `cancelled` is not raised. |

Outgoing message `reason` values: `network`, `server`, `busy`, `rate_limited`, `queue_full`, `stale_device_list`,
`no_devices`, `identity_changed` (queued), and `unknown_recipient`, `rejected`, `identity_changed` (failed). The
timings are in protocol section 10.5.

## Tests

The tests run the client against the real server (`apps/server`, on an ephemeral port) and a real Postgres, with two or
three clients, each on its own `MemoryStore`. Postgres 16 must be running and `TEST_DATABASE_URL` must point at it; with
it unset the tests fail with a clear message (see the root README for starting Postgres and creating the role):

```
export TEST_DATABASE_URL=postgres://orbit_test:orbit_test@127.0.0.1:5432/postgres
pnpm --filter @orbit/client-core test        # vitest run
pnpm --filter @orbit/client-core typecheck   # src and test projects
```

Besides the unit tests there are a crash matrix (a store wrapper that stops at a chosen operation), a hostile-server
suite, a three-client scenario, a log scan that finds no username, token, key or plaintext, and a platform-rules test
that fails if `src/` uses `node:`, `Buffer`, `process.`, `console.` or `require(`.

Licensed under AGPL-3.0-only.
