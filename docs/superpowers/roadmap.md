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
| 05 | `@orbit/web`, the web client (responsive, installable PWA): sign-up, sign-in, 1:1 chat, devices, settings | merged (magicbf/Orbit#3); see `apps/web/README.md` |
| 06 | Linking and recovery: link a new browser from a signed-in device, restore with the recovery code, recover a lost password or authenticator, new recovery code, contact backup, offline erase warning; closes the `client-core` gaps in `docs/protocol.md` §10.9 | implemented in `@orbit/crypto`, `@orbit/protocol`, `@orbit/server`, `@orbit/client-core` and `@orbit/web`, with Chromium e2e tests; merged (magicbf/Orbit#3) |
| 07 | Sealed sender, message requests and safety codes | implemented in `@orbit/protocol`, `@orbit/server`, `@orbit/client-core` and `@orbit/web`: contacts' messages go sealed (the server never learns the sender), a stranger's first message waits in Requests after a check against the server's signed record, contacts can be blocked, and safety codes (digits and QR) mark a contact verified; Chromium e2e tests; merged (magicbf/Orbit#4) |
| 08 | Read receipts and typing indicators | implemented in `@orbit/protocol`, `@orbit/server`, `@orbit/client-core` and `@orbit/web`: "Read" ticks on own messages, a "typing…" line in the conversation header, two Privacy switches synced across own devices, and read state synced between own devices; Chromium e2e tests; merged (magicbf/Orbit#5) |
| 09 | Photos | implemented in `@orbit/protocol`, `@orbit/server`, `@orbit/client-core` and `@orbit/web`: a photo is redrawn without metadata in the browser, encrypted on the device, stored by the server as an opaque blob (disk or S3, 30 days) and kept on the receiving device; a stranger's photo is not downloaded until the request is accepted; full-screen viewer with Save; Chromium e2e tests; merged (magicbf/Orbit#6) |
| 10 | Deployment | one container (`/Dockerfile`): the server also serves the web app with its security headers; runs on the owner's hostcreators.sk web hosting (Docker app + PostgreSQL from WebAdmin); local test stack and CI check in `deploy/`; guide in `docs/deploy.md` |

## Future (owner: later, no order yet)

Group chats; disappearing messages; push notifications (content-free); native iOS and Android apps.
