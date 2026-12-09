# Orbit roadmap

Status: owner's ordering as of 2026-12-09 (updated). Nothing below plan 04 is started or designed; each plan starts with its own
brainstorm, design and plan documents when the owner says to continue.

Parent spec: `specs/2026-12-08-orbit-design.md` (suggested build order in §8).

## Done

| Plan | What | State |
|------|------|-------|
| 01 | Crypto core (`@orbit/crypto`) | merged |
| 02 | Server accounts and TOTP | merged |
| 03 | Message relay (bundles, send, WebSocket) | merged |
| 04 | `@orbit/client-core`, the headless 1:1 client | PR open (magicbf/Orbit#2) |

## Next (owner's order)

| Plan | What | Why in this order |
|------|------|-------------------|
| 05 | **Web client** (responsive, installable PWA) on top of `client-core`; mockups in `docs/design/` | The owner wants a working, visible beta sample first. It also exercises `client-core` in a real browser. |
| 06 | **Linking and recovery**: new-device login (today `identity_required`), recovery code flow, device linking. Closes the `client-core` gaps listed in `docs/protocol.md` §10.9 (fresh v1 own list from a hostile server, orphan device after a lost login reply, `logout({ wipe })` offline leaving a live device row). | Multi-device and account recovery. |
| 07 | **Sealed sender and message requests**: closes trust-on-first-use for strangers' keys. Also **safety-code verification** of contacts (QR or numbers). | Biggest remaining security gap in the client; safety codes belong with the trust work. |
| 08 | **Read receipts and typing indicators**, each switchable off. | Privacy features that build on the plan 07 sender model (owner split them out of 07). |

Then, still in the owner's order (numbers are assigned when each plan is written):

| Order | What |
|-------|------|
| after 08 | **Photos and files** |
| last | **Group chats** |

## Future (owner: later, no order yet)

Disappearing messages; push notifications (content-free); native iOS and Android apps.
