# Orbit Web Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `apps/web` (`@orbit/web`), the responsive, installable web beta of Orbit: sign-up and sign-in, chat list, conversations with delivery state, new chat by username, the changed-key decision, devices and settings, the approved light and dark designs, on top of `@orbit/client-core` and the real server.

**Architecture:**
- A thin `session` layer owns the one `OrbitClient` and turns its events into a small external store read by React hooks; components know only the hooks, so every screen is tested against an in-memory `FakeClient`.
- Storage is a new encrypted-at-rest `IdbStore` (IndexedDB plus a non-extractable WebCrypto key). Exactly one tab per browser profile may run the client (Web Locks), because `client-core` assumes a single writer.
- Own CSS on design tokens, hand-written service worker, in-repo QR encoder; no component library, no third-party origins.

**Tech Stack:** TypeScript 5.9.3 strict (as the other packages), React, Vite, `react-router`, Vitest with Testing Library and jsdom, `fake-indexeddb`, Playwright (Chromium) with axe. Pinned versions: `react` and `react-dom` 19.3.1, `@types/react` 19.3.3, `@types/react-dom` 19.3.0, `vite` 8.4.2, `@vitejs/plugin-react` 6.3.1, `react-router` 8.5.4, `vitest` 5.1.2, `@testing-library/react` 16.3.3, `@testing-library/user-event` 14.6.15, `@testing-library/jest-dom` 8.0.0, `jsdom` 31.1.0, `fake-indexeddb` 6.2.9, `@playwright/test` 1.63.0 (the version whose Chromium is pre-installed here), `@axe-core/playwright` 4.14.1, `@fontsource-variable/inter` 5.3.1, `jsqr` 1.4.0 (test only). If the first install shows a version conflict (for example Vitest with Vite 8), pick the nearest compatible release, pin it, and note it in the task report.

**Spec:** `docs/superpowers/specs/2026-12-10-orbit-05-web-client-design.md` (approved). Parent spec: `docs/superpowers/specs/2026-12-08-orbit-design.md` (§5.8, §5.12). Client API: `packages/client-core/README.md` and `docs/protocol.md` §10. Mockups: `docs/design/*.png`, `docs/design/*-mockup.html`, logo concept `docs/design/orbit-logo-concept.svg`.

## Global Constraints

- Conventions of plans 01 to 04 hold: AGPL-3.0-only, TS strict with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` (`tsconfig.base.json`), exact dependency versions, extensionless relative imports, ESM. `apps/web` is `"private": true`, name `@orbit/web`, scripts `dev`, `build`, `preview`, `typecheck`, `test` (Vitest: unit, component and dist checks) and `e2e` (Playwright).
- The UI never imports `@orbit/crypto` or `@orbit/protocol` except for the named uses: `sha256`, `toBase64Url`/`fromBase64Url` (fingerprint) and `ErrorCode` (error texts). All account and message logic goes through `OrbitClient`.
- A secret (password, recovery code, TOTP secret, session token) is never put in a URL, `localStorage`, `sessionStorage`, a log line, an error message or React state outside the component that needs it, and the recovery code and TOTP secret are dropped when that step unmounts. No `console.*` calls in `src/` (a test greps the build). No `dangerouslySetInnerHTML`; message text is rendered as text only (no link detection).
- No third-party script, font host, analytics or crash reporter; fonts come from `@fontsource-variable/inter` and are served from our own origin. The service worker never handles requests to the API origin or WebSockets.
- Fixed values:

  | Item | Value |
  |---|---|
  | Breakpoints | phone < 700 px, tablet 700 to 1200 px, desktop > 1200 px |
  | Touch targets | at least 44 px; no horizontal scroll down to 320 px; text in `rem`; `env(safe-area-inset-*)` respected |
  | Light tokens | background `#FAF8FF`, surface `#FFFFFF`, ink `#1E1638`, secondary text a muted violet-grey meeting AA, galaxy purple `#6A3DE8`, gradient `#3A1C9A` → `#6A3DE8` → `#C25FD6`, cosmic-blue accent `#4B6BFF` |
  | Dark tokens | background `#000000` (pure black on; `#0B0813` with it off), surfaces `#0B0813` to `#131020`, hairline `rgba(255,255,255,.07)`, text `#EEEAFB`, secondary `#A39BC2`, accent `#A88BFF` |
  | Contrast | every text and background token pair meets WCAG AA (4.5:1 body, 3:1 large text and UI parts) in light, dark and dark-with-pure-black-off |
  | Galaxy effects | CSS only; static SVG star layers; twinkle cycles 6 to 9 s; one shooting star every 10 to 15 s lasting under 1 s; animate only `opacity`, `filter`, `transform`; paused when the tab is hidden; off for reduced motion or Stars off; never behind text |
  | Appearance prefs (`localStorage`) | `orbit.theme` = `light` \| `dark` \| `system` (default `system`), `orbit.amoled` = `1` \| `0` (default `1`), `orbit.stars` = `1` \| `0` (default `1`) |
  | IndexedDB | database `orbit`, stores `kv` (key string → record) and `meta`; values AES-GCM 256, fresh 96-bit IV per write, additional authenticated data = the key string; key generated `extractable: false` |
  | Web Lock | name `orbit-account`; `BroadcastChannel` name `orbit-account` |
  | Erase confirmation | the user types the word `erase` |
  | Key fingerprint | SHA-256 of the identity key bytes, first 20 bytes, five groups of eight lowercase hex characters separated by single spaces |
  | Document title | `(n) Orbit` with the unread total n, `Orbit` when 0 |
  | PWA | `manifest.webmanifest` (`display: standalone`), icons 192, 512 and maskable 512 PNG generated from the SVG sources, `sw.js` at the origin root |
  | CSP | `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' <api origin> <api origin as ws/wss>; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (also a `<meta>` tag in `index.html` without `frame-ancestors`) |
  | e2e world | one worker, API on `127.0.0.1:8787`, web app on `http://127.0.0.1:4173` built with `VITE_ORBIT_API=http://127.0.0.1:8787` |

- Beta scope (spec §2): no Requests or Contacts tabs, no groups, files, receipts, typing, disappearing messages, push, linking, recovery login, change password, emoji picker or message search. Navigation is Chats, Devices, Settings only; nothing is shown disabled.
- A problem found in `client-core` is fixed in `client-core` (own commit, failing test named), never worked around in the UI.

## Decisions the plan makes beyond the spec

- The spike is a permanent test: `e2e/browser-core.spec.ts` loads `apps/web/spike/spike.html` through the Vite dev server (a dev-only entry, not in the build) and proves two `client-core` clients sign up, exchange a message and survive a reload in Chromium.
- The e2e "world" (real server and Postgres) is a worker-scoped Playwright fixture started inside the worker, with its own controllable server clock (as `client-core`'s test world), so tests can advance 30 s to get a fresh TOTP window. `playwright.config.ts` runs one worker and serves the built app with `vite preview`.
- The error-text table is keyed by every `ErrorCode` of `@orbit/protocol` plus the `OrbitErrorCode` extras; a test fails when a code has no text.
- Contrast is tested as a pure function over the custom properties parsed from `tokens.css`, in addition to axe in Chromium.
- Last-read positions are stored under `web/lastread/<username>` in the encrypted `kv` store (a conversation's value is the `cursor` of the last message read).

## Review Focus

1. **Two tabs or windows on one account.** A second tab, a duplicated tab, an installed PWA window and a tab restored after a crash must never run a second client over the same store. Tested in Tasks 6 and 16.
2. **Secrets in the wrong place.** Recovery code, TOTP secret, password and token appear only where needed: not in the URL, storage, the DOM after leaving the step, a log line or the built bundle's console calls. Tested in Tasks 9, 14 and 16.
3. **Storage that is missing, unreadable, full or blocked.** A cleared key, a corrupted value, a quota error, a rejected batch or a private window without IndexedDB must never produce a fresh account over existing data or a blank screen; the user sees what happened and the only destructive action is the typed erase. Tested in Tasks 3 and 6.
4. **Offline and reload mid-send.** A message queued offline, a reload before it is delivered, a reconnect, a restart in the middle of a send: shown once, delivered once, state accurate. Tested in Tasks 5, 11 and 16.
5. **Hostile text and tiny screens.** A 8 000-unit message, a 300-character unbroken word, RTL text, emoji with joiners, text that looks like HTML or a link, a 320 px wide screen with a large system font. Tested in Tasks 11 and 16.

---

### Task 1: Package skeleton and toolchain

**Files:**
- Create: `apps/web/{package.json,tsconfig.json,vite.config.ts,vitest.config.ts,index.html}`, `apps/web/src/{main.tsx,app/App.tsx,vite-env.d.ts}`, `apps/web/test/{setup.ts,smoke.test.tsx}`
- Modify: root `README.md` (layout list, the e2e prerequisites sentence), `pnpm-lock.yaml` (via install)

**Interfaces:**
- Produces: workspace package `@orbit/web` with `@orbit/client-core`, `@orbit/crypto`, `@orbit/protocol` as `workspace:*` dependencies and `@orbit/server` as a dev dependency; scripts as in Global Constraints; `src/app/App.tsx` exporting `App(): JSX.Element` (placeholder text `Orbit`); Vitest environment jsdom with `@testing-library/jest-dom` and `fake-indexeddb/auto` loaded in `test/setup.ts`; `tsconfig.json` extends the base with `lib: ["ES2022","DOM","DOM.Iterable"]`, `jsx: "react-jsx"`, `types: ["vite/client"]`.

- [ ] **Step 1: Write the failing test** `test/smoke.test.tsx` `renders the app shell`: render `<App />`, expect text `Orbit` in the document (jest-dom matcher).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test` — expect FAIL (package missing).
- [ ] **Step 3: Create the package** per the interfaces; `vite.config.ts` uses `@vitejs/plugin-react`, `build.target: 'es2022'`, `server.proxy` for `/v1` (including `ws: true`) to `http://127.0.0.1:8080`, and reads `VITE_ORBIT_API` (default empty = same origin) in a `src/config.ts` exporting `apiBase: string`.
- [ ] **Step 4: Run** `pnpm install`, then `pnpm --filter @orbit/web test`, `typecheck` and `build` (the build must emit `dist/index.html` plus hashed assets) — pass. `pnpm -r typecheck` still passes.
- [ ] **Step 5: Commit** `feat(web): package skeleton, Vite, React, Vitest`.

---

### Task 2: e2e infrastructure and the browser spike

**Files:**
- Create: `apps/web/playwright.config.ts`, `apps/web/e2e/{fixtures.ts,world.ts,totp.ts,browser-core.spec.ts}`, `apps/web/spike/{spike.html,spike.ts}`
- Modify: `apps/web/package.json` (scripts `e2e`, devDependencies), `README.md` (how to run the e2e: Postgres, `TEST_DATABASE_URL`)

**Interfaces:**
- Consumes: `@orbit/server` exports `app`, `hasher`, `testing/{clock,config,testdb}`; `@orbit/client-core` `createClient`, `createFetchTransport`, `MemoryStore`.
- Produces (`e2e/world.ts`): `startWorld(opts: { corsOrigin: string; port: number }): Promise<{ url: string; serverNow(): number; advance(ms: number): void; nextTotp(secretBase32: string): string; serverLog: string[]; close(): Promise<void> }>` (real Fastify app, own test database from `createTestDatabase`, a controllable server clock, an inline hasher, captured log). `e2e/totp.ts`: RFC 6238 `totpCode(base32Secret, atMs)` (independent implementation, same algorithm as `client-core`'s test helper). `e2e/fixtures.ts`: Playwright `test` with a worker-scoped `world` fixture (port 8787, CORS origin `http://127.0.0.1:4173`) and `expect`. `spike/spike.ts` exposes `window.runSpike(apiBase: string): Promise<{ ok: boolean; log: string[] }>` which creates two clients over `MemoryStore`, signs both up, sends a message from one to the other and resolves once the `message` event arrives.

- [ ] **Step 1: Write the failing test** `e2e/browser-core.spec.ts`: `client-core runs in Chromium` (open `/spike/spike.html` from the Vite dev server, call `runSpike(world.url)`, assert `ok`, the received body equals the sent one, no page `console` errors, no failed requests); `libsodium loads without unsafe-eval` (the same page with a CSP meta of `script-src 'self' 'wasm-unsafe-eval'` still passes).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web e2e` — expect FAIL.
- [ ] **Step 3: Implement** the world, the fixture, the config (`workers: 1`, `fullyParallel: false`, projects `chromium` with `executablePath` taken from `PLAYWRIGHT_CHROMIUM_PATH` when set, `webServer` entries for `vite` (dev, port 5173, used by the spike) and `vite preview` of `dist` on 4173 built with `VITE_ORBIT_API=http://127.0.0.1:8787`), and the spike page. Anything the spike exposes (WebAssembly loading, `WebSocket`, CORS, bundling `libsodium-wrappers-sumo`) is fixed here, in `client-core` if that is where it lies.
- [ ] **Step 4: Run** the e2e and `pnpm --filter @orbit/web typecheck` — pass.
- [ ] **Step 5: Commit** `test(web): Playwright infrastructure and client-core in Chromium`.

---

### Task 3: Encrypted `IdbStore`

**Files:**
- Create: `apps/web/src/storage/{idb-store.ts,crypto-key.ts,errors.ts}`, `apps/web/test/store-contract.ts`, `apps/web/test/{idb-store.test.ts,memory-store.contract.test.ts}`, `apps/web/e2e/idb-store.spec.ts`, `apps/web/spike/idb.html`, `apps/web/spike/idb.ts`

**Interfaces:**
- Consumes: `Store`, `StoreOp` from `@orbit/client-core`.
- Produces:
  ```ts
  export class StorageUnreadableError extends Error { readonly reason: 'missing_key' | 'decrypt_failed' | 'unavailable' }
  export class IdbStore implements Store {
    static open(name?: string): Promise<IdbStore>;   // default name 'orbit'; creates the key on first run; throws StorageUnreadableError('unavailable') when IndexedDB is missing or blocked
    get(key: string): Promise<string | undefined>;
    list(prefix: string): Promise<{ key: string; value: string }[]>;
    batch(ops: StoreOp[]): Promise<void>;
    close(): void;
  }
  export function eraseDatabase(name?: string): Promise<void>;   // deletes the database; resolves when no connection blocks it
  ```
  `test/store-contract.ts` exports `runStoreContract(name: string, make: () => Promise<Store>): void` registering the shared suite.

- [ ] **Step 1: Write the failing tests.** The contract (run for `MemoryStore` and `IdbStore` over `fake-indexeddb`): `get of a missing key is undefined`; `put then get`; `list returns only the prefix in ascending order` including keys with non-ASCII characters and one equal to the prefix; `list('') returns everything`; `batch applies puts and dels together`; `a batch with a failing op leaves nothing` (an op whose key is not a string, rejected before any write); `concurrent batches are each atomic`; `values with unicode, quotes and 100 KB round-trip`. `IdbStore` only (`idb-store.test.ts`): `values are not stored in the clear` (read the raw record: no plaintext substring, IV length 12); `two writes of one value differ`; `a record moved to another key fails to decrypt` (AAD) with `decrypt_failed`; `a deleted key record gives missing_key` for the next `get` of an existing record; `open on an unavailable IndexedDB rejects unavailable`; `batch durability option is strict` (spy on `transaction`); `eraseDatabase removes the data and a new open starts empty`; `close then use rejects`.
  `e2e/idb-store.spec.ts` runs a reduced contract (order, atomic batch, AAD, erase) inside the real browser engine through `spike/idb.html` (Chromium here; Firefox and WebKit projects are listed in the config but skipped when their browsers are not installed, and the README says which engines were tested).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- store` — expect FAIL.
- [ ] **Step 3: Implement.** `crypto-key.ts`: `loadOrCreateKey(db): Promise<CryptoKey>` (generates AES-GCM 256, `extractable: false`, stores it in `meta` under `key`; a database that has data but no key is `missing_key`, never a silent new key). `list` uses `IDBKeyRange.bound(prefix, prefix + '￿')`. One `readwrite` transaction per `batch` with `{ durability: 'strict' }`; a transaction error or abort rejects.
- [ ] **Step 4: Run** unit and e2e tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): encrypted IndexedDB store with shared Store contract`.

---

### Task 4: Design tokens, themes, fonts, logo, galaxy effects

**Files:**
- Create: `apps/web/src/styles/{tokens.css,base.css,effects.css}`, `apps/web/src/app/appearance.ts`, `apps/web/src/ui/brand/{logo-mark.svg,app-icon.svg,logo-mono.svg,wordmark.svg}`, `apps/web/src/ui/brand/{Logo.tsx,Stars.tsx}`, `apps/web/test/{contrast.test.ts,appearance.test.ts,stars.test.tsx}`, `apps/web/scripts/{contrast.ts}`
- Modify: `index.html` (inline-free: a tiny external `public/theme-init.js` that applies stored appearance before first paint), `src/main.tsx` (imports Inter and the styles)

**Interfaces:**
- Produces:
  ```ts
  export interface Appearance { theme: 'light' | 'dark' | 'system'; amoled: boolean; stars: boolean }
  export function loadAppearance(storage: Pick<Storage, 'getItem'>): Appearance;
  export function saveAppearance(storage: Pick<Storage, 'setItem'>, a: Appearance): void;
  export function applyAppearance(root: HTMLElement, a: Appearance, prefersDark: boolean): void;   // sets data-theme="light"|"dark", data-amoled, data-stars on <html>
  ```
  `tokens.css` defines the custom properties for `:root` (light), `[data-theme='dark']` (pure black) and `[data-theme='dark'][data-amoled='0']`. `scripts/contrast.ts`: `parseTokens(css: string): Record<theme, Record<string,string>>`, `contrast(fg: string, bg: string): number` (WCAG relative luminance). `<Logo variant="mark" | "wordmark" | "icon" size />`, `<Stars />` (the static SVG layers plus the twinkle and shooting-star elements).

- [ ] **Step 1: Write the failing tests.** `contrast.test.ts`: `contrast('#000','#fff')` is 21; for each of the three palettes every declared text/background pair in the test's pair list (primary, secondary, accent, own-bubble text on gradient start/middle/end, error, success, placeholder) meets its threshold (4.5 body, 3 for large text and UI parts), failing with the pair named. `appearance.test.ts`: defaults (`system`, amoled on, stars on); invalid stored values fall back to defaults; `system` follows `prefersDark`; amoled off sets `data-amoled="0"`; stars off or `prefers-reduced-motion` yields `data-stars="off"`; a round-trip through `saveAppearance`. `stars.test.tsx`: the star layers are `aria-hidden`, contain no text, animation-bearing elements use only the classes defined in `effects.css`, and `effects.css` animates only `opacity`, `filter` and `transform` (a regex over the `@keyframes` bodies), with a `@media (prefers-reduced-motion: reduce)` rule that disables them and a `[data-stars='off']` rule.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- contrast appearance stars` — expect FAIL.
- [ ] **Step 3: Implement.** Token names (used by every later task): `--bg`, `--surface`, `--surface-2`, `--border`, `--text`, `--text-2`, `--accent`, `--accent-contrast`, `--gradient`, `--bubble-in`, `--bubble-in-text`, `--bubble-out-text`, `--danger`, `--success`, `--shadow`, `--radius-s|m|l`, `--space-1..8`, `--tap` (44px). `base.css`: Inter variable font (imported from the package), `rem` sizes, focus ring, `prefers-reduced-motion`, safe-area padding utilities. Refine `docs/design/orbit-logo-concept.svg` into the four SVGs (full mark, simplified icon legible at 29 to 48 px, one-colour mark, wordmark lockup); no external references in the SVGs. `effects.css` per Global Constraints; `animation-play-state: paused` while `html[data-hidden]` (set from `visibilitychange` in `App`).
- [ ] **Step 4: Run** the tests, typecheck and `build` — pass. Save screenshots of the three palettes' token sheet through the e2e later (Task 16), not here.
- [ ] **Step 5: Commit** `feat(web): design tokens, themes, logo and galaxy effects`.

---

### Task 5: Session layer, `FakeClient`, hooks

**Files:**
- Create: `apps/web/src/app/{session.ts,hooks.ts,errors.ts,fingerprint.ts,last-read.ts,time.ts}`, `apps/web/src/test-support/fake-client.ts`, `apps/web/test/{session.test.ts,errors.test.ts,fingerprint.test.ts,last-read.test.ts,time.test.ts}`

**Interfaces:**
- Consumes: `OrbitClient`, `ClientEvents`, `Message`, `Conversation`, `AccountStatus`, `IdentityStatus`, `OrbitError`, `OrbitErrorCode` from `@orbit/client-core`; `Store` (for last-read); `ErrorCode`/`ERROR_STATUS` from `@orbit/protocol`.
- Produces:
  ```ts
  export type Phase = 'booting' | 'signed_out' | 'pending_signup' | 'signed_in' | 'other_tab' | 'storage_unreadable';
  export interface ConversationView { username: string; last: Message | null; unread: number; identity: 'trusted' | 'changed'; failed: number }
  export interface SessionState {
    phase: Phase; username?: string; connection: 'connecting' | 'online' | 'offline';
    conversations: ConversationView[]; unreadTotal: number; signedOutReason?: 'revoked' | 'replaced' | 'signed_out'; unreadableReason?: 'missing_key' | 'decrypt_failed' | 'unavailable';
  }
  export interface Session {
    getSnapshot(): SessionState; subscribe(fn: () => void): () => void;
    readonly client: OrbitClient;
    boot(): Promise<void>;                                   // client.init(); status(); start() when signed in; loads conversations
    setPhase(p: Phase, extra?: Partial<SessionState>): void;  // used by the boot and tab-lock code
    open(username: string | null): void;                      // the conversation on screen (marks it read)
    messages(username: string): MessageList;                  // { getSnapshot(), subscribe(), loadEarlier(): Promise<void>, hasMore: boolean }
    markRead(username: string): Promise<void>;
    dispose(): void;
  }
  export function createSession(deps: { client: OrbitClient; lastRead: LastReadStore; now?: () => number }): Session;
  export interface LastReadStore { get(u: string): Promise<string | undefined>; set(u: string, cursor: string): Promise<void> }
  export function describeError(e: unknown): string;          // user-facing text; unknown shapes give a generic text, never a stack or secret
  export const ERROR_TEXTS: Record<ErrorCode | OrbitErrorCode, string>;
  export function fingerprint(identityKey: string): string;   // Global Constraints format
  export function formatTime(at: number, now: number, locale?: string): string;  // time today, "Yesterday", weekday this week, otherwise date
  ```
  Hooks (`hooks.ts`): `useSession()`, `useSessionState()`, `useMessages(username)`, `useLayout()` is Task 7. `FakeClient` implements `OrbitClient` in memory (accounts, conversations, messages, `emit(event, payload)`, `receive(username, text)`, `failNextSend(reason)`, `setIdentity(username, status)`, `devices`, a call log).

- [ ] **Step 1: Write the failing tests.** `session.test.ts`: `boot with a signed-in account starts the client and loads conversations`; `boot signed out gives signed_out with the remembered username`; `boot pending_signup`; `an incoming message for another conversation raises unread and unreadTotal; for the open one it does not and marks it read`; `unread survives a new session over the same last-read store (a reload)`; `sent events update the delivery state of the message in the open list`; `a message is never listed twice when a message event repeats its id`; `connection events update the pill state`; `identityChanged flips the conversation to changed and refreshes`; `signedOut moves to signed_out with reason revoked and stops`; `replaced moves to other_tab`; `loadEarlier prepends older messages using the cursor and sets hasMore false at the end`; `snapshot identity is stable between unrelated events` (no needless re-renders); `dispose unsubscribes every client listener`. `errors.test.ts`: `every ErrorCode and OrbitErrorCode has a text`; `describeError maps OrbitError by code, rate_limited mentions the wait`; `an unknown value gives the generic text and never includes its message`. `fingerprint.test.ts`: known SHA-256 vector gives five groups of eight hex characters; different keys differ; invalid base64url throws `RangeError`. `time.test.ts`: today, yesterday, this week, older, at midnight, in another locale. `last-read.test.ts`: the `LastReadStore` over a `Store` uses keys `web/lastread/<username>`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- session errors fingerprint time last-read` — expect FAIL.
- [ ] **Step 3: Implement.** Refresh the conversation list from `client.conversations()` on `message` and `sent`, coalesced to one refresh per animation frame (injectable scheduler for tests); `useSyncExternalStore` for the hooks; the document-title update lives in `App` (Task 6). Texts are short, calm and name what the user can do.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): session layer, error texts, fingerprint, FakeClient`.

---

### Task 6: Boot, single-tab lock, app shell states, router

**Files:**
- Create: `apps/web/src/app/{boot.ts,tab-lock.ts,routes.tsx,AppProviders.tsx}`, `apps/web/src/screens/{OtherTab.tsx,StorageUnreadable.tsx,NotFound.tsx,Splash.tsx}`, `apps/web/src/ui/EraseDialog.tsx`, `apps/web/test/{tab-lock.test.ts,boot.test.tsx,shell.test.tsx,erase.test.tsx}`
- Modify: `apps/web/src/{main.tsx,app/App.tsx}`

**Interfaces:**
- Produces:
  ```ts
  export interface TabLock {
    acquire(): Promise<void>;            // resolves when this tab holds the lock; stays queued while another tab holds it
    onLost(fn: () => void): () => void;  // another tab took over (only possible through requestTakeover)
    requestTakeover(): void;             // asks the holder (BroadcastChannel) to stop its client and release
    release(): void;
    readonly held: boolean;
  }
  export function createTabLock(deps?: { locks?: LockManager; channel?: (name: string) => BroadcastChannel }): TabLock;
  export async function bootApp(deps?: { openStore?: () => Promise<Store>; tabLock?: TabLock; createClient?: (store: Store) => OrbitClient }): Promise<Session>;  // main.tsx entry: waits for the lock, opens IdbStore, builds client, session.boot(); maps StorageUnreadableError to phase storage_unreadable
  ```
  Routes: `/` (sign-in when signed out, chat list when signed in), `/create`, `/chats/:username`, `/devices`, `/settings`, `*` NotFound. `EraseDialog` props `{ open; onCancel(); onErase(): Promise<void> }` (the user must type `erase`; the confirm button stays disabled otherwise; the warning text from Global Constraints/§4.4; shown on the settings, signed-out sign-in, create-account block and storage-unreadable screens). `main.tsx`: `App` renders `Splash` while `booting`.

- [ ] **Step 1: Write the failing tests.** `tab-lock.test.ts` (fake `LockManager` and channel): `the first tab acquires at once`; `a second tab stays pending until the first releases`; `requestTakeover makes the holder release and the requester acquire`; `a holder closing its tab (lock dropped) lets the waiter acquire`; `acquire twice in one tab does not deadlock`; `without navigator.locks acquire rejects with a clear error`. `boot.test.tsx`: `a second tab shows OtherTab and does not open the store` (assert `openStore` not called); `Use Orbit here asks for takeover and then boots`; `a lost lock stops the client (stop called) and shows OtherTab`; `the server's replaced event shows OtherTab and does not reconnect`; `StorageUnreadableError(missing_key) shows StorageUnreadable with erase only (no sign-in form)`; `openStore failing for another reason shows a retry screen and never starts a client`. `erase.test.tsx`: `the confirm button is disabled until the word erase is typed (case-sensitive, trimmed)`; `confirm calls onErase once; a rejection shows the error and stays open`; `Escape and cancel call onCancel`; the dialog traps focus and restores it. `shell.test.tsx`: route table renders the right screen per path; unknown path renders NotFound; the document title follows `unreadTotal`; a `visibilitychange` sets and clears `html[data-hidden]`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- tab-lock boot erase shell` — expect FAIL.
- [ ] **Step 3: Implement.** `createTabLock` uses `navigator.locks.request('orbit-account', { mode: 'exclusive' }, () => new Promise(release => …))` and a `BroadcastChannel('orbit-account')` message `{ type: 'takeover' }`; the holder, on takeover, calls `session.client.stop()` through the `onLost` callback, releases the lock, and its UI becomes `other_tab`. `bootApp` never opens the store before the lock is held.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): boot, single-tab lock, shell states, erase dialog`.

---

### Task 7: Responsive layout and UI primitives

**Files:**
- Create: `apps/web/src/ui/{layout/{AppFrame.tsx,Rail.tsx,TabBar.tsx,useLayout.ts},Avatar.tsx,Button.tsx,TextField.tsx,Sheet.tsx,Toast.tsx,Pill.tsx,icons.tsx,CodeBoxes.tsx}`, `apps/web/src/styles/components.css`, `apps/web/test/{layout.test.tsx,primitives.test.tsx,code-boxes.test.tsx,avatar.test.ts}`

**Interfaces:**
- Produces:
  ```ts
  export type Layout = 'phone' | 'tablet' | 'desktop';
  export function useLayout(): Layout;                       // matchMedia at 700 and 1200 px, updates on change
  export function AppFrame(props: { list: ReactNode; main: ReactNode | null; details?: ReactNode; detailsOpen?: boolean; layout?: Layout }): JSX.Element;
  // phone: one of list/main/details at a time (main when set); tablet: rail + list + main, details slides in; desktop: rail + list + main + details
  export function Avatar(props: { username: string; size?: number }): JSX.Element;   // initials on a gradient chosen by hash(username); stable
  export function avatarHue(username: string): number;
  export function CodeBoxes(props: { length?: 6; value: string; onChange(v: string): void; disabled?: boolean; label: string }): JSX.Element;  // six digit boxes: typing, backspace, paste of 6 digits, arrows; inputMode numeric; autocomplete one-time-code
  ```
  Also `Button` (primary gradient, secondary, danger, min 44 px), `TextField` (label, error, `aria-describedby`, password reveal), `Sheet` (modal, focus trap, Escape, safe-area aware; full screen on phone), `Toast` region (`role="status"`), `Pill`, `icons` (inline SVG, `aria-hidden` unless labelled).
- [ ] **Step 1: Write the failing tests.** `layout.test.tsx` (mock `matchMedia`): `phone shows only the list until a conversation is open, then only the conversation with a back control`; `tablet shows rail, list and conversation and slides details in on demand`; `desktop shows all four columns`; `resizing across a breakpoint switches layout without remounting the conversation` (state preserved); the rail and the tab bar expose Chats, Devices, Settings with `aria-current`. `primitives.test.tsx`: `Button disabled does not fire`; `TextField links its error through aria-describedby and marks aria-invalid`; `Sheet traps focus, closes on Escape and restores focus`; `Toast announces politely`. `code-boxes.test.tsx`: `typing six digits calls onChange with them`; `backspace moves back`; `pasting "482 013" fills six boxes ignoring spaces`; `non-digits are rejected`; `arrow keys move focus`; has an accessible group label. `avatar.test.ts`: deterministic hue per username, initials from the first one or two characters, different for different names.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- layout primitives code-boxes avatar` — expect FAIL.
- [ ] **Step 3: Implement** with the tokens of Task 4; every interactive target at least `var(--tap)`; the phone composer area uses `visualViewport` (hook `useKeyboardInset()` in `useLayout.ts`) and `env(safe-area-inset-bottom)`.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): responsive frame and UI primitives`.

---

### Task 8: Sign-in screen and the remembered account

**Files:**
- Create: `apps/web/src/screens/SignIn.tsx`, `apps/web/test/sign-in.test.tsx`
- Modify: `apps/web/src/app/routes.tsx`

**Interfaces:**
- Consumes: `FakeClient`, `describeError`, `CodeBoxes`, `EraseDialog`, `Session`.
- Produces: `SignIn()` with the mockup layout (brand panel on wide screens, brand on top on phones): username, password with reveal, then the 6-digit code boxes, "Create account" link. When `phase` is `signed_out` with a remembered `username`: the username is fixed and shown as "Signed out as <username>", with a "Not you? Erase this browser" link opening `EraseDialog`.

- [ ] **Step 1: Write the failing tests.** `signing in calls login with the typed username, password and code, then shows the chat list`; `username is trimmed and lowercased for display and login`; `Continue is disabled until all three fields are filled and the code has 6 digits`; `invalid_credentials shows the text, clears the code and the password and keeps the username`; `invalid_totp (use the server code) keeps the password out of the DOM after the failure` (password input cleared); `rate_limited shows the wait and disables submit until it passes`; `network shows the offline text and keeps the fields`; `identity_required (a different account's data is here) shows the erase explanation`; `a remembered account fixes the username and offers erase`; `Enter submits`; `autocomplete attributes: username, current-password, one-time-code`; `Create account link goes to /create`; `while submitting the button shows progress and a second submit is ignored`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- sign-in` — expect FAIL.
- [ ] **Step 3: Implement.** The password is read from the form, passed to `login`, and never stored in state beyond the field; after any failure the password and code fields are cleared.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): sign-in screen`.

---

### Task 9: QR encoder and create-account flow

**Files:**
- Create: `apps/web/src/ui/qr/{qr.ts,QrCode.tsx}`, `apps/web/src/screens/CreateAccount.tsx`, `apps/web/src/screens/create/{StepAccount.tsx,StepAuthenticator.tsx,StepRecovery.tsx}`, `apps/web/test/{qr.test.ts,create-account.test.tsx}`

**Interfaces:**
- Produces:
  ```ts
  export function qrMatrix(text: string, opts?: { ecc?: 'L' | 'M' | 'Q' | 'H' }): boolean[][];  // byte mode, UTF-8, smallest version 1 to 10 that fits (default ecc 'M'), best of 8 masks; throws RangeError when the text does not fit
  export function QrCode(props: { text: string; label: string; size?: number }): JSX.Element;    // SVG, 4-module quiet zone, role="img" with the label, dark modules in --text colour on white
  ```
  `CreateAccount()`: route `/create`; steps Account (username, password, repeat password; client-side username rules same as the server's, password at least the minimum from `docs/protocol.md` §8), Authenticator (QR of `totp.otpauthUri`, the manual secret grouped in fours, 6-digit confirm), Recovery code (shown once, Copy, Download as `orbit-recovery-code.txt`, required "I've stored it" checkbox, then "Finish and open Orbit"). A beta notice on step 1 (no recovery exists yet; losing this browser's data loses the account). When the store already holds an account: a block with the explanation and `EraseDialog`.

- [ ] **Step 1: Write the failing tests.** `qr.test.ts`: `size is 17 + 4 × version`; `the three finder patterns and timing patterns are present`; `decodes with jsQR for: "HELLO", a 100-character otpauth URI, a 140-character URI with a 32-character secret, a URI with non-ASCII, the longest string that fits at 'M'` (render the matrix to an RGBA array at 8 px per module with a 4-module quiet zone and decode with `jsqr`); `deterministic output`; `RangeError when the text is too long`; `ecc levels change the size for the same text`. `create-account.test.tsx` (FakeClient): `step 1 validates username, password length and repeat match without any request`; `submitting step 1 calls signUpBegin and moves to the authenticator step with the QR and the manual key`; `wrong code (invalid_totp) stays on step 2 and clears the code`; `username_taken shows its text on step 1`; `signUpConfirm success moves to the recovery step showing the code from signUpBegin`; `Finish is disabled until the checkbox is ticked`; `Copy writes the code to the clipboard and Download makes a file with it`; `after Finish the recovery code is gone from the DOM and from every storage (localStorage, sessionStorage, the FakeClient's call log retains no copy in UI state)`; `leaving the step unmounts and drops the code and secret` (the component's state is unreachable after navigation: assert through an unmount and a re-render); `a reload during step 2 (status pending_signup) asks for the password again and continues with signUpConfirm; the QR is not shown again`; `a store holding an account shows the block with erase`; `no secret appears in the URL at any step`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- qr create-account` — expect FAIL.
- [ ] **Step 3: Implement** the QR encoder in this repository (Reed–Solomon over GF(256), version and format information, mask penalty scoring); no dependency. `jsqr` is a devDependency used by tests only.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): QR encoder and create-account flow`.

---

### Task 10: Chat list and new chat

**Files:**
- Create: `apps/web/src/screens/{ChatList.tsx,NewChat.tsx}`, `apps/web/src/ui/ConversationRow.tsx`, `apps/web/test/{chat-list.test.tsx,new-chat.test.tsx}`

**Interfaces:**
- Consumes: `useSessionState`, `useLayout`, `Avatar`, `Sheet`, `formatTime`.
- Produces: `ChatList()` (header with the app name and the "+" button, local search box, `All` and `Unread` filters, rows with avatar, username, last-message preview or `Failed to send` for a failed last message, time, unread badge, a changed-key dot; empty state "No chats yet" with a New chat button); `NewChat({ onClose })`: username field validated locally with `client-core`'s rules (normalised lowercase; not your own name), "Start chat" navigates to `/chats/<username>` without sending anything and without checking the server (the first send does).

- [ ] **Step 1: Write the failing tests.** `rows are ordered newest first and show preview, time and unread badge`; `search filters by username case-insensitively`; `the Unread filter lists only conversations with unread > 0`; `an outgoing last message is prefixed You:`; `a failed last message shows the failed marker`; `a changed identity shows the dot with an accessible label`; `the empty state offers New chat`; `clicking a row navigates to /chats/<username> and marks it open`; `the total unread appears in the tab badge and the title`; `a 200-character username-looking preview truncates without overflow` (class-based check); `NewChat rejects an invalid name, your own name and empty input with messages and no navigation`; `NewChat accepts Bob and goes to /chats/bob`; `Escape closes the dialog`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- chat-list new-chat` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): chat list and new chat`.

---

### Task 11: Conversation view and composer

**Files:**
- Create: `apps/web/src/screens/Conversation.tsx`, `apps/web/src/ui/{MessageBubble.tsx,Composer.tsx,DateSeparator.tsx,DeliveryMark.tsx}`, `apps/web/test/{conversation.test.tsx,composer.test.tsx,message-edge.test.tsx}`

**Interfaces:**
- Consumes: `useMessages`, `Session.open`, `FakeClient` (`failNextSend`, `receive`), `describeError`.
- Produces: `Conversation()` for `/chats/:username` (header with avatar, username and the connection pill, details toggle; end-to-end-encrypted notice; messages grouped by day with `DateSeparator`; incoming bubbles on the left, own bubbles on the right with the gradient; `DeliveryMark` clock for queued, one tick for sent, red mark with **Retry** and **Discard** for failed with the reason text; "Load earlier messages" button when `hasMore`; scroll sticks to the bottom for new messages unless the user scrolled up, then shows a "New messages" jump button). `Composer`: multiline textarea (Enter sends, Shift+Enter newline, on phones Enter inserts a newline and the send button sends), 8 000 UTF-16 unit limit with a counter near the limit, trims trailing whitespace, empty and whitespace-only cannot be sent, the draft is kept per conversation until sent, focus stays after sending.

- [ ] **Step 1: Write the failing tests.** `renders history oldest first with day separators`; `sending adds an own bubble immediately as queued, then sent after the sent event`; `a failed send shows the reason text with Retry; Retry calls client.retry and the bubble returns to queued; Discard calls client.discard and removes it`; `incoming message appears and, when the user is at the bottom, scrolls into view; when scrolled up it shows the jump button`; `Load earlier prepends without moving the viewport` (scroll anchor kept); `Enter sends and Shift+Enter inserts a newline`; `empty and whitespace-only text cannot be sent`; `8000 units sends and 8001 is blocked with the counter message and no request`; `a lone surrogate is blocked with a clear message` (client-core rejects it: the composer shows the mapped text); `the draft survives navigating away and back and is cleared after send`; `send errors (not_signed_in, invalid_request) show a toast`; `switching conversations does not show the previous one's messages`; `the connection pill shows Offline, will retry only while offline`. `message-edge.test.tsx` (Review Focus 5): `text that looks like HTML or a link renders as literal text` (no element, no anchor); `a 300-character unbroken word wraps inside the bubble` (CSS `overflow-wrap: anywhere` present); `RTL text sets dir="auto"`; `emoji with joiners and combining marks render intact`; `an 8 000-unit message renders in full`; `bubbles carry accessible names "You, 18:33, sent" / "<name>, 18:31"`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- conversation composer message-edge` — expect FAIL.
- [ ] **Step 3: Implement.** A new live incoming message is announced through a visually hidden `aria-live="polite"` region ("New message from <name>", never the text).
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): conversation view and composer`.

---

### Task 12: Contact details and the changed-key decision

**Files:**
- Create: `apps/web/src/screens/{ContactDetails.tsx,KeyChangedSheet.tsx}`, `apps/web/src/ui/{KeyChangedBanner.tsx,Fingerprint.tsx}`, `apps/web/test/{contact-details.test.tsx,key-changed.test.tsx}`

**Interfaces:**
- Consumes: `identity.status/accept/reject` through the session, `fingerprint`, `FakeClient.setIdentity`.
- Produces: `ContactDetails({ username })` (avatar, `@username`, state line "Key pinned on first message" or "Key changed", the pinned fingerprint, the beta line "Safety codes come later"; on phone a full-screen sheet, on desktop the right column); `KeyChangedBanner` on the conversation when the state is `changed`; `KeyChangedSheet({ username })` showing the pinned and the offered fingerprint one above the other, the line "Compare this with your contact through another channel before accepting.", **Accept new key** (`identity.accept(username, { expectedKey: <offered key shown> })`) and **Reject**; both with a confirm step in the sheet.

- [ ] **Step 1: Write the failing tests.** `contact details show the state and the pinned fingerprint in five groups`; `unpinned shows "No key yet"`; `a changed contact shows the banner in the conversation and the dot in the list`; `the sheet shows both fingerprints and they differ`; `Accept calls accept with expectedKey equal to the shown new key; on success the banner disappears and held messages appear`; `Reject calls reject; the banner stays and the queued messages show failed with identity_changed text`; `if another key replaces the offered one while the sheet is open, the sheet updates to the new fingerprint and a pending accept gets invalid_state: the UI explains that the key changed again and nothing was pinned` (FakeClient emits `identityChanged` then rejects the accept); `after reject, retry after a later accept works from the bubble`; `no raw key bytes are shown, only fingerprints`; `focus moves into the sheet and back to the banner`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- contact-details key-changed` — expect FAIL.
- [ ] **Step 3: Implement.** Poll nothing: the sheet re-reads `identity.status` on `identityChanged` and on open.
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): contact details and the changed-key decision`.

---

### Task 13: Devices and Settings

**Files:**
- Create: `apps/web/src/screens/{Devices.tsx,Settings.tsx}`, `apps/web/src/ui/AppearanceControls.tsx`, `apps/web/test/{devices.test.tsx,settings.test.tsx}`

**Interfaces:**
- Consumes: `devices.list/remove`, `account.logout`, `EraseDialog`, `appearance.ts`, `navigator.storage.persist/persisted`.
- Produces: `Devices()` (this device marked, other devices with creation date and **Remove**, with a confirm; a notice that linking another device comes later; errors via `describeError`); `Settings()` (Appearance: Theme Light/Dark/System, Pure black, Star effects, applied at once and saved; Account: username, **Sign out** (keeps data; says so), a persisted-storage line with the explanation when the browser refused persistence; Danger zone: **Erase this browser** with `EraseDialog`, whose confirmation calls `logout({ wipe: true })` and then reloads the app to the signed-out screen with a fresh database).

- [ ] **Step 1: Write the failing tests.** `devices lists this device and others with dates; self cannot be removed`; `Remove asks to confirm, calls devices.remove, and the row disappears; a failure shows the text and keeps the row`; `a list that cannot be verified (bad_response) shows an error state, not an empty list`; `settings theme choice applies data-theme and persists in localStorage`; `Pure black off sets data-amoled=0`; `Star effects off sets data-stars=off`; `System follows prefers-color-scheme changes live`; `Sign out calls logout without wipe and goes to the sign-in screen with the username remembered`; `Erase calls logout with wipe true only after typing erase, then eraseDatabase, then reloads`; `an erase whose logout fails because offline still erases locally and says the device may stay listed on the server` (decision: wipe proceeds; copy matches `docs/protocol.md` §10.9); `persist refused shows the warning line`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- devices settings` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the tests and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): devices and settings`.

---

### Task 14: PWA, service worker, security headers, build checks

**Files:**
- Create: `apps/web/public/{manifest.webmanifest}`, `apps/web/src/sw/{sw.ts,sw-core.ts}`, `apps/web/scripts/{build-sw.ts,make-icons.ts}`, `apps/web/src/app/{register-sw.ts,UpdateToast.tsx}`, `apps/web/test/{sw-core.test.ts,update-toast.test.tsx}`, `apps/web/test-dist/{dist.test.ts}`, `apps/web/deploy/headers.md`
- Modify: `apps/web/{vite.config.ts,index.html,package.json}` (the CSP `<meta>`, manifest link, build step, `check` of `dist`)

**Interfaces:**
- Produces:
  ```ts
  // sw-core.ts (pure, testable)
  export interface SwConfig { version: string; precache: string[]; apiOrigin: string }
  export function shouldHandle(req: { url: string; method: string; mode: string }, cfg: SwConfig, selfOrigin: string): boolean;  // GET, same-origin, not the API origin, not /v1/, not a websocket upgrade
  export function installAssets(cfg: SwConfig, caches: CacheStorage): Promise<void>;   // precache into `orbit-static-<version>`
  export function activate(cfg: SwConfig, caches: CacheStorage): Promise<void>;        // deletes older orbit-static-* caches
  export function respond(req: Request, cfg: SwConfig, caches: CacheStorage, fetchFn: typeof fetch): Promise<Response>;  // precache hit, navigations fall back to /index.html, never caches a response that is not in the precache list
  ```
  `register-sw.ts`: registers `/sw.js` in production only; a waiting worker shows `UpdateToast` ("Update available, reload"); reload sends `skipWaiting` only on the user's click. `scripts/make-icons.ts` renders the SVG sources to `public/icons/icon-192.png`, `icon-512.png`, `icon-maskable-512.png` (Chromium through Playwright). `deploy/headers.md`: the CSP of Global Constraints with the API origin placeholder, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Permissions-Policy` (camera, microphone, geolocation empty), `Cache-Control` for `sw.js` (no-cache) and hashed assets (immutable).

- [ ] **Step 1: Write the failing tests.** `sw-core.test.ts`: `shouldHandle is false for the API origin, /v1/ paths, POST, cross-origin and websocket URLs, true for same-origin static GETs`; `installAssets stores exactly the precache list`; `activate removes older versions and keeps the current`; `respond serves a precached asset offline and falls back to index.html for a navigation`; `respond never writes a non-precached response to the cache`; `a failed fetch for an unknown asset returns a network error, not a cached API reply`. `update-toast.test.tsx`: `appears when a waiting worker exists, reload posts skipWaiting once and reloads`. `test-dist/dist.test.ts` (runs `vite build` programmatically into a temp directory in `beforeAll`): `no inline <script> in index.html`; `no external origin appears in any built file` (allow-list: the API placeholder and `w3.org` SVG namespaces); `no console. call in the JavaScript bundles` (secret-leak guard); `manifest.webmanifest is valid (name, start_url, display standalone, three icons that exist)`; `sw.js exists at the root and lists every hashed asset and no API path`; `the CSP meta equals the Global Constraints policy minus frame-ancestors`; `libsodium WebAssembly is bundled or inlined and loadable under the CSP` (covered in Chromium by Task 2's second spike test).
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- sw-core update-toast dist` — expect FAIL.
- [ ] **Step 3: Implement.** `build-sw.ts` runs after `vite build`, hashes the file list into `version`, and writes `dist/sw.js` from `src/sw/sw.ts` (bundled by a second Vite entry with the manifest injected by `define`). The worker has no `console` calls.
- [ ] **Step 4: Run** the tests, `pnpm --filter @orbit/web build` and typecheck — pass.
- [ ] **Step 5: Commit** `feat(web): PWA, service worker, CSP and build checks`.

---

### Task 15: Assemble the app and wire the real client

**Files:**
- Modify: `apps/web/src/{main.tsx,app/{App.tsx,routes.tsx,boot.ts}}`, `apps/web/src/app/session.ts` (only wiring)
- Create: `apps/web/src/app/real-client.ts`, `apps/web/test/app-flow.test.tsx`

**Interfaces:**
- Produces: `createRealClient(store: Store): OrbitClient` = `createClient({ store, transport: createFetchTransport(apiBase) })`; `main.tsx` order: apply stored appearance, take the tab lock, open `IdbStore`, `createRealClient`, `createSession` with `IdbStore`-backed `LastReadStore`, `session.boot()`, render. `App` wires every screen of Tasks 8 to 13 into the router with `AppFrame`; signed-out users reach only `/` and `/create`; signed-in users on `/` see the chat list; `signedOut` returns to `/`.
- [ ] **Step 1: Write the failing test** `app-flow.test.tsx` (FakeClient, `MemoryRouter`, jsdom): `signed-out user reaches sign-in; after login the chat list shows`; `create account then land in the chat list`; `new chat to bob opens an empty conversation and sending shows the bubble`; `an incoming message raises the badge and the title`; `signing out returns to sign-in`; `a signedOut event while in a conversation returns to sign-in with the revoked notice`; `phone layout: list → conversation → back`; `deep link /chats/bob while signed out goes to sign-in and, after login, to the conversation`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- app-flow` — expect FAIL.
- [ ] **Step 3: Implement** the wiring and the redirect rule for deep links (`state.from`, no secrets in the URL).
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test`, typecheck and build — pass; open the built app against a running local server once and confirm sign-up and a message by hand (report what was seen).
- [ ] **Step 5: Commit** `feat(web): assemble screens and connect the real client`.

---

### Task 16: End-to-end scenarios, accessibility and screenshots

**Files:**
- Create: `apps/web/e2e/{app.spec.ts,offline.spec.ts,tabs.spec.ts,storage.spec.ts,a11y.spec.ts,layout.spec.ts,helpers.ts}`

**Interfaces:**
- Consumes: the `world` fixture, `totp.ts`, the built app on `http://127.0.0.1:4173`.
- Produces: `helpers.ts`: `signUpThroughUi(page, world, name): Promise<{ username; password; recoveryCode; totpSecret }>` (fills the three steps, reads the manual key and the recovery code from the DOM, computes codes with `world.nextTotp`), `signInThroughUi`, `sendThroughUi`.

- [ ] **Step 1: Write the failing tests.**
  - `app.spec.ts`: `two users sign up in two browser contexts, exchange messages both ways and see delivery ticks`; `history and unread survive a reload`; `sign out and sign in again on the same browser keeps history`; `removing another device: user B logs in a second client in a separate context, Devices shows it, Remove signs that client out`; `a stranger's first message creates the conversation`; `erase this browser then sign up again as someone else works; before erase, creating another account is blocked with the explanation`.
  - `offline.spec.ts` (Review Focus 4): `a message sent while offline shows queued, survives a reload, and is delivered exactly once after going online`; `the connection pill appears offline and disappears online`; `the app shell loads offline after the first visit (service worker)`; `API requests are never served from the service worker cache` (a request log).
  - `tabs.spec.ts` (Review Focus 1): `a second tab shows the other-tab screen and sends no request to the API`; `closing the first tab lets the second take over and start`; `Use Orbit here moves the session and the first tab shows the other-tab screen`; `no two WebSockets are open for one account at any time` (server-side count from the world log).
  - `storage.spec.ts` (Review Focus 3): `deleting the key record from IndexedDB shows the unreadable screen with erase only and no sign-in form`; `corrupting a value shows the same`; `erasing from that screen restores a working sign-up`; `a quota error on write (stubbed) shows an error and the message stays queued after reload`; `IndexedDB blocked (private window stub) shows the unavailable screen`.
  - `a11y.spec.ts`: axe (`wcag2a`, `wcag2aa`, `wcag21aa`) has zero violations on sign-in, create account (all three steps), chat list, conversation, contact details, key-changed sheet, devices, settings, other-tab, in light, dark and dark-with-pure-black-off; keyboard-only: tab order reaches every control, sheets trap focus; `prefers-reduced-motion` stops the star animations (computed style).
  - `layout.spec.ts`: projects at 320, 390, 820, 1280 px: no horizontal scroll on every screen; touch targets at least 44 px (bounding boxes of buttons and inputs); the phone shows one column, the tablet three, the desktop four; a 300-character unbroken word and an 8 000-unit message stay inside the bubble; the composer is visible with a simulated keyboard (viewport shrink); screenshots of sign-in, create account, chats, conversation, contact details at 390, 820, 1280 px in light and dark are attached to the report as artifacts (not compared).
  - Secrets check (Review Focus 2) in `app.spec.ts`: after sign-up, neither the recovery code nor the TOTP secret nor the password appears in `localStorage`, `sessionStorage`, the page URL history, the document text outside the recovery step, any IndexedDB record in the clear, or any page `console` message.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web e2e` — expect FAIL for the new specs.
- [ ] **Step 3: Fix** what the scenarios expose: UI defects in `apps/web`, protocol or client problems in `client-core` (own commit each, failing test named). No test is skipped to get green.
- [ ] **Step 4: Run** `pnpm --filter @orbit/web e2e` twice for stability, then `pnpm -r typecheck && pnpm -r test` — pass.
- [ ] **Step 5: Commit** `test(web): end-to-end scenarios, accessibility and layout checks`.

---

### Task 17: Documentation and CI

**Files:**
- Create: `apps/web/README.md`
- Modify: root `README.md` (package list: `apps/web` - `@orbit/web`), `docs/superpowers/roadmap.md` (plan 05 state), `.github/workflows/*.yml` (an `e2e` job following the existing job pattern: Postgres service, `pnpm --filter @orbit/web exec playwright install --with-deps chromium`, build, `pnpm --filter @orbit/web e2e`)

**Interfaces:** documentation only; the text states what the code does, so read the final `apps/web` source and tests before writing.

- [ ] **Step 1: Write `apps/web/README.md`:** what the beta is and is not (spec §2 non-goals); run it (`pnpm --filter @orbit/web dev` with the server on 8080, `ORBIT_CORS_ORIGINS`, `VITE_ORBIT_API`); build and host it (static files, the headers in `deploy/headers.md`); storage (what is encrypted and what is not: key names visible, no protection against script in the origin); the one-tab rule; sign out versus erase and why there is no "trust this browser" yet; the fingerprint stand-in for safety codes; browsers tested (Chromium; list any engine not run); known limitations (no recovery, one account per browser profile, no notifications, no virtualised message list); test commands (`test`, `e2e`, Postgres and `TEST_DATABASE_URL` note).
- [ ] **Step 2: Update the root README and the roadmap** (plan 05 done, beta state).
- [ ] **Step 3: Add the CI `e2e` job**; confirm the existing jobs still pass locally (`pnpm -r typecheck && pnpm -r test`).
- [ ] **Step 4: Run** `pnpm -r typecheck && pnpm -r test` and `pnpm --filter @orbit/web e2e` — pass.
- [ ] **Step 5: Commit** `docs: web client README, roadmap and CI e2e job`.
