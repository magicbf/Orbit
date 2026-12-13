# Read Receipts and Typing Indicators Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Read receipts ("Read" on own messages), a "typing…" line in the conversation header, two switches in Settings, and read state synced between own devices.

**Architecture:**
- Three new content kinds ride inside the existing encrypted messages: `read`, `typing` and `settings`.
- Typing is sent with a new `ephemeral` send flag. The server stores those envelopes with a 10 s lifetime instead of 30 days, so a typing signal reaches a connected device at once and is otherwise swept unseen.
- client-core owns the switches, the receipts, the typing throttle and the own-device sync. The web app wires them to Settings, the delivery mark, the conversation header and its existing unread marker.

**Tech Stack:** TypeScript, pnpm monorepo. Server: Fastify 5 + Postgres. Client: `@orbit/client-core`. Web: React 19, Vitest (jsdom), Playwright (Chromium).

**Spec:** `docs/superpowers/specs/2026-12-13-orbit-08-receipts-typing-design.md` (parent: `2026-12-08-orbit-design.md` §2, §5).

## Global Constraints

- **Who gets nothing:** requests, blocked names and unpinned names never receive a receipt or a typing signal, and one from them is dropped.
- **Receipts off works both ways:** with read receipts off, none are sent and incoming ones are ignored (not stored, never shown). Typing off is the same for typing.
- **Switches:**
  - Both are on by default and synced to own devices (`settings` content, authenticated route, listed own devices only).
  - Backup format v4 carries them. v1–v3 still restore, with both on.
- **Receipts:**
  - A `read` names 1 to 100 message ids (content ids, the 22-char id format).
  - It is sent only to a `trusted` contact, through the normal outbox: stored, retried, sealed when we hold their profile key.
  - It is never sent twice for the same message, and never covers a message older than one already covered.
  - An outgoing message marked `read` never goes back to `sent`.
- **Own-device read sync** (`read` with `conversation` set) is sent whatever the receipts switch says.
- **Typing:**
  - It goes only to a `trusted` contact's devices, never to own devices.
  - At most one per 5 000 ms per conversation, and never when the composer is empty.
  - It is sent only when a session with every listed device of the contact exists (no bundle fetch). It is sent once and never retried, never enters the outbox or history, and is dropped on any send failure.
  - A receiver drops a typing signal whose content time is more than 10 000 ms old.
  - The web shows "typing…" for 6 000 ms after the last signal and clears it when a message from that contact arrives.
- **Ephemeral sends** use the same routes (authenticated and sealed), the same limits and the same validation as other sends. Only the lifetime differs: `LIMITS.ephemeralTtlMs = 10_000`.
- **Unchanged rules:** no `console.*` in any `src/`, no `dangerouslySetInnerHTML`, no new runtime dependency. client-core stays platform-neutral; crypto comes only from `@orbit/crypto`. Every new server reply is validated by client-core, and anything malformed is `bad_response`.
- **Copy (exact):**
  - Settings section "Privacy", with switches "Send read receipts" and "Show typing".
  - Help under the first switch: "When this is off, you don't see when others read your messages either."
  - Delivery mark label "Read".
  - Header line "typing…".
- **Commit trailers (exact):**
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01Sxts17RLQsaCkdGsXgRgVn`

## Review Focus

1. **A receipt arriving before our own send finishes:** the contact's device can answer before our outbox marks the message `sent`. It must still end as `read`, never `sent` (Task 4 test).
2. **Switch off, then on:** turning receipts back on must not send receipts for messages read while it was off, nor show receipts received while off (Task 4 test).
3. **Typing with no session yet:** the first chat with a new contact has no session, so typing must not fetch a bundle or create an outbox entry. It is simply not sent (Task 5 test).
4. **A synced read for a message this device lacks:** the receiving device marks the conversation read up to its newest message at or before the given time (Task 4 test).
5. **Restore from a v3 backup:** settings come back on, and an own-device `settings` sync received later wins (Task 3 test).

---

### Task 1: Protocol: `read`, `typing`, `settings` content and the ephemeral flag

**Files:**
- Modify: `packages/protocol/src/content.ts`, `packages/protocol/src/types.ts`, `packages/protocol/src/constants.ts`
- Test: `packages/protocol/test/content.test.ts` (and the existing types/constants tests)

**Interfaces:**
- Produces:
  - `ReadContent { id; t; kind: 'read'; ids: string[]; conversation?: string }`. `ids` has 1–100 entries, each matching the content id pattern. `conversation` is present only on own-device sync and holds a normalised username.
  - `TypingContent { id; t; kind: 'typing' }`
  - `SettingsContent { id; t; kind: 'settings'; readReceipts: boolean; typing: boolean }`
  - All three join `MessageContent`, encoded and parsed strictly by the existing encode/parse functions, with unknown or extra fields rejected as for the other kinds.
  - `SendMessagesRequest.ephemeral?: true`
  - `LIMITS.ephemeralTtlMs = 10_000`

- [ ] **Step 1: Write failing tests.** Round-trip each new kind. Reject:
  - `ids` empty or 101 long, or containing a bad id;
  - `conversation` not normalised;
  - `readReceipts` not boolean;
  - a `typing` with extra fields.

  Also assert that `ephemeral: false` is not a valid request value (the field is either absent or `true`).
- [ ] **Step 2: Run** `pnpm --filter @orbit/protocol test` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test && pnpm -r typecheck` and expect PASS. Fix any exhaustive `switch` over content kinds in other packages by dropping the new kinds as unsupported, without behaviour. Later tasks add the behaviour.
- [ ] **Step 5: Commit** `feat(protocol): read, typing and settings content; ephemeral sends`.

### Task 2: Server: ephemeral sends

**Files:**
- Modify: `apps/server/src/routes/messages.ts` (`sendToUsername`), the request validation for both send routes (authenticated and `routes/sealed.ts`), `docs/protocol.md`
- Test: `apps/server/test/` (the messages and sealed tests)

**Interfaces:**
- Consumes: `SendMessagesRequest.ephemeral`, `LIMITS.ephemeralTtlMs`.
- Produces: an envelope stored with `expires_at = now + LIMITS.ephemeralTtlMs` when `ephemeral === true`, otherwise `now + LIMITS.envelopeTtlMs`.

- [ ] **Step 1: Write failing tests:**
  - an ephemeral send is delivered over WebSocket to a connected device;
  - with no device connected, after the clock advances 10 001 ms the envelope is not fetched and the sweeper removes it;
  - the same on the sealed route;
  - `ephemeral: false` and `ephemeral: "yes"` are `invalid_request`;
  - an ephemeral send counts against the same rate limits as a normal send.
- [ ] **Step 2: Run** the server tests and expect FAIL.
- [ ] **Step 3: Implement.** Document `ephemeral` in `docs/protocol.md` beside the send request.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test` and expect PASS.
- [ ] **Step 5: Commit** `feat(server): ephemeral sends with a 10 s lifetime`.

### Task 3: client-core: settings, their own-device sync, backup v4

**Files:**
- Create: `packages/client-core/src/settings.ts`
- Modify: `state.ts` (`AccountRecord.settings?: { readReceipts: boolean; typing: boolean }`, absent reads as both true), `client.ts`, `receive.ts` (apply `settings` from a listed own device only), `outbox.ts` (an own-device-only entry kind `settings`, like `contact_state`), `backup.ts` (v4 adds `settings`), `types.ts`, `index.ts`
- Test: `packages/client-core/test/settings.test.ts`, `backup.test.ts`

**Interfaces:**
- Produces:
  - `client.settings.get(): Promise<{ readReceipts: boolean; typing: boolean }>`
  - `client.settings.set(patch: Partial<{ readReceipts: boolean; typing: boolean }>): Promise<void>`. It stores the change, queues a `settings` sync to own devices, marks the backup dirty, and emits `settingsChanged {}`.
  - `ClientEvents.settingsChanged: Record<string, never>`, also emitted when a sync is applied.
  - `currentSettings(account: AccountRecord): { readReceipts: boolean; typing: boolean }` in `settings.ts`, for Tasks 4–5.

- [ ] **Step 1: Write failing tests:**
  - defaults are both on;
  - `set` persists across restart;
  - a second own device receives and applies the sync and emits `settingsChanged`;
  - a `settings` content from a contact, or from an unlisted own device, is dropped;
  - applying a sync never echoes it back;
  - backup v4 round-trips settings;
  - a v3 backup restores with both on, and an own-device `settings` sync received afterwards wins.
- [ ] **Step 2: Run** `npx vitest run test/settings.test.ts test/backup.test.ts` in `packages/client-core` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS. Update the web FakeClient (`apps/web/src/test-support/fake-client.ts`) with a working in-memory `settings`.
- [ ] **Step 5: Commit** `feat(client-core): privacy settings synced to own devices and kept in the backup`.

### Task 4: client-core: read receipts and own-device read sync

**Files:**
- Create: `packages/client-core/src/receipts.ts`
- Modify: `state.ts`:
  - `ContactRecord.receiptedUpTo?: { at: number; id: string }`;
  - `Message.status` and `MessageRecord.status` gain `'read'`;
  - `OutboxRecord.kind` gains `'read'`.

  Also modify `outbox.ts` (a `read` entry: one leg to the contact, sealed or authenticated as for text, plus none to own devices; a separate own-device-only entry for the sync; finishing a send never downgrades `read`), `receive.ts`, `client.ts`, `types.ts`, `index.ts`.
- Test: `packages/client-core/test/receipts.test.ts`

**Interfaces:**
- Consumes: `currentSettings` (Task 3).
- Produces:
  - `client.markRead(username: string, upTo: { id: string; at: number }): Promise<void>`. `upTo` is an incoming message of that conversation. The method:
    - sends one `read` to the contact covering every incoming message after `receiptedUpTo` and up to `upTo`, newest 100 at most, and only when receipts are on and the contact is `trusted`;
    - advances `receiptedUpTo` whether or not a receipt was sent, so switching receipts on later never sends old ones;
    - always queues the own-device sync `read { ids: [upTo.id], conversation }`;
    - is a no-op for an `upTo` at or before `receiptedUpTo`.
  - `ClientEvents.read: { conversation: string; ids: string[] }`, emitted when a receipt from a contact marks our outgoing messages `read`.
  - `ClientEvents.readElsewhere: { username: string; id: string; at: number }`, emitted when an own device's sync arrives. `at` is that message's time if known locally, else the sync content's time.

- [ ] **Step 1: Write failing tests (real-server world):**
  - bob reads alice's two messages, alice's messages become `read`, and alice gets one `read` event;
  - a second `markRead` for the same messages sends nothing;
  - bob with receipts off sends no `read` (assert no outbox entry of kind `read` toward alice);
  - alice with receipts off ignores bob's receipt, and her message stays `sent`;
  - switching receipts off, reading, then on, sends nothing for those messages;
  - a receipt arriving while alice's message is still `queued` ends as `read` after the send completes;
  - no receipt is sent to a request or a blocked name, and a `read` from either is dropped;
  - a `read` naming unknown ids changes nothing;
  - bob's second device gets `readElsewhere` with the right id;
  - a synced read for an id the second device lacks reports the sync's time;
  - accepting a request sends no receipt for messages read while it was a request.
- [ ] **Step 2: Run** `npx vitest run test/receipts.test.ts` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS. FakeClient: `markRead`, a `read` status, and the two events with test controls to fire them.
- [ ] **Step 5: Commit** `feat(client-core): read receipts and read state synced between own devices`.

### Task 5: client-core: typing

**Files:**
- Create: `packages/client-core/src/typing.ts`
- Modify: `client.ts`, `receive.ts`, `api.ts` (pass `ephemeral: true` through both send calls), `types.ts`, `index.ts`
- Test: `packages/client-core/test/typing.test.ts`

**Interfaces:**
- Consumes: `currentSettings` (Task 3), `SendMessagesRequest.ephemeral` (Task 1).
- Produces:
  - `client.typing(username: string): Promise<void>`. It never rejects for a send failure. It does nothing when:
    - the typing switch is off;
    - the name is not `trusted`;
    - a signal went to this conversation less than 5 000 ms ago;
    - a session is missing for any listed device of the contact.

    Otherwise it encrypts one `typing` per device and sends it once, ephemeral, sealed when we hold their profile key and authenticated otherwise. A sealed `bad_delivery_token` is not retried.
  - `ClientEvents.typing: { username: string }`, emitted for a fresh (≤ 10 000 ms by content time) `typing` from a `trusted` contact while the switch is on.

- [ ] **Step 1: Write failing tests:**
  - alice types and bob gets one `typing` event;
  - a second call within 5 000 ms sends nothing (fake clock);
  - with no session yet, nothing is sent and no bundle is fetched (assert the transport saw no bundle request) and no outbox entry exists;
  - the switch off on either side means no event;
  - a typing signal 10 001 ms old by content time is dropped;
  - a request or blocked name neither sends nor receives;
  - a typing signal is never stored as a message or held envelope;
  - a send failure resolves quietly.
- [ ] **Step 2: Run** `npx vitest run test/typing.test.ts` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS. FakeClient: `typing` records its calls, plus a control to emit `typing`. Update `docs/protocol.md` §10 for the three kinds (Tasks 3–5).
- [ ] **Step 5: Commit** `feat(client-core): typing signals`.

### Task 6: Web: Privacy settings, "Read" marks, read sync

**Files:**
- Create: `apps/web/src/screens/PrivacySection.tsx`
- Modify:
  - `src/screens/Settings.tsx`: the Privacy group between Appearance and Account;
  - `src/ui/DeliveryMark.tsx`: `read` shows two ticks and has the accessible label "Read";
  - `src/app/session.ts`: `markReadUpTo` also calls `client.markRead` with the newest incoming message read. On `readElsewhere`, it moves the stored last-read marker to the local message with that id, or to the newest message at or before `at`, without moving it backwards;
  - the hooks that refresh messages on `sent`, so they also refresh on `read`.
- Test: `apps/web/test/privacy-section.test.tsx`, `apps/web/test/delivery-mark.test.tsx`, `apps/web/test/session*.test.ts`

**Interfaces:**
- Consumes: `client.settings`, `client.markRead`, events `read` / `readElsewhere` / `settingsChanged` (Tasks 3–4).

- [ ] **Step 1: Write failing tests:**
  - the Privacy group shows the two switches with the exact copy and the help line;
  - toggling a switch calls `settings.set`;
  - a `settingsChanged` refreshes the switches;
  - a `read` message shows the mark labelled "Read";
  - opening a conversation with unread messages calls `client.markRead` with the newest incoming message;
  - `readElsewhere` clears that conversation's unread count and never moves the marker backwards.
- [ ] **Step 2: Run** `npx vitest run test/privacy-section test/delivery-mark test/session` in `apps/web` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(web): privacy switches, read marks and read state across devices`.

### Task 7: Web: "typing…" in the conversation header

**Files:**
- Modify: `src/screens/Conversation.tsx`, the composer component, `src/app/hooks.ts` (a `useTyping(username): boolean` hook), styles
- Test: `apps/web/test/typing.test.tsx`

**Interfaces:**
- Consumes: `client.typing`, event `typing` (Task 5).

- [ ] **Step 1: Write failing tests (fake timers):**
  - an input event in a non-empty composer calls `client.typing(name)`;
  - clearing the composer does not call it;
  - a `typing` event shows "typing…" under the name in the header, in a polite live region;
  - it hides after 6 000 ms without another event;
  - it hides at once when a message from that contact arrives;
  - a `typing` event for another name shows nothing.
- [ ] **Step 2: Run** `npx vitest run test/typing` in `apps/web` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test` and expect PASS.
- [ ] **Step 5: Commit** `feat(web): typing indicator`.

### Task 8: End to end, docs and roadmap

**Files:**
- Create: `apps/web/e2e/receipts.spec.ts`
- Modify: `apps/web/e2e/a11y.spec.ts` (Settings with the Privacy group), `apps/web/README.md`, `docs/superpowers/roadmap.md`

- [ ] **Step 1: Write e2e tests** (Chromium, real server, using the existing helpers including `acceptRequest`):
  - alice and bob are contacts; bob opens the chat, and alice's last message shows the "Read" mark;
  - bob turns "Send read receipts" off; alice's next message stays one tick after bob reads it;
  - bob types, and alice's header shows "typing…", which disappears after bob sends.

  a11y: Settings with the Privacy group passes axe in all looks.
- [ ] **Step 2: Run** `npx playwright test --trace off` in `apps/web` (the WHOLE suite) and expect PASS. Then run `--repeat-each=3` on `receipts.spec.ts`.
- [ ] **Step 3: Update docs.**
  - `apps/web/README.md`: read receipts, typing, the Privacy settings.
  - Roadmap: plan 07 becomes "merged (magicbf/Orbit#4)"; plan 08 moves to Done as "implemented" with a one-line summary.
- [ ] **Step 4: Run** `pnpm -r typecheck && pnpm -r test` and expect PASS.
- [ ] **Step 5: Commit** `test(web): receipts and typing end to end; docs and roadmap`.
