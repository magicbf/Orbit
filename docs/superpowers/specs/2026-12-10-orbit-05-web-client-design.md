# Orbit plan 05: web client (beta)

Status: draft for the owner's approval (builder check done; its two questions are answered in §4.4 and §4.5). Parent spec: `2026-12-08-orbit-design.md` (§5.8 Clients, §5.12 Visual direction,
§6 and §7). Builds on plans 01 to 04, above all `@orbit/client-core` (`docs/protocol.md` §10 and
`packages/client-core/README.md`). Roadmap: `docs/superpowers/roadmap.md`.

## 1. Intent

Plans 01 to 04 gave Orbit a server and a headless client that nothing but tests has used. Plan 05 builds `apps/web`: a
responsive, installable web app on top of `client-core`, so that two people can open it in two browsers, sign up, and
chat. The owner wants **a working beta sample first**; the rest of the first release (linking and recovery, sealed
sender and safety codes, receipts, files) follows in plans 06 to 09.

The beta also exercises `client-core` in a real browser for the first time (IndexedDB, WebCrypto, a service worker,
several tabs). Problems found there are fixed in `client-core`, not worked around in the UI.

## 2. Goals, non-goals, anti-goals

**Goals**
- `apps/web`: React and TypeScript, built with Vite, static files only. Works on phone, tablet and desktop widths
  (§5.8 breakpoints) in the current and previous major versions of Safari, Chrome, Firefox and Edge.
- The approved visual design (§5.12 and the mockups in `docs/design/`): light theme with galaxy purple, the black
  "galaxy" dark theme, Inter, the planet-and-ring logo.
- These flows, end to end against the real server:
  - sign-up in three steps (account, authenticator with QR and manual key, one-time recovery code) and sign-in with
    password and 6-digit code;
  - chat list with local search, an unread filter and unread badges; conversation with bubbles, delivery state, retry
    and discard of failed messages; new chat by username;
  - contact details (the pinned-key state) and the changed-key decision (accept or reject);
  - devices (list, remove another device) and settings (appearance, sign out, erase this browser);
  - connection state, a notice when Orbit is open in another tab, and a clear signed-out state.
- An encrypted-at-rest `Store` for IndexedDB (the adapter `client-core` asks for).
- Installable as a PWA; the service worker caches the app's static files only, never messages or API replies.
- Automated tests: unit and component tests, a contract test shared by both `Store` implementations, and Playwright
  end-to-end tests with two browser contexts against the real server and Postgres.

**Non-goals (later plans or later still)**
- Message requests, safety codes and the "Requests" and "Contacts" tabs (plan 07); read receipts and typing
  indicators (plan 08); photos and files (plan 09); groups, disappearing messages, push notifications and native apps
  (future). Their controls are not shown at all in the beta, rather than shown disabled.
- Linking a second device and recovery-code login (plan 06). The "Use recovery code" link of the mockup is left out.
- Change password, backup and recovery-code regeneration (no `client-core` API yet).
- An emoji picker, search inside messages, display names or avatars (initials only).
- A Docker Compose deployment and reproducible builds with published hashes (§5.9 and §5.8 Web, later).

**Anti-goals** (failure even if it works)
- A secret outside the screen that needs it: the password, the recovery code, the TOTP secret and the session token are
  never put in a URL, `localStorage`, a log line or a long-lived React state, and the recovery code leaves memory when
  the user leaves that step.
- Any third-party script, font host, analytics or crash reporter.
- Two tabs of the same browser driving one account at once (§4.2: that corrupts the ratchet, not just the UI).
- The beta silently deleting a user's only copy of their identity key (§4.4).

## 3. Approaches considered

**Where the UI logic lives.** (a) Components call `OrbitClient` directly. (b) A thin `session` layer owns the client and
exposes hooks (`useConversations`, `useMessages`, ...) over its events; components know only the hooks. (c) Move
view-models into `client-core`. We chose **(b)**: the UI is testable against an in-memory `FakeClient` that implements
the `OrbitClient` interface, and `client-core` stays UI-free.

**UI libraries.** (a) A component kit (Radix, MUI). (b) Plain React with our own CSS built on design tokens. We chose
**(b)**: the design is bespoke (galaxy effects, gradients), a security app should keep its dependency surface small,
and the screen count is small.

**Service worker.** (a) `vite-plugin-pwa` (Workbox). (b) A short hand-written worker plus a build step that lists the
hashed files. We chose **(b)** for the same reason: about 60 lines we can read in full against a large dependency tree
in a program that must never cache API traffic.

**Deployment of the beta.** (a) Teach the server to serve the static files. (b) Static files on any host, the API on
its own origin with `ORBIT_CORS_ORIGINS`. We chose **(b)**, using the CORS support the server already has; `API base
URL` is a build-time setting (`VITE_ORBIT_API`, default same-origin so a reverse proxy also works). In development Vite
proxies `/v1` (and the WebSocket) to the local server.

## 4. Design

### 4.1 Layout and stack

```
apps/web/
  index.html, public/ (manifest, icons, service worker), vite.config.ts
  src/
    main.tsx            boot: single-tab lock, create client, render
    app/                session.ts (client, hooks, events), router, screens/
    ui/                 components, layout (phone, tablet, desktop), icons, logo
    storage/            idb-store.ts (Store adapter), webcrypto key handling
    styles/             tokens.css (light, dark, AMOLED), base.css, effects.css (stars)
    test-support/       FakeClient, helpers
  e2e/                  Playwright tests, server launcher
```

React 19, Vite, TypeScript (strict, same base config), `react-router` for URLs (`/`, `/create`, `/chats/:username`,
`/devices`, `/settings`), Vitest with Testing Library and `fake-indexeddb` for unit tests, Playwright (Chromium; the
browser is pre-installed here) with `@axe-core/playwright` for contrast and accessibility checks. Inter comes from the
`@fontsource-variable/inter` package (OFL) and is served from our own origin. No state library: a small external
store read with `useSyncExternalStore`.

### 4.2 One tab drives the account (correctness requirement)

`client-core` assumes a single writer per `Store`: its ratchet state is read, changed and written in memory by one
client. Two tabs with two clients over the same IndexedDB would race on that state and lose or corrupt messages. So:

- `main.tsx` takes a **Web Lock** (`navigator.locks.request('orbit-account', …)`) before creating the client. The tab
  holding it runs `init()` and `start()`. Any other tab renders the "Orbit is open in another tab" screen and keeps a
  queued lock request, so it takes over (and starts) automatically when the first tab closes; a "Use Orbit here"
  button asks the other tab to release by closing its client (`BroadcastChannel` message) so the user can choose.
- Browsers without Web Locks are outside the supported list (all four named browsers have it).
- The server's `replaced` close (4000) is also handled: the tab shows the same screen and does not reconnect.

### 4.3 Storage: `IdbStore`

Implements `Store` (`get`, `list(prefix)` ascending, atomic durable `batch`) over IndexedDB.

- One database `orbit`, object store `kv` (key string → record). A single `readwrite` transaction per `batch`, opened
  with `durability: 'strict'`, so a resolved `batch` is on disk and a crash leaves all or none of it.
- `list(prefix)` uses the key range `[prefix, prefix + '￿']`. IndexedDB orders string keys by UTF-16 code units, the
  same order `MemoryStore` uses; the shared contract test (§5) pins this.
- **Encryption at rest.** Values are AES-GCM encrypted (256-bit key, fresh 96-bit IV per write, the key name as
  additional authenticated data so a value cannot be moved to another key). The `CryptoKey` is generated
  **non-extractable** on first run and stored in a second object store `meta` (structured clone keeps it
  non-extractable). Honest limits, to be written in the README: this protects a copy of the profile files from being
  read offline without the key being usable elsewhere, not against script running in our origin (XSS, hence the strict
  CSP) nor against someone using the unlocked browser profile. **Key names are not encrypted** (the `Store` contract
  needs prefix listing): they contain contact usernames and message timestamps. The key name is bound as AAD, so
  tampering is detected.
- UI-only data (last-read position per conversation) lives in the same `kv` under `web/` keys, written through the same
  adapter. Theme choices go in `localStorage` (not sensitive; read before first paint to avoid a flash).
- A failed decrypt or a missing key (profile partially cleared) is reported to the session layer as a
  `storage_unreadable` state: the app shows what happened and offers "Erase this browser" and nothing else. It never
  starts a fresh account over unreadable data.
- `navigator.storage.persist()` is requested after sign-up so the browser does not evict the data under pressure; if
  refused the settings screen says so.

### 4.4 Sign out, "trust this browser" and the missing recovery

The parent spec's untrusted-browser mode wipes everything on logout. Until plan 06 an account whose identity key was
wiped can never log in again (`identity_required`), and the recovery code cannot help yet. So in the beta:

- **Sign out** calls `logout()` (not `wipe`): the token, device id, sessions and prekeys go, the identity key, contacts
  and history stay. Signing in again on the same browser works and the history is still there.
- **Erase this browser** (Settings, danger zone) calls `logout({ wipe: true })` after the user types `erase`; the
  warning says in plain words that the account cannot be signed into again until account recovery exists. The same
  action is offered on the `storage_unreadable` screen.
- **One account per browser profile.** `client-core` keeps a single account per store: `signUpBegin` is refused
  (`invalid_state`) while any account record exists, and `login` under another username is refused
  (`identity_required`), so it can never mix or overwrite another account's identity. The UI makes that visible instead
  of surfacing the raw error: when the store holds an account (`account.status()` is `signed_out` with a `username`),
  the sign-in screen shows "Signed out as <username>" with the username fixed, a "Not you? Erase this browser" link, and
  the create-account route shows a short explanation with the same erase action. Switching accounts in one browser is
  therefore erase-then-sign-up; real multi-account support is out of scope.
- **The erase confirmation is the word `erase`**, typed by the user, on every screen that offers it (settings, the
  signed-out sign-in screen, the create-account block, the `storage_unreadable` screen), because the username may be
  unknown or unreadable there. The warning text is the same everywhere.
- The "trust this browser" choice (and an auto-wipe on tab close) is **not built** in this plan; it comes with plan 06,
  which supplies the recovery that makes it safe. This is a decision of the builder (§7 of this document).
- The beta banner on the sign-up screen says that Orbit is a beta, that no recovery exists yet, and that losing this
  browser's data means losing the account.

### 4.5 The session layer

`app/session.ts` creates `client = createClient({ store: new IdbStore(), transport: createFetchTransport(base) })`, calls
`init()`, then `start()` when `account.status()` says `signed_in`, and subscribes to every `ClientEvents` event.

- **Conversation list** is `client.conversations()` refreshed on `message` and `sent` events (coalesced to one refresh
  per frame), merged with the last-read positions to give unread counts. `message` events with `direction: 'in'` for a
  conversation that is not open increment the unread badge; the open conversation is marked read.
- **A conversation** is `client.messages(username, { limit: 50 })` plus incoming events appended; "Load earlier
  messages" uses `before: cursor`. No virtualisation in the beta.
- **Delivery state** per outgoing bubble: queued (clock), sent (one tick), failed (red, with Retry and Discard);
  reasons are mapped to short human text (offline, server busy, rate limited, identity changed, unknown recipient,
  rejected). Retry and discard call `client.retry` and `client.discard`.
- **Connection**: a quiet pill (`Connecting…`, `Offline, will retry`), hidden while online.
- **Identity**: `identityChanged` raises a banner on that conversation and a dot in the list. The banner opens a
  sheet showing the pinned key and the key now offered (see **Showing a key** below), with **Accept new key**
  (`identity.accept(username, { expectedKey: newIdentityKey })`) and **Reject** (`identity.reject`). If another key
  replaces the one on offer while the sheet is open, the sheet updates and an accept with the old key is refused by
  `client-core`; the UI then explains and refreshes. Held messages appear after an accept.
- **Showing a key.** Safety codes are plan 07, so in the beta a key is shown as a *fingerprint*: the SHA-256 of the
  identity key bytes (`identity.status` returns them base64url), first 20 bytes as five groups of eight lowercase hex
  characters, computed in the web app with the hash from `@orbit/crypto`. Contact details show the state ("Key pinned
  on first message", or "Key changed") and the pinned fingerprint; the key-changed sheet shows the pinned and the
  offered fingerprint one above the other with the line "Compare this with your contact through another channel
  before accepting." No `client-core` change is needed. Plan 07 replaces this with the safety code.
- **Errors** from `client-core` (`OrbitError.message === code`) go through one table of user-facing texts; an unknown
  code shows a generic message and the code, never a stack.
- `signedOut` returns to the sign-in screen with a one-line reason; `replaced` shows §4.2's screen.

### 4.6 Screens and responsive layout

Breakpoints and behaviour follow §5.8 exactly: phone under 700 px (one screen at a time, bottom tab bar, conversation
full screen with a back arrow, details as a full-screen sheet, composer above the keyboard using `visualViewport` and
`env(safe-area-inset-*)`), tablet 700 to 1200 px (rail, list, conversation; details slide in), desktop over 1200 px
(rail, list, conversation, details). Every size: touch targets of at least 44 px, no horizontal scroll down to 320 px,
`rem`-based text that follows the system text size, reduced motion respected.

Navigation in the beta has three destinations: **Chats**, **Devices**, **Settings** (the mockups' Requests and Contacts
tabs arrive with plan 07). The chat list's "Groups" filter is left out.

Screen list: sign-in; create account (3 steps); chat list; conversation (+ new-chat dialog by username, validated with
the same rules as `client-core`, which rejects your own name); contact details; key-changed sheet; devices; settings
(appearance, account, sign out, erase this browser); other-tab screen; storage-unreadable screen; 404.

**Account creation** follows the mockup. Step 2 renders the QR code from `totp.otpauthUri` with a small dependency-free
QR encoder written and unit-tested in this repository (an external QR library would see the TOTP secret), plus the
manual key. Step 3 shows the recovery code once with Copy and Download and a required "I've stored it" checkbox; the
code is held only in that component's state and dropped when it unmounts. `signUpBegin` has already created the
server-side pending signup, so a reload during step 2 resumes it (`account.status()` is `pending_signup`; the password
is asked again, as `signUpConfirm` needs it, and the recovery code cannot be shown a second time, so a reload there
shows a notice and, if sign-up already completed, offers sign-in).

### 4.7 Visual system

CSS custom properties hold the tokens of §5.12 (light, dark, dark with pure-black off), chosen by
`data-theme` and `prefers-color-scheme` (default System). Appearance settings: Theme (Light, Dark, System), Pure black
(on), Star effects (on); Reduce motion follows the device. Dark-mode galaxy effects are pure CSS as specified (static SVG
star layers, twinkle and shooting star animating only `opacity`, `filter`, `transform`, paused when the tab is hidden,
off automatically for reduced motion or the Star effects setting; never behind text). Own bubbles use the signature
gradient; incoming bubbles are surface colours. Every text colour meets WCAG AA in all three palettes, verified by the
axe tests.

**Logo and icons.** The builder refines `docs/design/orbit-logo-concept.svg` into: the full mark (splash, sign-in), a
simplified app icon legible at 29 to 48 px, a one-colour mark, and a wordmark lockup, all SVG; PNG icons (192, 512 and
a maskable 512) are generated from them by a script. The envelope-orbit animation plays on the splash and while a
message is sending, only when motion is allowed. Avatars are initials on a gradient chosen from a hash of the username.

### 4.8 PWA and security headers

`manifest.webmanifest` (name, icons, `display: standalone`, theme colours), registered service worker that precaches the
hashed build files and serves them offline, and **never** handles requests to the API origin or WebSockets. Updates: the
new worker waits; a small "Update available, reload" toast activates it, so a running session is never swapped
mid-conversation. The README gives the response headers to set on the host: a strict CSP (`default-src 'self'`,
`script-src 'self' 'wasm-unsafe-eval'` for libsodium's WebAssembly, `connect-src 'self'` plus the API origin and its
`wss:`, `object-src 'none'`, `frame-ancestors 'none'`), `Referrer-Policy: no-referrer`, `X-Content-Type-Options`,
`Permissions-Policy`; the same CSP is also set as a `<meta>` tag so a static host without header support still has it.
There are no inline scripts and no third-party origins.

### 4.9 Tab title and notifications

The document title carries the unread total (`(3) Orbit`). No notifications and no sound in the beta (push is future).

## 5. Testing

- **Store contract test**, one suite run against `MemoryStore` and `IdbStore` (with `fake-indexeddb`): get, list order
  (including keys with non-ASCII and the `￿` boundary), atomic batch (a failing op leaves nothing), durability
  flag, AAD binding (a value copied to another key fails to decrypt), unreadable-store detection, concurrent batches.
- **Unit and component tests** against `FakeClient`: every screen and state in §4.5 and §4.6 (empty states, failed
  message with retry and discard, changed-key sheet including the replaced-key case, connection pill, other-tab
  screen, sign-up steps including the reload cases and that the recovery code is not kept), the QR encoder against
  known vectors (checked with an independent decoder in a test-only dependency), error-text table completeness
  against the `client-core` error codes.
- **End-to-end (Playwright, Chromium)** with the real server and Postgres started by a launcher in `e2e/`: two browser
  contexts sign up (TOTP computed in the test from the secret), exchange messages both ways, reload and keep history,
  go offline (`context.setOffline`) and recover with the queued message delivered once, sign out and in, remove a
  device, the second tab case (lock handed over), erase this browser. Viewport projects at 390, 820 and 1280 px run
  the main flow. Axe runs on each screen in light, dark and AMOLED. Screenshots at the three sizes are saved as
  artifacts for the owner to review against the mockups (not pixel-compared).
- **Web-platform checks**: a test asserts the built `dist/` has no inline script, no third-party origin and that the
  service worker has no route to the API; a test greps the bundle for `console.` calls that could print secrets.

## 6. Risks (found early on purpose)

- `libsodium-wrappers-sumo` and `client-core` have only run on Node. Task 1 of the plan is a spike that bundles them
  with Vite and runs a send-receive in Chromium; anything it exposes (WebAssembly loading, CSP, `WebSocket` details) is
  fixed before the UI is built.
- IndexedDB transaction durability and `list` ordering differ between engines (Safari, Firefox). Playwright runs the
  contract test in Chromium and Firefox and WebKit where the sandbox allows; engines it cannot run are listed as untested
  in the README.
- Web Locks plus several windows (installed PWA and a normal tab share the lock) is the intended behaviour; tested in
  Chromium only.

## 7. Builder's calls (owner may override)

- No UI component library; own CSS on design tokens. Inter self-hosted from npm.
- Hand-written service worker instead of Workbox.
- One active tab per browser profile via Web Locks (a correctness requirement of `client-core`, not a feature).
- Beta navigation is Chats, Devices, Settings; no disabled placeholders for later features.
- One account per browser profile (erase to switch); the erase confirmation is the typed word `erase`.
- A key is shown as a SHA-256 fingerprint in five groups of eight hex characters until safety codes (plan 07).
- Sign out keeps data; "Erase this browser" is a typed-confirmation danger action; "trust this browser" waits for
  plan 06 (owner's decision of this session: data is kept by default).
- Local unread counts and last-read positions are web-only state, stored under `web/` in the encrypted store.
- The QR code is generated in-repo so the TOTP secret never reaches a third-party library.
- Beta deployment is static files plus CORS; no Compose file in this plan.

## 8. Left to the builder

Exact component structure, CSS organisation, icon drawing, the user-facing error texts, the build-step script for the
service worker's file list, the e2e server launcher, and the sequence of tasks in the plan.
