# Orbit (Chat): Design

Date: 2026-12-08
Status: Approved by owner

## 1. Intent

Orbit is a free, public, end-to-end encrypted messenger for anyone who wants
top-tier privacy, at the level enthusiasts expect from Signal or Threema. It
runs on iOS, Android and the web, all tied to one account.

"Keep out everyone" is the threat model: outside attackers, network observers,
governments, and the people running Orbit's own servers. The server must never be
able to read messages, and should learn as little as possible about who talks to
whom.

## 2. Goals, non-goals, anti-goals

### Goals (first release)

- Username-only accounts: no phone number, no email.
- Password plus mandatory TOTP two-step login, compatible with Google
  Authenticator and other TOTP apps.
- A recovery code, shown once at sign-up.
- One-to-one chats and group chats.
- Photos and files.
- Disappearing messages (per-chat timer).
- Read receipts and typing indicators, each switchable off.
- Push notifications that carry no content and no sender.
- Safety-code verification of contacts (QR scan or comparing numbers).
- Multiple devices per account: phones and web browsers.
- iOS, Android and web clients.
- Fully open source.

### Non-goals (not in the first release)

- Voice and video calls. Dropped by decision.
- Phone-number or email sign-up, or contact discovery from an address book.
- Server-side message history. A new device does not get old messages.
- Stories, channels, bots, payments, a desktop app.
- Post-quantum key agreement. The protocol carries a version number so PQXDH
  (ML-KEM) can be added later without breaking existing users.

### Anti-goals (failure even if it "works")

- The server, its operators or its database can read any message, attachment,
  profile name, avatar, contact list or group membership.
- Home-made cryptographic primitives. We use audited libsodium primitives only,
  and follow Signal's published protocol specifications for how they are combined.
- Requiring any real-world identifier to use Orbit.
- Ads, trackers, third-party analytics, or crash reporters that phone home by
  default.
- Push notifications that reveal message content or sender to Apple or Google.
- Silent key changes. If a contact's identity key changes, the user is told.
- A server that can quietly add a device to someone's account and read their
  messages (see 5.4).

## 3. Constraints

- Free to use, so running costs must stay low. No per-user paid services such as
  SMS.
- Development happens in a Linux cloud container. The server, the crypto core,
  the web app and Android can be built and tested here. iOS builds need the
  owner's Mac with Xcode.
- Outside this repo, the owner must supply:
  - Apple and Google developer accounts
  - APNs and FCM push credentials
  - a domain and hosting
  - an independent security audit before public launch
  - a privacy policy
- Everything is open source. License: AGPL-3.0 (builder's call, matching Signal;
  the owner may change it).

## 4. Approaches considered

| Approach | Summary | Trade-off | Decision |
|---|---|---|---|
| **A. One TypeScript codebase** | React Native (Expo) for iOS and Android, React for web, Node and Postgres server, one shared TypeScript crypto/protocol core on libsodium | One language, one crypto core, fastest to working apps. Our protocol implementation needs an independent audit. | **Chosen** |
| B. Rust core with native apps | Rust core (possibly libsignal), separate Swift, Kotlin and web UIs | Strongest posture, several times the work | Rejected for now. A's core sits behind a clean interface so it can be swapped for Rust later. |
| C. Flutter | One Dart UI for all platforms | Weak web support, less mature crypto libraries | Rejected |

## 5. Design

### 5.1 Repository layout

A pnpm workspace monorepo:

```
packages/crypto       Primitives wrapper + X3DH, Double Ratchet, Sender Keys, safety codes
packages/protocol     Wire formats (versioned), message/control types, encoding
packages/client-core  Account, session, sync and messaging logic shared by all clients;
                      storage and transport behind interfaces
apps/server           Node (Fastify) + Postgres + S3-compatible blob store
apps/web              React web client
apps/mobile           Expo / React Native app for iOS and Android
docs/                 Specs, protocol description, threat model
```

`client-core` holds all logic that is not UI. Each app supplies a storage
adapter (encrypted SQLite on mobile, IndexedDB on web) and the libsodium build
for its platform: `libsodium-wrappers-sumo` on web and Node,
`react-native-libsodium` on mobile.

### 5.2 Cryptography

All primitives come from libsodium:

- X25519 (key agreement)
- Ed25519 (signatures)
- XChaCha20-Poly1305 (authenticated encryption)
- HKDF over HMAC-SHA-256, or BLAKE2b
- Argon2id (password hashing)
- a CSPRNG

Protocols follow Signal's public specifications:

- **X3DH** to start a session with an offline recipient. The recipient's
  material is an identity key, a signed prekey, and optional one-time prekeys.
- **Double Ratchet** for every pairwise session (one session per device pair).
  It handles out-of-order and skipped messages, with a cap on stored skipped keys.
- **Sender Keys** for groups. Each member device has a sender-key chain per
  group, distributed to other members over pairwise sessions. Keys rotate
  whenever membership changes.
- **Safety codes.** Each contact pair gets a numeric fingerprint and a QR
  derived from both identity keys. Scanning marks the contact as verified. If a
  verified contact's identity changes, sending is blocked until the user
  acknowledges the change.

Every ciphertext and every wire message starts with a protocol version byte.

The crypto package ships with tests:

- known-answer vectors for every primitive
- round-trip tests for the protocols
- out-of-order, replay and tamper tests

### 5.3 Accounts, login and two-step

- **Username:** 3–32 characters from `a–z 0–9 _`, case-insensitive, unique.
  Fixed for the first release.
- **Password:** never sent to the server in the clear.
  1. The client fetches a per-user salt.
  2. It derives `authKey = Argon2id(password, salt)`.
  3. It sends `authKey` over TLS.
  4. The server stores `Argon2id(authKey, serverSalt)`.

  For unknown usernames the server returns a deterministic fake salt (an HMAC
  of the username under a server secret), so salt lookups can't be used to
  probe which usernames exist. OPAQUE is a possible later upgrade.
- **TOTP:**
  - follows RFC 6238: SHA-1, 6 digits, 30 seconds, ±1 step of tolerance, which
    is what Google Authenticator expects
  - enrolled during sign-up by scanning a QR (`otpauth://` URI) and confirming
    one code; mandatory for every account
  - the secret is encrypted at rest on the server with a server key
  - each code works once (no replay within its window)
  - attempts are rate-limited per account
- **Recovery code:** 24 characters from a base32 alphabet (about 120 bits),
  generated on the device and shown once. It derives two keys:
  - a **recovery auth key**, whose hash the server stores. It lets the user
    reset their password and re-enroll TOTP.
  - a **backup key**, which never leaves the client. It encrypts the key backup
    (5.5).
- **Device sessions:** a successful login gives the device a random 256-bit
  token, which the server stores only as a hash. The user can list and revoke
  devices from any of their devices.
- **Sign-up abuse:** free anonymous sign-up invites spam. Defences:
  - each IP prefix is limited to a few sign-ups per hour, enforced with
    counters held in memory only
  - sign-up requires a lightweight proof-of-work, solved by the client
  - messages from people not in your contacts arrive in a "message requests"
    area

### 5.4 Devices and linking

- An account has one long-term **identity key pair**, shared by all its
  devices. Each device has its own signed prekey, one-time prekeys and
  device ID.
- The account's **device list is signed by the identity key**. Before
  encrypting to anyone's devices, a client verifies the list's signature. This
  stops the server from injecting a device.
- Messages are encrypted separately to every device of the recipient, and to
  the sender's own other devices, so those stay in sync.
- **Linking a new device (default path):**
  1. The new device logs in with password and TOTP.
  2. It shows a QR code containing a one-time public key.
  3. An existing device scans it, then sends the identity key pair, contacts,
     groups and settings to the new device, encrypted to that one-time key and
     relayed by the server.
  4. The existing device signs a new device list that includes the new device.
- **Recovery path:** used when no other device is left.
  1. The user logs in with password and TOTP, or resets both with the recovery
     code.
  2. The client downloads the encrypted key backup and decrypts it with the
     backup key.
  3. Contacts, groups and the identity key come back, so safety codes stay the
     same. Old messages are not recovered.
- **Every device and the recovery code lost, but password and TOTP still
  known:**
  - The user can keep the username with a **fresh identity key**.
  - Contacts see a safety-code change.
  - Groups are lost; other members must re-add the user.
  - If the password or TOTP is lost as well, the account cannot be recovered.
    The UI says this plainly at sign-up.
- **Device lists carry a version counter.**
  - Clients reject any list older than the newest one they have seen, so the
    server cannot replay a list that still includes a removed device.
- **Revoking a device:** two levels.
  - *Remove device* (the normal case, e.g. a phone that was wiped and sold).
    The server drops the device's token and queue, and a new signed device list
    without it is published.
  - *"This device was lost or stolen, reset my keys."* Because every device
    holds the identity key, a stolen device could still sign device lists. This
    option therefore also **rotates the identity key**:
    - the user's other devices get the new key through the linking channel
    - the backup is re-uploaded
    - contacts see a safety-code change and verified contacts must verify again
    - groups receive new sender keys
- **Temporary web devices:** a browser the user did not choose to trust is
  removed from the device list automatically on logout, on tab close, or after
  24 hours without activity, whichever comes first.
- **Web-only accounts are allowed.** Signing up on the web forces "trust this
  browser" for that first device, which then acts as a full device: it signs
  device lists, approves links and holds the backup key.
- **Approving a link without a camera:** for a desktop browser approving a
  link, the new device's QR also shows a short code that can be typed
  instead.

### 5.5 Encrypted key backup

The backup is a single blob on the server. It contains the identity key pair,
the contact list (usernames, verification states, profile keys), group state
and settings. It is encrypted with XChaCha20-Poly1305 under the backup key.

Each device keeps the backup key in secure storage and re-uploads the backup
whenever contacts, groups or settings change. The server cannot read it.

### 5.6 Messaging and the server's view

- Clients connect over TLS 1.3 to a WebSocket, which delivers messages in real
  time. Sending uses HTTP; the WebSocket delivers queued envelopes to the device
  and receives acknowledgements. (Plan 03 chose this; see
  `2026-12-08-orbit-03-message-relay-design.md`.)
- The server keeps a **per-device queue of opaque envelopes**. An envelope is
  deleted when the device acknowledges it, or after 30 days.
- **Sealed sender:**
  - The sender's identity is inside the encrypted payload, not on the envelope.
  - Sends to a recipient go to an endpoint that does not authenticate the
    sender. They must carry the recipient's **delivery token**: a value derived
    from the recipient's profile key, which only their contacts hold.
  - Strangers start with an authenticated "first contact" send. That send is
    rate-limited and lands in message requests.
- **Groups exist only on clients.** The server never stores group IDs or member
  lists. A group message is one Sender-Key ciphertext, wrapped in a sealed
  envelope for each member device.
  - Group control messages (create, add, remove, rename) travel the same way.
    Every member's client keeps the group state.
  - Groups are capped at 256 members in the first release.
- **Group rules:**
  - The creator is the first admin.
  - Admins can add and remove members, rename the group, change its avatar and
    disappearing timer, and promote or demote admins. Any member can leave.
  - Group state is a **signed, versioned record**. Each change is signed by the
    admin who made it and states the version it replaces. Clients apply a change
    only if the author is an admin in the state it replaces.
  - When two changes claim the same base version, the one with the lower hash
    wins. The losing admin's client re-applies its change on top, if it is still
    allowed.
  - So two admins removing each other at once leaves one of them in, and every
    member ends up with the same state.
- **Contacts and profile keys:**
  - A "contact" is anyone you started a chat with, accepted a message request
    from, or share a group with. Every contact holds your profile key, and so
    your delivery token.
  - Joining a group shares your profile key with all its members (pairwise and
    encrypted), so group traffic stays sealed.
  - Accepting a message request shares your profile key back.
  - Blocking someone, or being in a group with someone who is removed, rotates
    your profile key. The new key is re-sent to all remaining contacts, so the
    removed person's cached delivery token stops working.
- **Profiles:** the display name and avatar are encrypted under the user's
  profile key, which is shared only with contacts. The server stores the
  ciphertext.
- **Attachments:**
  1. The client encrypts the file under a random key.
  2. It uploads the ciphertext to the blob store through a short-lived upload
     URL.
  3. The message carries the blob ID, the key and a hash of the ciphertext.
  4. Blobs expire after 30 days.

  Uploads are limited to 100 MB per file, and images are stripped of
  EXIF/location data before encryption.
- **Disappearing messages:** the timer is set per chat with a synced control
  message. Each client deletes the message locally once the timer runs out,
  counting from when the message is read (or delivered, for the sender's
  copy). The UI says honestly that this cannot stop screenshots.
- **Read receipts and typing indicators:** sent as encrypted control messages.
  If a user turns read receipts off, they neither send nor see them.
- **What the server stores:**
  - username, password verifier, encrypted TOTP secret, recovery verifier
  - devices: public keys, prekeys, signed device list, push token, token hash
  - queued envelopes and encrypted blobs
  - the encrypted key backup and encrypted profile
  - rate-limit counters

  It keeps no IP address logs, no message metadata after delivery, and no
  "last seen" data.
- **Account deletion is in the first release.** Deleting an account removes
  everything the server holds for it. The username is retired permanently and
  never reissued, so nobody can impersonate a former user.

### 5.7 Push notifications

- APNs (iOS), FCM (Android) and Web Push (browser) receive only a content-free
  "wake up" signal. The app then fetches envelopes over the WebSocket and
  builds the notification on the device.
- **What a notification shows (owner's decision): generic now, previews later.**
  - In the first release every notification reads "Orbit: New message", with
    no sender and no text, on every platform. There is no Notification Service
    Extension, and there is no second crypto implementation in Swift.
  - Android may show the sender's name if the user turns it on, because there
    the app can decrypt in the background with the shared core.
  - Sender and preview text are a later setting, built once the core has been
    audited. Doing that on iOS needs a Notification Service Extension with its
    own decryption code that shares ratchet state with the app.

### 5.8 Clients

- **Shared screens:**
  - sign-up and login (with TOTP enrollment and the recovery code screen)
  - chat list, chat view, message requests
  - new chat by username or QR
  - group create and edit
  - contact info with safety code
  - devices list with link and revoke
  - settings: privacy toggles, disappearing default, app lock, change password,
    a reminder that a recovery code exists (the code itself is never stored and
  can't be shown again; the user can generate a new one, which replaces the
  old one and re-encrypts the backup)
- **Mobile:**
  - local database is SQLCipher (encrypted SQLite), with its key in
    iOS Keychain or Android Keystore
  - optional app lock with PIN or biometrics
  - screenshot blocking (Android `FLAG_SECURE`) and a blurred app-switcher
    preview
- **Web:**
  - data lives in IndexedDB, encrypted under a non-extractable WebCrypto key
  - a "trust this browser" choice: if not trusted, all data is wiped on logout
    or when the tab closes
  - a strict Content-Security-Policy, no third-party scripts, Subresource
    Integrity, and reproducible builds with published hashes
  - the web app is documented as the lower-assurance client, because the
    server delivers its code on every visit
- **Responsive web: the web app is the first release on every device**
  (owner's decision). Native iOS and Android apps come later, so the website
  must be fully usable on phones, tablets and desktops. Mockups are in
  `docs/design/web-responsive.png` and `docs/design/web-desktop.png`.
  - **Phone (under 700 px):**
    - one screen at a time
    - the chat list has a bottom tab bar (Chats, Requests, Contacts, Settings)
    - a conversation opens full screen with a back arrow
    - contact details open as a full-screen sheet
    - the composer stays above the on-screen keyboard
  - **Tablet (700–1200 px):** rail, chat list and conversation side by side;
    contact details slide in from the right.
  - **Desktop (over 1200 px):** rail, chat list, conversation, and contact
    details all visible.
  - **On every size:**
    - touch targets of at least 44 px
    - respects safe areas (notches, home indicator)
    - works in portrait and landscape
    - no horizontal scrolling down to 320 px wide
    - supports system text size and reduced motion
  - **Installable as a Progressive Web App:** a manifest and icons, so users
    can add Orbit to their home screen and it opens full screen like an app.
    The service worker caches only the app's own static files, never messages.
  - **Supported browsers:** the current and previous major versions of Safari
    (iOS and macOS), Chrome (Android and desktop), Firefox and Edge.
  - **Notifications on the web use Web Push,** with the same content-free
    "New message" signal. On iPhone and iPad, Apple only allows web push for a
    site added to the home screen (iOS 16.4 or later). The app explains this
    and offers to install itself.
- **Look:** see 5.12, Visual direction.

### 5.9 Deployment

Docker Compose runs the server, Postgres and MinIO (S3-compatible storage). The
web app is served as static files. Configuration comes from environment
variables, and secrets are never committed. Hosting and domains are the owner's.

### 5.10 Scale

The first release targets one server node: up to tens of thousands of users,
connected over WebSockets to that one node, with delivery queues in Postgres.

Delivery to a connected socket goes through a small internal "notify device"
interface. Moving to several nodes later (for example with Postgres
LISTEN/NOTIFY or Redis pub/sub) then only means changing that interface, not
the protocol or clients.

### 5.12 Visual direction (owner's decision)

**Overall feel.** Light theme, elegant and simple, with galaxy purple as the
signature colour. Lots of white space, soft shadows and rounded shapes, and a
calm, premium feel. Colour is used sparingly so the purple and its gradients
stand out.

**Palette.** Proposed values, to be tuned against the logo:
- Background: very pale lavender-white, about `#FAF8FF`. Surfaces and cards are
  white.
- Main text is a deep ink violet (about `#1E1638`). Secondary text is a muted
  violet-grey.
- **Galaxy purple** (about `#6A3DE8`) is the main colour. It's used for buttons,
  your own message bubbles, links and selection.
- The **signature gradient** runs from deep violet (`#3A1C9A`) through galaxy
  purple (`#6A3DE8`) to a nebula orchid-pink (`#C25FD6`), with an optional
  cosmic-blue accent (`#4B6BFF`). It's reserved for the logo, the splash
  screen, onboarding, and occasional highlights such as your own bubbles or
  the send button.
- Status colours (error, warning, verified) are softened so they sit well with
  the purple palette. Every text colour must meet WCAG AA contrast.
- Light is the default theme. A dark theme ships in the first release (below).

**Dark theme (owner's decision): AMOLED black with a subtle galaxy.** The
mockup is in `docs/design/web-dark.png` and `docs/design/web-dark-mockup.html`.
- **Appearance settings:**
  - Theme: Light, Dark, or System (follows the device). New users start on
    System.
  - Pure black (AMOLED): on by default.
  - Star effects: on by default.
  - Reduce motion: follows the device.
- **Colours:**
  - The background is pure black `#000`, so OLED pixels switch off.
  - Cards, panels, inputs and incoming bubbles are near-black violet (about
    `#0B0813`–`#131020`) with a hairline border (`rgba(255,255,255,.07)`).
  - With pure black off, the background becomes `#0B0813` and surfaces step up
    one shade.
  - Text is `#EEEAFB`, secondary text `#A39BC2`, and the accent is a lighter
    purple (`#A88BFF`) for contrast. Every text colour must meet WCAG AA on its
    background.
  - Your bubbles keep the signature gradient, with a soft purple glow.
- **Galaxy effects:** subtle, never annoying.
  - **Stars:** tiny static stars (white with a hint of lavender, pink and blue)
    and two faint nebula glows in opposite corners. They appear only where the
    background shows through: behind the conversation, empty lists, the
    sign-in screen and settings. Never behind text; bubbles, cards and inputs
    are opaque.
  - **Twinkle:** a handful of slightly brighter, four-point stars twinkle on
    slow cycles of 6–9 seconds.
  - **Shooting star:** a faint one crosses the conversation background about
    once every 10–15 seconds, lasting under a second.
  - **Glow:** unread badges and the send button get a soft glow.
  - **Performance and battery:**
    - effects are pure CSS: static SVG star layers, with animations limited to
      `opacity`, `filter` and `transform`
    - no canvas, and no work on every frame in JavaScript
    - animations pause when the tab is hidden
  - **They switch off automatically** when the "Star effects" setting is off,
    the device asks for reduced motion, or the browser reports a low-power or
    data-saving mode where it can. The static stars stay in each case.
- The logo, avatars and the gradient work unchanged on black.

**Logo.** A creative, detailed mark with gradients:
- At the centre is a planet or galaxy core: a sphere shaded with the signature
  gradient.
- A tilted **orbital ring** circles it, like a planet's ring.
- A **mail envelope** travels along the ring, orbiting the core.
- **Triangle-shaped arrowheads** sit on the ring and point the way the envelope
  is moving, to show motion and delivery.
- Gradients give depth, for example a ring that passes behind the planet at the
  back and in front at the front.

**Chosen concept (owner's decision): the "encrypted network" globe with a
dramatic perspective ring.** The reference file is
`docs/design/orbit-logo-concept.svg`.
- **The sphere** is a purple globe:
  - latitude and longitude grid lines
  - a few glowing nodes joined like a constellation, suggesting messages
    travelling securely around the world
  - a lit rim, a soft atmospheric glow, and a glossy highlight at the top left
- **The ring is drawn in strong 3D perspective:**
  - steep tilt (about −24°)
  - thin and faded where it passes behind the globe; thick, bright and fully
    saturated in front
  - a subtle highlight along its upper edge
  - a soft shadow cast across the globe
- **The triangle arrows are sized by distance:** two large ones in front and two
  small, faded ones behind. All point the same way round the orbit.
- **The envelope** rides the front of the ring, sized for its distance, with a
  short trail of dots behind it.
- **Sparkles** around the mark are larger near the viewer and smaller far away.

The concept file is a sketch. The builder refines it into the final artwork
(cleaner curves, balanced proportions) without changing the idea.

**Logo deliverables:**
- A full detailed mark for the splash screen, onboarding and website.
- A **simplified app icon** that stays clear at 29–48 px on iOS, Android and
  the browser tab.
- A one-colour version for monochrome uses such as the Android notification
  icon.
- A horizontal **"Orbit" wordmark** lockup.

Logos are built as vector SVG first and exported to every platform size.

**Typography.** One clean, modern sans-serif with excellent legibility (for
example Inter or a similar open-licensed face), used for both the UI and the
wordmark. The wordmark may get custom letter-spacing or a subtle ring detail.

**Motion.** Subtle only:
- a short orbit animation of the envelope on splash and while sending
- gentle transitions elsewhere
- system "reduce motion" settings are respected

### 5.13 Testing

- **Crypto:** vectors plus property-style tests (see 5.2).
- **Server:** integration tests against a real Postgres, covering:
  - sign-up, TOTP, login and replay rejection
  - recovery
  - device lists
  - queues, sealed sender and rate limits
- **`client-core`:** two or three simulated clients talking through a real
  server, covering 1:1 chats, groups, membership changes, linking, recovery,
  disappearing messages and safety-number changes.
- **Web:** end-to-end Playwright tests with two browsers chatting. They run
  at three viewport sizes, a phone (390×844 with touch, using Playwright's
  iPhone and Pixel device profiles), a tablet (1180×820) and a desktop
  (1440×900), in Chromium and WebKit.
- **Mobile:** the app builds for Android here, with a smoke test on an emulator
  if one is available. iOS is built on the owner's Mac.

## 6. Decided by the owner

- Public, free, top-tier privacy. The threat model includes Orbit's own
  operators.
- Username only, plus a recovery code. No phone number or email.
- Two-step login with Google Authenticator-compatible TOTP.
- First release covers 1:1 and group chats, photos and files, disappearing
  messages, content-free push notifications, and read receipts that can be
  turned off.
- No voice or video calls.
- Notifications are generic ("New message") in the first release. Previews
  come later as a setting.
- **Web first.** The first release is a responsive web app that works on
  phones, tablets and desktops, installable as a PWA. The native iOS and
  Android apps (§5.8 mobile) and their APNs and FCM push come after it.
- Web design: the mockups for sign-in, chats, account creation, and the
  phone and tablet layouts were approved by the owner.
- Dark theme: AMOLED black with subtle star, twinkle and shooting-star effects
  that can be switched off. Theme choices are Light, Dark or System.
- Approach A: one TypeScript codebase.
- Visual direction: light theme, galaxy purple, elegant and simple. The logo is
  a detailed gradient mark with an envelope orbiting a planet or galaxy core on
  a ring, with triangle-shaped arrows (see 5.12).
- Logo concept: the network globe with a dramatic perspective ring
  (`docs/design/orbit-logo-concept.svg`).

## 7. Builder's calls (owner may override)

- TOTP is mandatory for every account.
- No old-message history on new or recovered devices.
- Sealed sender, server-blind groups, and no IP logs.
- Message requests and proof-of-work against spam.
- Group cap of 256, attachment cap of 100 MB, 30-day expiry for queued messages
  and blobs.
- Usernames are fixed for the first release and never reused after deletion.
- Account deletion is included.
- Two levels of device revocation: plain removal, or lost/stolen with identity
  key rotation.
- Versioned device lists.
- Admin-based groups with signed, versioned state.
- Profile keys shared with contacts and group members, and rotated when you
  block someone or someone is removed from a group you share.
- Losing every device and the recovery code means a fresh identity under the
  same username.
- Web-only accounts allowed. Untrusted browsers are temporary devices.
- One server node at launch, with the delivery path ready for more nodes.
- AGPL-3.0 license.
- Web stores data only if the user chooses "trust this browser".
- Post-quantum key agreement deferred, with versioning in place.

## 8. Left to the builder

- Database schema, API routes and message encodings, consistent with the above.
- UI layout and visual details.
- Build order. Suggested:
  1. crypto core
  2. server accounts and TOTP
  3. 1:1 messaging through `client-core`
  4. web client
  5. groups, attachments and disappearing messages
  6. linking and recovery
  7. sealed sender and push
  8. mobile app
- Exact rate-limit numbers and proof-of-work difficulty.
