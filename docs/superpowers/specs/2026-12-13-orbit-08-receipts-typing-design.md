# Orbit plan 08: read receipts and typing indicators — design

Status: approved by the owner on 2026-12-13 (design as proposed in conversation).
Parent spec: `2026-12-08-orbit-design.md` §2 ("Read receipts and typing indicators, each switchable off") and §5
("sent as encrypted control messages. If a user turns read receipts off, they neither send nor see them").
Builds on plan 07 (`2026-12-12-orbit-07-sealed-sender-requests-design.md`): contacts, requests, blocking, sealed sends.

## 1. Intent

The comfort of a mainstream messenger ("they read it", "they're typing") without telling the server or strangers anything
new. Both features ride inside the existing end-to-end encrypted messages; the server sees only more envelopes of the
usual sizes. Each can be switched off.

## 2. Goals

1. **Read receipts.** When the user opens a conversation and its newest incoming messages are on screen, one receipt
   goes to the contact naming those messages. The contact's own messages then show "Read" instead of the single tick.
2. **Typing.** While the user types in a conversation, the contact sees "typing…" under the name in the conversation
   header. It disappears 6 s after the last signal, or at once when a message from them arrives.
3. **Two switches** in Settings, "Send read receipts" and "Show typing", both on by default, synced to the user's own
   devices and kept in the backup.
4. **Read state syncs between own devices.** Reading a conversation on one device clears its unread count on the others.

## 3. Non-goals

- No "delivered to their device" tick; ticks stay: clock (waiting), one tick (the server has it), red mark (failed),
  plus the new "Read".
- No per-contact switches; no read time shown ("Read", not "Read 14:02").
- No receipts or typing in groups (there are no groups yet).

## 4. Anti-goals (a failure even if it works)

1. A stranger learns that a request was opened, or sees typing. Requests and blocked names get nothing, ever.
2. Someone with read receipts off still sends a receipt, or sees one.
3. The server can tell a receipt or typing signal from a text message by anything but timing, or keeps typing
   signals around: a typing signal must be gone from the server within seconds whether or not it was delivered.
4. Typing burns the user's send limits or queues piles of stale signals for an offline contact.

## 5. Rules

### 5.1 Switches
- `readReceipts` (default on): off means none are sent, and incoming receipts are ignored (not stored, never shown).
  Turning it back on does not send receipts for messages read while it was off, and shows no old receipts.
- `typing` (default on): off means no typing signal is sent and incoming ones are ignored.
- Changing a switch on one device sends a `settings` sync to the user's other listed devices (authenticated route, like
  other own-device sync). The backup carries both values (backup format v4; v1–v3 still restore, with both on).

### 5.2 Read receipts
- A receipt is a content kind `read` naming up to 100 message ids (the content ids of the contact's messages). It is
  sent only to a `trusted` contact (pinned, not a request, not blocked), through the normal outbox (stored and retried,
  sealed when we hold their profile key, exactly like a text).
- The client remembers, per contact, the newest incoming message already covered by a receipt, so it never sends one
  twice and never covers a message older than one already covered.
- On receiving a `read` from a contact (switch on): each named id that is one of our outgoing messages to that contact
  becomes `read`; unknown ids are ignored. `read` never goes back to `sent`. A `read` from a request, a blocked name, or
  an unpinned name is dropped.
- Accepting a request does not send a receipt for the messages read while it was a request; only later reads count.

### 5.3 Own-device read sync
- Marking a conversation read also sends an own-device `read` sync naming the conversation and the newest incoming
  message id read, whatever the receipts switch says (it is the user's own devices).
- A device receiving it marks that conversation read up to its local copy of that message (if it has it; otherwise up
  to its newest message older than or equal to the given time).

### 5.4 Typing
- Content kind `typing`, no fields beyond id and time. Sent only to a `trusted` contact's devices (not to own devices),
  at most once per 5 s per conversation while the user types, never when the composer is empty.
- Typing is **best effort**: it goes only when a session with every listed device of the contact already exists (no
  bundle fetch for it), is sent once, never retried, never stored in the outbox, never in history.
- It is sent with a new **ephemeral** flag. The server stores an ephemeral envelope with a lifetime of 10 s instead of
  30 days, so it reaches a connected device at once and is swept unseen otherwise. Ephemeral sends are otherwise ordinary
  sends (same routes, sealed or authenticated, same limits).
- A receiving client drops a typing signal older than 10 s by its content time, from a non-trusted name, or when the
  switch is off; otherwise it emits a `typing` event. The web shows "typing…" for 6 s after the last event and clears it
  when a message from that contact arrives.

## 6. Approaches considered

1. **Typing as ordinary stored messages, dropped by age at the receiver** — no server change, but a contact who is
   offline for a day gets thousands of stale envelopes queued, each charged to the sender's limits. Rejected
   (anti-goal 4).
2. **Ephemeral flag delivered only to connected sockets, never stored** — cleanest, but needs a second delivery path
   in the WebSocket code. Rejected as more server work for no user-visible gain over 3.
3. **Ephemeral flag = short lifetime on the existing envelope row (chosen).** The envelope table already has
   `expires_at` and the sweeper already deletes expired rows; the queue read already skips them. One field on the send
   request and one constant.

Read state: the web app keeps the unread marker today (`LastReadStore`, per browser). The client core gains
`markRead`, which sends the receipt and the own-device sync and emits `readElsewhere` on a synced read; the web keeps its
marker and moves it on that event. Moving the whole unread count into the core was rejected as a larger change with no
user-visible gain.

## 7. Decided by the owner
- Both switches on by default; switching receipts off works both ways (parent spec).
- Typing shown under the name in the conversation header; read state shown as "Read" on own messages.
- Reading on one device clears unread on the others.

## 8. Left to the builder
- Exact wire field names beyond those above; the web's "typing…" styling within the existing design tokens; how the
  web throttles input events before calling the core (the core enforces the 5 s rule itself).
