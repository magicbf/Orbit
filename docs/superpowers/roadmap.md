# Orbit roadmap

Status: owner's ordering as of 2026-12-12 (updated). Nothing below plan 06 is started or designed; each plan starts with its own
brainstorm, design and plan documents when the owner says to continue.

Parent spec: `specs/2026-12-08-orbit-design.md` (suggested build order in §8).

## Done

| Plan | What | State |
|------|------|-------|
| 01 | Crypto core (`@orbit/crypto`) | merged |
| 02 | Server accounts and TOTP | merged (magicbf/Orbit#1, with plan 03) |
| 03 | Message relay (bundles, send, WebSocket) | merged (magicbf/Orbit#1, with plan 02) |
| 04 | `@orbit/client-core`, the headless 1:1 client | merged (magicbf/Orbit#2) |
| 05 | `@orbit/web`, the web client (responsive, installable PWA): sign-up, sign-in, 1:1 chat, devices, settings | implemented, with unit and Chromium e2e tests and a CI `e2e` job; no pull request opened on its own (it is on the plan 06 branch); see `apps/web/README.md` |
| 06 | Linking and recovery: link a new browser from a signed-in device, restore with the recovery code, recover a lost password or authenticator, new recovery code, contact backup, offline erase warning; closes the `client-core` gaps in `docs/protocol.md` §10.9 | implemented in `@orbit/crypto`, `@orbit/protocol`, `@orbit/server`, `@orbit/client-core` and `@orbit/web`, with Chromium e2e tests; pull request not opened yet |

## Next (owner's order)

| Plan | What | Why in this order |
|------|------|-------------------|
| 07 | **Sealed sender and message requests**: closes trust-on-first-use for strangers' keys. Also **safety-code verification** of contacts (QR or numbers). | Biggest remaining security gap in the client; safety codes belong with the trust work. |
| 08 | **Read receipts and typing indicators**, each switchable off. | Privacy features that build on the plan 07 sender model (owner split them out of 07). |
| 09 | **Photos and files** (encrypted attachments). | Integral part of the first release (owner's decision). |

## Future (owner: later, no order yet)

Group chats; disappearing messages; push notifications (content-free); native iOS and Android apps.
