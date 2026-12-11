# Orbit roadmap

Status: owner's ordering as of 2026-12-11 (updated). Nothing below plan 05 is started or designed; each plan starts with its own
brainstorm, design and plan documents when the owner says to continue.

Parent spec: `specs/2026-12-08-orbit-design.md` (suggested build order in §8).

## Done

| Plan | What | State |
|------|------|-------|
| 01 | Crypto core (`@orbit/crypto`) | merged |
| 02 | Server accounts and TOTP | merged |
| 03 | Message relay (bundles, send, WebSocket) | merged |
| 04 | `@orbit/client-core`, the headless 1:1 client | PR open (magicbf/Orbit#2) |
| 05 | `@orbit/web`, the web client (responsive, installable PWA): beta with sign-up, sign-in, 1:1 chat, devices, settings; no linking or recovery yet | implemented, with unit and Chromium e2e tests and a CI `e2e` job; see `apps/web/README.md` |

## Next (owner's order)

| Plan | What | Why in this order |
|------|------|-------------------|
| 06 | **Linking and recovery**: new-device login (today `identity_required`), recovery code flow, device linking. Closes the `client-core` gaps listed in `docs/protocol.md` §10.9 (fresh v1 own list from a hostile server, orphan device after a lost login reply, `logout({ wipe })` offline leaving a live device row). | Multi-device and account recovery. |
| 07 | **Sealed sender and message requests**: closes trust-on-first-use for strangers' keys. Also **safety-code verification** of contacts (QR or numbers). | Biggest remaining security gap in the client; safety codes belong with the trust work. |
| 08 | **Read receipts and typing indicators**, each switchable off. | Privacy features that build on the plan 07 sender model (owner split them out of 07). |
| 09 | **Photos and files** (encrypted attachments). | Integral part of the first release (owner's decision). |

## Future (owner: later, no order yet)

Group chats; disappearing messages; push notifications (content-free); native iOS and Android apps.
