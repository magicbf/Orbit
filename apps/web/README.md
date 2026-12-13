# @orbit/web

The browser client of Orbit, an end-to-end encrypted messenger: a React single-page app, built with Vite, that runs
`@orbit/client-core` in the browser and installs as a PWA. It is a beta: it signs you up, signs you in, links more
browsers, recovers an account and lets you exchange one-to-one text messages with the real Orbit server. It is built from static files only.

## What the beta is and is not

Included: sign-up in three steps (account, authenticator with QR code and manual key, one-time recovery code), sign-in
with password and 6-digit code, a chat list with local search and unread badges, conversations with delivery state and
retry or discard of failed messages, new chat by username, contact details with the pinned-key state, the changed-key
decision (accept or reject), the device list (remove another device, link a new browser), settings (appearance, sign
out, contact backup and recovery code, erase this browser), connection state, and a light and a dark theme.

Linking and recovery:

- **Link this browser.** Signing in on a browser that does not hold the account's identity shows a link code
  (`XXXX-XXXX-XXXX`). On a signed-in device, Devices has a "Link a device" form: type the code there and the new
  browser finishes on its own. A device that has not joined yet reads "Waiting to link". The same screen offers "Use your
  recovery code instead".
- **Recover** (`/recover`, linked from sign-in as "Forgot your password or lost your authenticator?"): the recovery code,
  then a new authenticator and password, then the account opens. Every other device is signed out.
- **Settings, Contact backup.** Shows whether this browser keeps the contact backup up to date; "Enter your recovery
  code" turns it on again and "Make a new recovery code" shows the new code once.
- **Erase** warns when the server cannot be reached ("Erase anyway" or "Cancel"); the browser then stays in the device
  list until it is removed from another device. The recovery code restores the account and its contacts, not messages.

- **Requests.** A message from someone you have no chat with waits as a request, after the server's signed record of
  that name has been checked. On a phone the Requests tab lists them; on a tablet or desktop a Requests section sits
  above the chats. Open one (`/requests/:username`) to read it, then Accept, Delete or Block (asks first; the other
  person is not told). Settings, "Blocked people" lists blocked names with Unblock. Replies to an accepted contact go
  by the sealed route, so the server does not learn who sent them.
- **Safety codes.** Contact details, "Verify safety code" opens "Safety code with <name>": 60 digits in 12 groups of 5 and a
  QR code of them (shown only; there is no camera access). Compare the digits in person or on a call, then "I compared
  the numbers" marks the contact verified ("Mark as not verified" undoes it). A "Verified" mark shows in the details and
  the conversation header; a changed key clears it and the warning says you had verified the contact.
- **Read receipts.** When a contact you have accepted reads your message, its mark turns into two ticks labelled
  "Read". Receipts go only to accepted contacts, never to requests or blocked names.
- **Typing.** "typing…" shows under the contact's name in the conversation header for 6 seconds after their last signal,
  and clears when their message arrives. Typing signals go only to accepted contacts you already have a session with.
- **Photos.** "Attach photo" in the composer (or paste) opens a preview with "Add a caption", "Send" and "Cancel". The photo is
  redrawn in the browser (upright, longest side at most 2048 px, JPEG, no EXIF or other metadata, transparency on white),
  encrypted and uploaded; the receiver downloads it in the background and keeps it on the device. A bubble shows
  "Loading photo…" while it downloads and "Photo didn't load" with "Retry" if it fails; opening it shows the full-screen
  viewer with "Save" (`orbit-photo-YYYY-MM-DD.jpg`) and "Close". A stranger's photo shows as "Photo" in Requests and is
  downloaded only after Accept. The chat list previews the caption, or "Photo".
- **Settings, Privacy.** Two switches, both on by default and kept in step on your own devices: "Send read receipts"
  (when it is off, you don't see when others read your messages either) and "Show typing" (off sends and shows no
  typing). Reading on one of your devices also marks the chat read on the others.

Not included (later plans, see [the roadmap](../../docs/superpowers/roadmap.md)): other files, video, groups, disappearing messages, push notifications, native apps,
change password, an emoji picker, search inside messages, display names and avatars (initials only). Their controls are not shown at all.
Navigation is Chats, Devices and Settings.

## Run it

Start the server (see the root [README](../../README.md#running-the-server)) with the dev origin allowed, then the dev
server:

```
ORBIT_CORS_ORIGINS=http://127.0.0.1:5173 pnpm --filter @orbit/server start   # listens on 8080
pnpm --filter @orbit/web dev                                                  # http://127.0.0.1:5173
```

The dev server proxies `/v1` (HTTP and WebSocket) to `http://127.0.0.1:8080`, so with `VITE_ORBIT_API` unset the app
talks to the server through the page's own origin. To use a different API origin, set `VITE_ORBIT_API` to its absolute
URL and list the page's origin in `ORBIT_CORS_ORIGINS`. The dev server has no Content-Security-Policy and no service
worker.

## Build and host it

```
VITE_ORBIT_API=https://api.orbit.example pnpm --filter @orbit/web build
```

`build` writes `dist/`: static files, plus `sw.js` at the root. Serve them from any static host, send `index.html` for
every path that is not a file (except `/v1/`), and set the response headers in [deploy/headers.md](deploy/headers.md)
(the Content-Security-Policy, caching rules and the rest). Notes:

- The Content-Security-Policy `<meta>` tag is baked into production builds only. It names the API origin the build was
  made with. The header must carry the same policy plus `frame-ancestors 'none'` (a meta tag cannot carry that).
- Build with an absolute `VITE_ORBIT_API`. An empty or path-only value works: the app resolves it against
  `location.origin`, and the policy then has `connect-src 'self'` only, which relies on CSP Level 3 letting `'self'`
  cover `ws:` and `wss:` to the same host. An absolute origin lists the API and its `wss:` twin explicitly.
- The API must allow the app's origin in `ORBIT_CORS_ORIGINS` when the two differ.
- The service worker caches the app's static files so the shell opens offline. It never handles requests to the API
  origin, `/v1/` paths or WebSockets, and caches no message or API reply. A new version waits until you press "Reload" in
  the update notice; it is never applied behind your back.
- Fonts (Inter) are served from the app's own origin. There is no third-party script, font host, analytics or crash
  reporter.

## Where data lives

Orbit keeps its state (keys, contacts, messages, the outbox) in IndexedDB, database `orbit`, through `IdbStore`, the
`Store` that `client-core` asks for. Each value is encrypted with AES-GCM 256 under a key the browser holds as a
non-extractable `CryptoKey` in the same database, with a fresh IV per write and the record's key name as authenticated
data. Limits of this, plainly:

- Key names are visible (for example which usernames you have chats with, and message counts per conversation), and so
  are record sizes. Only the values are encrypted.
- The encryption key sits in the same browser profile as the data. It stops casual reading of the files on disk and
  copying a value between records. It does not protect against anyone who can run script in the app's origin (an XSS
  hole, a malicious extension with page access): that code can ask the browser to decrypt. The strict CSP and the lack
  of third-party code are there to keep such script out; they are not a substitute for a trusted device.
- Appearance choices (`orbit.theme`, `orbit.amoled`, `orbit.stars`) are in `localStorage`. No secret is ever put in
  `localStorage`, `sessionStorage` or a URL.
- Settings asks the browser to keep the data (`navigator.storage.persist()`) and shows whether it agreed. A browser that
  clears site data takes your keys and history with it, and there is no recovery of that (see below).

## One tab runs the client

`client-core` holds ratchet state in memory and assumes it is the only writer of its store, so one tab at a time runs
the account. A tab takes the Web Lock `orbit-account`; another tab shows "Orbit is open in another tab" with a "Use
Orbit here" button, which asks the holder (over a `BroadcastChannel` named `orbit-account`) to stop and release. A
browser without Web Locks cannot run Orbit.

## Sign out and erase

- **Sign out** unregisters this device on the server and removes this device's token, device id, ratchet sessions and
  prekeys, held (key-change) records and queued envelopes (they are encrypted again after the next sign-in). It keeps
  your identity, contacts, messages and the outbox on this browser. The sign-in screen remembers the username (never
  the password). Signing in again needs the password and an authenticator code.
- **Erase this browser** (Settings, Danger zone; you type `erase` to confirm) wipes the IndexedDB database and asks the
  server to remove this device. It cannot reach the server when offline: the local data is erased anyway, and the
  device may then stay listed on the server until you remove it from another device (protocol section 10.9). Appearance
  choices are kept. Erased data cannot be restored.

There is no "trust this browser" option. A new browser cannot sign in to an existing account yet, so erasing the only
browser that holds an identity loses the ability to use that account's history and keys.

## Fingerprints stand in for safety codes

Safety-code verification arrives in plan 07. Until then, contact details show the pinned identity key as a fingerprint:
the first 20 bytes of the SHA-256 of the identity key, as five groups of eight lowercase hex characters. Compare it
with your contact over another channel if you want to check a key. When a contact's key changes, messages to and from
them are held until you accept or reject the new key.

## Browsers tested

End-to-end tests run in Chromium only in the development environment. The storage contract test
(`e2e/idb-store.spec.ts`) is also configured for Firefox and WebKit through Playwright projects, and those projects
skip when the browser is not installed; they have not been run here. Firefox, Safari (WebKit) and Edge are targets but
are untested end to end. The iOS keyboard handling (the visual viewport shrinking when the keyboard opens) is covered
by unit tests only, not on a real device.

## Known limitations

- No account recovery and no way to move an account to a second browser or device. One account per browser profile.
- No notifications. Unread counts show in the chat list and in the page title while the tab is open.
- The message list is not virtualised; very long conversations render all loaded messages.
- The "Star effects" setting hides the starry background. With the setting on, the animation stops (the stars stay,
  drawn still) when the device asks for reduced motion, and pauses while the tab is hidden.
- Message text is shown as plain text; links are not detected.

## Tests

```
pnpm --filter @orbit/web test    # Vitest: unit, component and dist checks (no database needed)
pnpm --filter @orbit/web e2e     # Playwright, Chromium, real server and Postgres
```

The end-to-end run needs Postgres 16 and `TEST_DATABASE_URL` (see "Dev database" in the root README) and a Chromium
that Playwright can start (`PLAYWRIGHT_CHROMIUM_PATH` selects another binary). Run `pnpm --filter @orbit/web exec
playwright install --with-deps chromium` once on a machine without one. The run builds the app against
`VITE_ORBIT_API=http://127.0.0.1:8787`, serves it on port 4173 (and the dev-only spike pages on 5173), and starts the
Orbit server on 8787 inside the Playwright worker with a fake clock. Those ports must be free. The tests include axe
accessibility checks, layout checks down to 320 px width and a check that no secret reaches storage or the console.

Licensed under AGPL-3.0-only.
