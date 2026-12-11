# Orbit plan 06: linking and recovery (design)

Status: approved by the owner, 2026-12-11.
Parent spec: `2026-12-08-orbit-design.md` §5.3 to §5.5. Protocol reference: `docs/protocol.md` (§8 server, §10 client).

## 1. Intent

Today an Orbit account lives in exactly one browser. A browser that has never held the account gets
`identity_required` at sign-in and cannot be used. Losing that browser's data loses the account, which the create
screen states as a beta warning.

Plan 06 makes an account usable on more than one device and lets it survive the loss of a device:

- **Linking:** a device that is already signed in approves a new one, which receives the identity key and the
  contacts.
- **Recovery:** with no other device left, the recovery code brings the identity and the contacts back.

It also closes the three `client-core` gaps that belong to this area (`docs/protocol.md` §10.9 items 13, 14, 15).

## 2. Goals, non-goals, anti-goals

**Goals**

1. Link a new browser from a signed-in one by typing a short code, on any browser, without a camera.
2. Recover with the recovery code in both situations:
   - **R1:** the user still knows the password and has the authenticator. The other devices stay signed in.
   - **R2:** the password or the authenticator is lost. This resets both and signs every other device out; the
     server's `recovery/start` and `recovery/finish` already do this.
3. Bring the contacts back on link and on recovery: the usernames, their pinned identity keys and their states. The
   backup grows to carry them, and every device keeps it up to date.
4. Let a signed-in user make a new recovery code. This is needed after R2, for accounts made before this plan, and
   when the old code may be exposed.
5. Close §10.9:
   - **13:** an own-list high-water mark, so a hostile server cannot get an older list re-signed.
   - **15:** a device row from a login whose reply was lost.
   - **14:** an offline erase that leaves a live device on the server.

**Non-goals** (later plans, owner's choice of option 1)

- A fresh identity under the same username, for someone who lost every device and the recovery code.
- "This device was lost or stolen, reset my keys": identity-key rotation. This belongs with plan 07's trust work.
- QR scanning to approve a link (approach B). It can be added on top later.
- Temporary (untrusted) browsers.
- Message history on new or recovered devices. The parent spec excludes it.
- Groups. They don't exist yet.

**Anti-goals** (a failure even if the flows work)

- The server, or anyone who controls it, can get a device into the account's signed list, or read the identity key,
  without the user typing the code shown on that device.
- A secret (identity key, backup key, recovery code, link code, password, TOTP secret, token) lands in a URL, web
  storage, a log line, an error message, or React state outside the component that needs it. Plan 05's Global
  Constraints still hold in full.
- A dead end with no explanation. A user who signs in on a new browser and has neither another device nor the code
  must be told plainly that this browser can't open the account, and why.
- Old beta accounts break. An account made before this plan keeps working; it can only lack the contact backup
  until the user makes a new recovery code.

## 3. Constraints

- Everything from plan 05's Global Constraints: no secret in URL or storage outside the encrypted store, no
  `console.*` in `src/`, no `dangerouslySetInnerHTML`, no third-party script or host, the service worker never
  handles API or WebSocket requests, and one tab runs the client.
- `client-core` stays platform-neutral (`platform-rules` test).
- Crypto comes only from `@orbit/crypto` primitives. Every new construction gets its own domain-separation label
  in `docs/protocol.md` §2.
- The server never learns the link code and holds no key that can sign a device list (§8.8 stays true).
- The server stays hostile-safe: every new reply is validated by the client (`bad_response`), as §10.9 item 20
  requires.
- 64 devices per account; envelopes and backups keep their existing limits. The backup box stays at most 4 MiB.

## 4. Approaches considered

| | Approach | Trade-off | Decision |
|---|---|---|---|
| A | The new device signs in, shows a 12-character code and posts a link request. A signed-in device types the code, checks it against the pending requests and sends the encrypted identity bundle. | Works everywhere with no camera, and typing forces the user to check. Needs two new server route pairs, and the user types 12 characters. | **Chosen by the owner.** |
| B | A, plus scanning a QR code on the new device. | Saves typing on phones. Needs camera permission and a QR decoder; the browsers' built-in detector is missing in Firefox and iOS Safari, so typing is needed anyway. | Later add-on. |
| C | The old device provisions the new one, with no password or TOTP step on the new device. | One less step, but it breaks the spec's rule that every device signs in with password and TOTP, and it needs a new kind of server login. | Dropped. |

## 5. Design

### 5.1 States of a new browser after sign-in

`login` no longer refuses an empty store. With no identity in the store, it signs in to the server and stores the
account with `setup: 'identity'`: a token and a device id, but no identity key and no prekeys. The device is not
in the signed list, so nobody can send to it.

`status()` reports the new state. The client does not `start()` in this state. Every consumer treats it as signed in
but not started: the web app routes it to "Link this browser" and never to the sign-in screen. *(Our call.)*

From there exactly one of these happens:

- **Link** (§5.2): the identity arrives from another device.
- **Recover R1** (§5.3): the user types the recovery code and the identity comes from the backup.
- **Give up:** the user signs out. This deletes the device on the server.

In the second and third cases the device then runs the existing login completion (§10.7): it uploads keys and
publishes a list that names itself. It may do that because it now holds the identity key.

A store that holds another account still answers `identity_required`. The rule of one account per browser is
unchanged.

### 5.2 Linking

**New device.**

1. It generates an X25519 key pair (`linkKey`) and 60 random bits, shown as the code: 12 characters of Crockford
   base32 in three groups of four. The private key and the code stay in memory only, never in the store. A reload
   starts a new request.
2. It posts a link request with:
   - its public key;
   - a MAC over `(username, deviceId, publicKey)`, keyed by a key derived from the code.

   The server learns neither the code nor anything that lets it check a guess faster than brute force within the
   request's lifetime.
3. It shows the code and waits, polling for the answer.

**Approving device**, which is signed in, holds the identity and is in the list:

1. Devices → "Link a device" → the user types the code.
2. It reads the account's pending link requests from the server and finds the one whose MAC verifies under the
   typed code. No match gives "No device is waiting with that code"; nothing is sent.
3. It builds the link bundle:
   - the identity private key;
   - the backup key, if it holds one;
   - the contacts (§5.4);
   - the own-list high-water version.
4. It encrypts the bundle to the request's public key with a fresh ephemeral X25519 key. The encryption key is
   derived from the X25519 secret **and** the code, so a server that swapped the public key still could not read
   the bundle.
5. It posts the sealed bundle addressed to the request's device id. It does **not** publish a list. It shows
   "Sent", then "Linked" once the account's list names the new device (it re-reads the list while the screen is
   open).

**New device on receipt:**

1. It decrypts the bundle.
2. It checks that the identity private key matches the account's public identity key. The public key is read from a
   verified source: the server's `GET /v1/devices` list must verify under it, at a version not below the bundle's
   high-water mark. (The list does not name this device yet: the device adds itself in the next step.)
3. It stores the identity, contacts, backup key and high-water mark in one batch, and continues with the normal
   login completion (§10.7): keys upload, then it publishes a list that adds itself. It may, because it now holds
   the identity key: the approver's check of the code is what made that safe.

   *(Our call, so that no link can leave a ghost.)* A new browser that reloads or loses the reply before it has
   stored the bundle is still unlisted. It simply posts a new request with a new code, and an abandoned attempt is
   swept (below). A listed device that holds no identity can never arise.

**Server: a link mailbox.** New routes, all Bearer:

- **Post a request** (only from a device that is not in the signed list): at most one open request per device; a new
  one replaces the old.
- **List the account's open requests** (only for listed devices).
- **Post a sealed bundle to a device** that has an open request (only from listed devices). This closes the request.
- **Fetch the bundle** (the requesting device only). The bundle stays until it expires or the device posts a new
  request, so a lost reply can be fetched again.

Requests and bundles expire after 10 minutes. There is a small cap on open requests per account and a per-account
rate limit. The routes, their shapes, size limits and error codes are §8.2 additions to `docs/protocol.md`, and the
builder names them.

**Unlisted devices expire.** The exact rule *(our call)*: a periodic sweep deletes every device created more than
60 minutes ago that is not named in the account's current signed list. Earlier membership does not count: a device
dropped from the list is meant to be gone anyway. This bounds abandoned link attempts and closes §10.9 item 15, the orphan
device from a lost login reply.

A signed-in device whose list publish keeps failing for an hour is deleted too. It gets `401`, which `client-core` reports as the
existing `signedOut` event, not as an error. It keeps its identity and can sign in again. That case is rare and harmless.

### 5.3 Recovery

**R1: password and authenticator known.**

1. After the new-browser sign-in (§5.1), the user chooses "Use your recovery code instead".
2. The device reads `GET /v1/backup`, derives the backup key from the code and decrypts the backup.
3. It checks that the identity key matches, then continues like a link: it stores everything, completes setup and
   publishes a list that adds itself.

The other devices stay signed in and keep working. Devices the user no longer has can be removed on the Devices
screen.

A wrong code is checked locally and costs no server attempt. A code that decrypts a backup for a different identity
is refused as `bad_response`.

**R2: password or authenticator lost.**

1. The sign-in screen offers "Forgot your password or lost your authenticator?". The user types the username and
   the recovery code.
2. The client calls `recovery/start`, decrypts the backup and shows the new authenticator QR, the same step as
   sign-up.
3. The user sets a new password and confirms a code.
4. The client calls `recovery/finish` with fresh keys, a list naming only the new device, and the re-encrypted
   backup. The list version is the server's `deviceListVersion` + 1, which the server enforces. It must also be
   above the backup's high-water mark, otherwise the client refuses (`bad_response`): a server that reports a low
   version is caught.
5. The screen says clearly, before step 4, that every other device will be signed out.

Afterwards the code still works (the server keeps it), and the user is urged to make a new one (§5.5).

### 5.4 Backup and contacts

The backup becomes version 2:

- the identity private key;
- the contacts: username, pinned identity key and `updatedAt`. Contacts without a pinned key are left out. Every
  restored contact is `trusted` under its pinned key. A contact that was `changed` restores its old pin; the next
  message under the new key raises the change again. *(Our call.)*
- the own-list high-water version.

Messages, sessions, prekeys and settings stay out of it. A v1 backup still restores, with the identity only.

Every device that holds the backup key reads, decrypts, merges, re-encrypts and uploads the backup when the contacts
change (a new pin, an accepted change) and after it publishes an own list, so the high-water mark in the backup
stays current. There is no contact removal today, so no tombstones are needed. `ContactRecord` gains `updatedAt`
(stored records without it read as 0). Uploads are debounced, and run at the next `start()` if pending. `version_conflict` means
re-read, merge and retry.

**Merge rule** *(our call; a pin is never chosen by timestamp)*:
- A contact only in the backup is added.
- A contact this device has keeps this device's pin and state.
- If the backup holds a different pin for it, this device's pin is written back. The backup is advisory and the
  live device is the authority.
- The high-water mark takes the maximum.

**Backup version high-water mark.** The device also remembers the highest backup version it has read or written. A
`GET /v1/backup` below it is `bad_response`, so a hostile server cannot replay an older backup.

The backup key is stored in the encrypted store's `account` record:

- at sign-up, from now on;
- when linking, if the approver had it;
- at recovery, derived from the code.

A device without the backup key does not upload. Settings says the contact backup is off and offers two ways to turn
it on:
- "Enter your recovery code": derives the key locally and checks it by decrypting the backup;
- "Make a new recovery code" (§5.5).

This covers accounts from before this plan, devices linked from such an account (they get no key, *our call*), and a
device that missed the new key (§5.5).

### 5.5 New recovery code

Settings → "Make a new recovery code".

1. The user enters the password.
2. The client generates a code and derives the new recovery auth key and backup key.
3. It re-encrypts the backup and calls `PUT /v1/recovery`.
4. It shows the code once, on the same screen as sign-up's step 3, with the same "stored it safely" confirmation.

The old code stops working. Other devices still hold the old backup key, so they can't upload any more. The new
backup key is sent to them as an own-device message over the existing end-to-end sessions (a new inner content type
that is never shown as a chat message). Every upload is read-decrypt-merge-write (it reads `GET /v1/backup` and
decrypts it before merging), so a device still holding the old key fails to decrypt, does not upload, and waits for
the new key; it never overwrites the backup under the old key.

The key message is accepted only from a device of the account itself, as authenticated by the existing session and
own-list verification. A device that never gets it (offline past envelope expiry, or no session) shows "Contact backup
is off" in Settings, and the user types the new code there (§5.4).

### 5.6 The §10.9 gaps

- **13, high-water mark.** The account stores the highest own-list version it has verified. It is also carried in
  link bundles and the v2 backup. A list below it, or no list once one has been seen, is `bad_response`. Where no mark exists yet (an account from
before this plan, or a v1 backup), the first verified list sets it: trust once, then pin. This is a documented
limitation. *(Our call.)* A hostile
  server that offers an old list to be re-signed is refused before anything is signed.
- **15, orphan device.** Closed by the server's expiry of unlisted devices (§5.2).
- **14, offline erase.** "Erase this browser" first tries the list publish and the device delete. If either fails,
  the dialog says that the server could not be reached, that this browser will stay in the device list until it is
  removed from another device, and asks whether to erase anyway. `client-core` reports whether the server calls went
  through, so the app can ask.

### 5.7 Web screens

**Sign-in on a new browser** leads to "Link this browser":

- the code in large, spaced characters;
- one line: "On a device where you're signed in, open Devices → Link a device and type this code";
- a waiting indicator;
- "Use your recovery code instead" (R1);
- "Sign out".

When neither works, the screen says: "Without another signed-in device or your recovery code, this account can't be
opened here."

**Sign-in screen:** adds "Forgot your password or lost your authenticator?", which opens R2.

**Devices:**
- "Link a device": a code field and a result, success or "no device is waiting with that code";
- the list shows devices waiting for a link as "Waiting to link".

**Settings:**
- the contact backup state (on, or off with the reason);
- "Make a new recovery code".

**Create account:** the beta note "There is no account recovery yet" is replaced. Step 3 now says the recovery code
restores the account and contacts.

**Erase:** the offline warning from §5.6.

## 6. Left to the builder

- Route names, request and response shapes, limits and error codes for the link mailbox. The KDF inputs and labels
  for the code MAC and the bundle key, within §5.2's rules. All are documented in `docs/protocol.md`.
- Whether the new device learns of the bundle by polling (every 2 to 3 seconds while the screen is open) or through
  a WebSocket frame. Polling is fine.
- The `client-core` API names for the new calls:
  - link request and wait;
  - approve link;
  - recovery R1;
  - recovery R2 begin and finish;
  - new recovery code;
  - the erase report.

  The new `status()` value is the builder's to name as well.
- How the new backup key reaches other own devices (§5.5): a new inner content type over the existing own-device
  sessions is the expected route.
- Copy and layout, within plan 05's design language and accessibility rules (focus on step change, 44 px targets,
  axe-clean).

## 7. Testing expectations

- **client-core:**
  - unit tests per flow;
  - hostile-server tests for every new reply, including a swapped link public key, a list below the high-water mark
    and a backup for another identity;
  - a two-device scenario: link, then messages reach both.
- **Server:**
  - route tests and limits;
  - expiry of unlisted devices;
  - only unlisted devices may post requests;
  - only listed devices may list or answer them.
- **Web:**
  - unit tests per screen;
  - Chromium e2e: sign up in context A, sign in in context B, link with the code, then A and B both receive a
    message from C;
  - R1 in a fresh context;
  - R2 in a fresh context, after which A is signed out;
  - a new recovery code; the offline-erase warning.
