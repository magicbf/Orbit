# Orbit plan 07: sealed sender, message requests and safety codes

Status: design, 2026-12-12. Parent spec: `2026-12-08-orbit-design.md` (§5.3 sign-up abuse, §5.6 relay, sealed sender,
contacts and profile keys, §4 safety codes). Builds on plans 02–06 as merged in magicbf/Orbit#3.

## 1. Intent

The owner ranked this the biggest remaining security gap in the client. Three things are wrong today:

1. **The server learns every sender.** `POST /v1/messages/<username>` needs the sender's device token, so the server
   sees who writes to whom, and its limiters key on the sender (`docs/protocol.md` §9.10 item 1).
2. **Strangers are trusted on first use.** A first message from an unknown name pins whatever key it presents, and
   the claimed sender name inside a sealed envelope is not authenticated (`docs/protocol.md` §10.4, "The stranger
   limitation"). Anyone can claim to be anyone to someone who has never talked to them.
3. **There is no way to verify a contact.** The crypto layer already computes safety numbers and a QR payload
   (`@orbit/crypto` `safety.ts`), but no client uses them, so nothing can catch a server that serves a false key.

Success: a contact's messages reach you without the server learning who sent them; a stranger's first message waits
in Requests, checked against the server's record of that name, until you accept, delete or block it; and you can
compare a safety code with a contact and mark them verified.

## 2. Goals

- Sealed sender for contacts: sends and bundle fetches between contacts carry the recipient's delivery token and no
  sender credentials.
- A first-contact path for strangers: the existing authenticated send, kept, rate limited, landing in the recipient's
  Requests.
- Profile keys: every account has one; contacts hold it; accepting a request shares it back; blocking rotates it and
  re-sends the new key to every remaining contact.
- Message requests in client-core and the web app: list, accept, delete, block, with the sender checked before a
  request is shown.
- Safety codes in the web app: show the 60-digit code and its QR, mark verified by comparing numbers, unverify,
  and clear verification when a verified contact's key is accepted as changed.
- Decisions sync across the account's own devices and survive a restore (backup v2 gains the new contact fields).

## 3. Non-goals

- **Scanning QR codes.** Owner's decision: the web compares numbers only. The QR is shown for the phone apps later;
  no decoder, no camera access.
- **Profiles** (display name, avatar). The profile key exists for the delivery token only; no profile box is uploaded
  or shown in this plan.
- Groups, read receipts, typing indicators, attachments, push (plans 08, 09 and later).
- Sender certificates (approach 3, below).
- Hiding the sender of first-contact sends from the server. A stranger's first messages are authenticated by design.
- Hiding senders from network-level correlation. Sealed sender removes the sender's credentials from the request and
  from anything stored; the server still sees the client address and timing, and a sync leg (an authenticated send of
  the copy to the sender's own other devices, sent right after the main send from the same address) lets an observing
  server link a sealed send to the sender's account and the sending device. Parent spec: no IP logs; batching or jitter
  is not in this plan. `protocol.md` lists it as a known limitation (my call).

## 4. Anti-goals

- The server must not learn the sender of a sealed send, whom anyone blocked, which requests were accepted or
  deleted, or who is verified.
- A request must never be shown under a name whose key the client has not checked against the server's signed device
  list for that name.
- A blocked person's messages must never reach the screen, the store or a notification.
- Nothing here may weaken the plan 05/06 global constraints (no secrets in URLs, storage outside the encrypted store,
  logs or errors; no `console.*`; no third-party code; crypto only from `@orbit/crypto`).

## 5. Approaches considered (checking a stranger's claimed name)

The sender name inside a sealed envelope is not authenticated; for a pinned contact a forged name fails to decrypt,
but a stranger has no pin.

1. **Look up the sender when a request arrives (chosen by the owner).** A new route returns a user's identity key and
   signed device list without consuming one-time prekeys. The recipient verifies the list, checks the claimed device
   is in it, and accepts the request only if the inner session decrypt succeeded under that key. Reuses the existing
   list checks, stores nothing new on the server, costs one request per new request. The lookup tells the server the
   recipient is interested in that name, which it already knows from the authenticated first-contact send.
2. **Server stamps the sender on first-contact envelopes.** No extra request, but the server stores sender-recipient
   pairs until delivery (up to 30 days), where today it stores no senders.
3. **Sender certificates (Signal).** Strongest and general, but adds a server signing key to rotate and certificate
   renewal on every client, mostly duplicating what pins already give for contacts.

All three trust the server on first contact; safety codes are what catch a lying server.

## 6. Design

### 6.1 Delivery tokens on the server

- Each account has at most one registered delivery token. The server stores `SHA-256(token)` (32 bytes), never the
  token. Migration `0004_sealed.sql` adds the column, nullable.
- `PUT /v1/account/delivery-token` (device token required) sets it: body `{ token: base64url(16 bytes) }`. Replacing it
  invalidates the old one at once. Rate limited per account (my call: 10 an hour).
- The token is derived by the client: `deriveDeliveryToken(profileKey)` (`@orbit/crypto`, already exists).
- Deleting the account or a recovery reset (R1/R2, plan 06) clears the stored hash; the client registers a fresh one
  after it has a profile key again.

### 6.2 Sealed routes (no sender credentials)

The token travels in a header, `Orbit-Delivery-Token: <base64url>`, never in the URL. Both routes refuse a request
that also carries an `Authorization` header (so a client bug cannot link the two), and compare the token's hash in
constant time.

- `POST /v1/sealed/messages/<username>`: same body, device-list version check, `409 stale_device_list`, envelope
  limits and queue bound as the authenticated send (§9 of `protocol.md`).
- `GET /v1/sealed/bundles/<username>`: same answer as `GET /v1/bundles/<username>`, consuming one-time prekeys the
  same way.
- A wrong or missing token, an unknown username and an account without a token all answer the same `401
  bad_delivery_token` (my call: one answer, so the route does not reveal which names exist or have tokens).
- Limits cannot key on a sender. They key on the client address prefix, derived exactly as the existing limiters do
  (`protocol.md` §8.1 client address, `ORBIT_TRUST_PROXY`) and on the recipient
  account: my calls, configurable like the existing ones: per IP prefix 600 sends and 120 bundle fetches an hour; per
  recipient 1 000 sealed sends an hour (the queue bound stays the backstop). A wrong token counts against the IP
  prefix at 10× weight.
- Logs follow §9.9: fixed messages, no names, tokens or addresses.

### 6.3 First-contact path

- `POST /v1/messages/<username>` and `GET /v1/bundles/<username>` stay as they are (authenticated). Clients use them
  only for a recipient whose profile key they do not hold. The server cannot tell first contact from any other
  authenticated send and does not try.
- New per-sender limit on authenticated sends: distinct recipients per day (my call: 20, `ORBIT_LIMIT_SEND_TARGETS_PER_ACCOUNT_PER_DAY`),
  on top of the existing hourly limits. This is the "rate-limited first contact" of the parent spec.

### 6.4 Identity lookup

- `GET /v1/identity/<username>` (device token required): `{ identityKey, deviceList }`, the same signed list a bundle
  carries, without prekeys and without consuming any. `404` for an unknown name. Limited per account like bundles
  (my call: shares the bundle limiter's buckets, so it cannot be used to enumerate faster than bundles).
- The client verifies it exactly like a bundle's list (§10.3 steps 1–2 of `protocol.md`).

### 6.5 Profile keys and contacts (client-core)

- On first `start()` after this plan, or after sign-up, login or restore without one, the client generates a
  profile key, stores it (encrypted store), registers its token (§6.1) and puts the key in the backup. A device that is
  linked does not generate one: the link payload carries the approver's profile key (when the approver has registered
  one and no rotation is pending) and the new device stores it without registering or sharing it again. Two existing
  devices that upgrade at the same time may each register their own key; the last registration wins and the contacts
  that hold the other key fall back to the authenticated route once (accepted: nothing is deployed).
- New inner content kind, `profile_key` (protocol `MessageContent` gains `ProfileKeyContent { kind, profileKey }`).
  It is sent:
  - with the first message to anyone you start a chat with (that person becomes your contact: parent spec);
  - to the sender when you accept their request;
  - to every contact after a rotation (§6.7);
  - to existing pinned contacts once, on the first `start()` after upgrade (my call: no data migration, the client
    treats every existing pinned contact as accepted and shares its key).
- The first send to a non-contact is two outbox entries on the authenticated route, queued together: a `profile_key`
  envelope, then the text. Until the recipient accepts, our sends stay authenticated (they hold our key, we do not
  hold theirs); that is the steady state of a one-sided chat. If their 50-request cap drops it, we are not told.
- A contact record gains: `profileKey` (theirs, if they shared it), `state` extended with `request` and `blocked`,
  `verified: boolean`, and `verifiedKey` (the identity key that was verified).
- Send routing per recipient: holds their profile key → sealed routes with their token; otherwise authenticated
  routes. A `401 bad_delivery_token` on a sealed send means they rotated, blocked you, or deleted the account: the
  client drops their profile key (only after a sealed answer, never on a network failure) and the same entry goes
  out on the authenticated route; a `404` there is `failed` / `unknown_recipient` as today. There is no loop: without
  a profile key every later send is authenticated until a new `profile_key` arrives from them. A rotation by a
  contact therefore reaches us only through their `profile_key` message (§6.7). Sync legs to the own account (the text
  copy, `profile_key`, `contact_state` and `backup_key` for the own other devices) always use the authenticated routes:
  the sealed route cannot know which device sends, so it would demand an envelope for every listed device, the sender
  included. The server therefore sees an authenticated sync leg from the sending device right after a sealed send; it
  learns the account and the device (§3).
- Sending to a name that is blocked here is `invalid_state`.
- A `profile_key` from someone in `request` state is stored but does not accept the request. An own device's
  `profile_key` or `contact_state` is accepted only from a device in the verified own device list.

### 6.6 Message requests (client-core)

Incoming envelope from a username with no contact record:

1. The envelope is opened and decrypted as today. Decryption is already free of side effects (`receive.ts` builds
   one batch and writes it at the end; sessions and one-time prekeys change only in that batch), so a failed check
   writes nothing and a redelivery decrypts again from the same state.
2. The client calls `GET /v1/identity/<claimed username>`, verifies the list, and checks the claimed device id is in
   it and the session's remote identity key equals the list's key. A mismatch, or `404 not_found` (an unknown name),
   makes the envelope forged: it is acknowledged and dropped, no event. Only `not_found` counts as forged by the lookup
   itself. A network failure, `429`, `5xx` or a malformed reply says nothing about the sender: the envelope stays
   unacknowledged; the client does not process further envelopes from that claimed name in this connection, and forces
   one reconnection after the queue has drained, so the check is retried at the next connection (my call: not a tight
   loop).
3. On success one batch creates the contact in state `request` with the pin, the session and the message.

Rules:

- A request seen under another key is checked again against the server's list: forged, it is dropped; ok, the request
  is replaced (the old messages go with it). A request never becomes `changed`; the changed-key rules (held,
  `identityChanged`) are for `trusted` contacts.
- Messages from a `request` contact are stored and listed under that request, not in chats. The parent spec's
  "Requests" area: `requests.list()` (only requests with at least one message), events `requestReceived` and
  `requestChanged`.
- `requests.accept(username)`: state becomes `trusted`; sends our `profile_key`; the conversation moves to chats.
- `requests.delete(username)`: deletes the contact, its messages, held envelopes and seen markers, but keeps the
  sessions, so that a later message from their continuing ratchet still decrypts and is checked as a new request. (A
  block deletes the sessions.)
- `requests.block(username)` (also available for any contact via `contacts.block`): state `blocked`, messages and
  sessions deleted, rotation (§6.7). Envelopes claiming a blocked name are acknowledged and dropped without
  decrypting; a blocked name never creates a request (a forger can only silence messages claiming the blocked name).
  A blocked record keeps the pin only; `verified`, `verifiedKey`, `profileKey`, sessions and messages are deleted. `contacts.unblock` returns it to "no record".
- Caps (my calls): at most 50 open requests and 20 stored messages per request; further envelopes are acknowledged
  and dropped. Request text is shown in full (owner's decision); nothing is sent to the sender when you read it.
- Requests are not synced as such: each device receives every envelope and builds its own request list. Decisions
  (accept, delete, block, unblock, verify, unverify) are sent to the own account's other devices as a new sync
  content kind, `contact_state { username, identityKey, state, verified }`, through the sync leg. On the other device
  it is applied in order of arrival (the last decision wins), when the identity key matches the local pin or there is
  no local record (then a record is created in that state); a mismatching key is ignored.
- Starting a chat with a name that has a `request` record accepts it.

### 6.7 Profile-key rotation

On block: generate a new profile key, register its token (the old one stops at once), store it, and queue one
`profile_key` outbox entry per `trusted` contact plus a sync to the own devices. These are ordinary outbox entries
with the usual retries, so an offline or unreachable contact gets the key when delivery succeeds. Our own queued
sends are unaffected (they use the recipients' tokens). Until a contact gets the new key their sealed sends get `401`
and fall back to the authenticated route (§6.5), still arriving as a contact's messages. If registration fails, the
pending rotation is stored and retried at the next start; until it succeeds the old token keeps working.

### 6.8 Safety codes (client-core and web)

- `contacts.safetyCode(username)` returns the 60-digit number (`safetyNumber` + `formatSafetyNumber`) and the QR
  payload (`safetyQrPayload`) for the pinned key.
- `contacts.verify(username)` sets `verified` and `verifiedKey` = pinned key; `contacts.unverify` clears both.
- `identity.accept` on a verified contact clears `verified`; `identity.status` and the changed-key sheet say the
  contact was verified before.
- Web: a "Verify safety code" button on Contact details opens a sheet with the code in 12 groups of 5, the QR (the
  existing encoder), "Compare these numbers with <name>", and "I compared the numbers" / "Mark as not verified". A
  "Verified" mark shows in the conversation header and contact details.

### 6.9 Web: Requests

- Phone layout: the bottom tab bar gains "Requests" with a count. Wide layout: a "Requests" section above the chat
  list when any exist.
- A request opens like a conversation, read only, with the full text and three actions: Accept, Delete, Block, plus a
  line "Accepting lets <name> message you like a contact." (read receipts do not exist yet, so the line promises
  nothing more).
- Block asks for confirmation. Blocked people are listed in Settings, with Unblock.

### 6.10 Backup and restore

The backup content becomes v3 (my call: a version bump, so a v2 box is read with the new fields absent; readers
accept v1, v2 and v3). It gains, per contact: `state` (trusted or blocked; requests are not backed up; `trusted` is
the default and is not written), `verified`, `verifiedKey`, `profileKey`; and the own `profileKey`. A blocked contact
is its pin only. Merge rule as plan 06: local wins. A blocked entry that exists only in the backup is carried by a
restore but not by the upload of a running device (an unblock would otherwise come back with the next upload; blocks
reach the other devices as `contact_state`). A restored own profile key is stored with `deliveryTokenRegistered =
false`, so that `start()` registers it again (the reset or a new store has no token on the server), and with
`profileKeyShared = true`: the contacts hold it already, so it is not shared again. A restored `verified` is kept only
if its `verifiedKey` equals the pin the restore ends with. While a key rotation is pending the own key is left out of
the backup. A changed pin, a state, a verification or a profile key makes the backup pending.

### 6.11 Documentation

`docs/protocol.md`: the new routes, headers, limits and errors; the new content kinds; §10.4 "stranger limitation"
replaced by the request check; §9.10 item 1 closed. `docs/superpowers/roadmap.md`: plans 05 and 06 merged
(magicbf/Orbit#3), plan 07 state.

## 7. Constraints

- All of the plan 05/06 global constraints hold. The delivery token and profile keys are secrets: never in a URL,
  localStorage, sessionStorage, a log, an error message, or React state outside the component that needs them. The
  safety number is not a secret but is not logged.
- The server never stores a token, only its hash, and never stores a sender for sealed or authenticated sends.
- client-core stays platform-neutral; crypto only from `@orbit/crypto`.
- Old clients: none are deployed (pre-release), so no compatibility with plan 06 clients is required.

## 8. Testing

- Server: route tests for token registration, sealed send and bundle (wrong, missing, rotated token; `Authorization`
  present; 409; limits), identity lookup (no prekey consumed), the daily target limit.
- client-core, against the real-server test world: routing (sealed vs authenticated, fallback on 401), request check
  (forged name, device not in list, key mismatch, lookup network failure), accept/delete/block/unblock, caps, rotation
  and re-share, sync of decisions to a second device, backup round trip, verify/unverify, verification cleared on key
  change.
- Web: unit tests for Requests, the safety-code sheet and blocked list; Chromium e2e: a stranger's message lands in
  Requests, accept then chat; block; verify by comparing numbers.

## 9. Left to the builder

The identity lookup is for incoming requests only. Using it at chat start would not close the first-bundle gap: it
asks the same server. Safety codes close that gap.


Exact error codes beyond `bad_delivery_token`, file layout, event payload shapes, copy wording within the decisions
above, and how the limits are wired into the existing limiter classes.
