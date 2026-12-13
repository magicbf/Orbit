# Photos Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send and receive photos in 1:1 chats: redrawn without metadata in the browser, encrypted on the device, stored by the server as opaque blobs, and kept on the receiving device.

**Architecture:**
- A photo is a `text` content with an optional `photo` pointer `{ blob, key, digest, size, width, height }`; the caption is `body`.
- The server relays encrypted bytes: `POST /v1/blobs` (signed in) stores them in a blob store (disk or S3 driver) and `GET /v1/blobs/:id` (no sign-in) returns them. Blobs expire after 30 days. The `blobs` table has no account column.
- client-core encrypts with the existing `encryptAttachment`, uploads from the outbox before sending, and downloads incoming photos in the background into the local store. The web app redraws picked or pasted photos to JPEG, shows them from `blob:` URLs, and has a full-screen viewer.

**Tech Stack:** TypeScript, pnpm monorepo. Server: Fastify 5 + Postgres. Client: `@orbit/client-core`. Web: React 19, Vitest (jsdom), Playwright (Chromium).

**Spec:** `docs/superpowers/specs/2026-12-13-orbit-09-photos-design.md` (parent: `2026-12-08-orbit-design.md` §2, §5.6, §5.9).

## Global Constraints

- **Photos only.** No other file type, no video, no several photos per message.
- **The `photo` field** (on `text` content only): `blob` = 22-char content id pattern; `key` and `digest` = 32-byte key pattern; `size` = integer 1 … `LIMITS.maxBlobBytes`; `width`, `height` = integers 1 … 2048. No other fields. `body` may be `''` only when `photo` is present; otherwise the existing text rules hold.
- **Limits (exact):** `LIMITS.maxBlobBytes = 10_485_760`; `LIMITS.blobTtlMs = 2_592_000_000`; redraw: longest side ≤ 2048 px (never upscaled), JPEG quality 0.85; input file cap 52_428_800 bytes; download tries 3; re-upload when the upload is older than 29 days (2_505_600_000 ms).
- **Server env (exact names and defaults):** `ORBIT_BLOB_STORE` (`disk` default, or `s3`); `ORBIT_BLOB_DIR` (required for disk); `ORBIT_S3_ENDPOINT`, `ORBIT_S3_BUCKET`, `ORBIT_S3_REGION` (default `us-east-1`), `ORBIT_S3_ACCESS_KEY_ID`, `ORBIT_S3_SECRET_ACCESS_KEY` (required for s3); `ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR` (60), `ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY` (524_288_000), `ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR` (2000). A missing required variable is a `ConfigError` naming it.
- **Privacy:**
  - `GET /v1/blobs/:id` takes no token, and client-core never sends one to it.
  - The `blobs` table stores `id`, `size`, `expires_at` and nothing else (no account, no IP).
  - Nothing from a request (a stranger) is downloaded until the request is accepted, here or on an own device.
  - No storage secret, S3 response body, blob key or photo byte in any log line, error message, URL or reply.
- **Unchanged rules:** no `console.*` in any `src/`, no `dangerouslySetInnerHTML`, no new runtime dependency (S3 signing is written on `node:crypto`). client-core stays platform-neutral; crypto comes only from `@orbit/crypto`. Every new server reply is validated by client-core, and anything malformed is `bad_response`.
- **Copy (exact):**
  - Composer button label "Attach photo".
  - Errors: "This photo is too large." / "This photo can't be opened."
  - Preview sheet: caption placeholder "Add a caption", buttons "Send" and "Cancel".
  - Bubble: "Loading photo…" (screen-reader text while downloading), "Photo didn't load" with button "Retry", and "Photo" for a request.
  - Viewer: buttons "Save" and "Close"; image alt "Photo from <name>" or "Your photo"; saved file name `orbit-photo-YYYY-MM-DD.jpg`.
  - Chat list preview: the caption, or "Photo" when there is none.
- **Commit trailers (exact):**
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
  `Claude-Session: https://claude.ai/code/session_01Sxts17RLQsaCkdGsXgRgVn`

## Review Focus

1. **A photo from a request:** it must not be fetched while the user only looks at the request, and must be fetched once they accept it here or on another own device (Task 6 test).
2. **Bad downloads:** a 404, a wrong size, a digest mismatch or a network error ends in `failed` after 3 tries, stores no bytes, and never crashes the receive loop (Task 6 test).
3. **A chat deleted while its photo downloads:** the download finishing later must not write a photo or a message back (Task 6 test).
4. **An upload that succeeded, then an app restart before the send:** the entry sends without uploading again; one older than 29 days uploads again first (Task 5 test).
5. **Odd images:** a portrait phone photo with EXIF rotation comes out upright; a 1×1 image and an 8000 px one both work; a PNG with transparency gets a white background, not black (Task 7 test).

---

### Task 1: Protocol: the `photo` field and blob types

**Files:**
- Modify: `packages/protocol/src/content.ts`, `packages/protocol/src/constants.ts`, `packages/protocol/src/types.ts`, `packages/protocol/src/schemas.ts`
- Test: `packages/protocol/test/content.test.ts`, plus the existing constants/schemas tests

**Interfaces:**
- Produces:
  - `PhotoRef { blob: string; key: string; digest: string; size: number; width: number; height: number }`
  - `TextContent.photo?: PhotoRef`
  - `LIMITS.maxBlobBytes = 10_485_760`, `LIMITS.blobTtlMs = 2_592_000_000`
  - `BlobUploadResponse { id: string }` and `schemas.blobUploadResponse` (or the validator the package uses for replies), id = content id pattern.

- [ ] **Step 1: Write failing tests.** Round-trip a text with `photo` and `body: ''`. Reject: `body: ''` without `photo`; `photo` on any kind other than `text`; each `photo` field missing, of the wrong type, out of range (`size` 0 and `maxBlobBytes + 1`, `width` 0 and 2049), or malformed (`blob` not the id pattern, `key`/`digest` not the key pattern); an extra field inside `photo`. Assert the two new `LIMITS` values.
- [ ] **Step 2: Run** `pnpm --filter @orbit/protocol test` and expect FAIL.
- [ ] **Step 3: Implement.** Extend the strict parser's allowed-field lists; no coercion.
- [ ] **Step 4: Run** `pnpm --filter @orbit/protocol test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(protocol): photo pointer on text content; blob limits`.

### Task 2: Server: blob store drivers and config

**Files:**
- Create: `apps/server/src/blobs/store.ts` (interface + factory), `apps/server/src/blobs/disk.ts`, `apps/server/src/blobs/s3.ts`, `apps/server/src/blobs/sigv4.ts`
- Modify: `apps/server/src/config.ts`, `apps/server/src/context.ts` (the context carries the store; tests can inject one)
- Test: `apps/server/test/blob-store.test.ts`, `apps/server/test/sigv4.test.ts`, `apps/server/test/config.test.ts`

**Interfaces:**
- Produces:
  - `interface BlobStore { put(id: string, bytes: Uint8Array): Promise<void>; get(id: string): Promise<Uint8Array | null>; delete(id: string): Promise<void> }`
  - `createBlobStore(cfg: Config['blobs']): BlobStore`
  - `Config.blobs: { kind: 'disk'; dir: string } | { kind: 's3'; endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string }`
  - `Config.limits` gains `blobUploadsPerAccountPerHour`, `blobBytesPerAccountPerDay`, `blobDownloadsPerIpPerHour`
  - `signV4(req: { method; url: URL; headers: Record<string,string>; payloadSha256Hex: string }, creds: { accessKeyId; secretAccessKey; region; service: 's3' }, now: Date): Record<string,string>` (returns the headers to add: `authorization`, `x-amz-date`, `x-amz-content-sha256`)

- [ ] **Step 1: Write failing tests.**
  - SigV4: AWS's published S3 example "GET Object" (bucket `examplebucket`, key `test.txt`, `Range: bytes=0-9`, date `20130524T000000Z`, keys `AKIAIOSFODNN7EXAMPLE` / `wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`) gives signature `f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`.
  - Disk: put then get returns equal bytes; get of an unknown id is `null`; delete of an unknown id resolves; a second put of the same id replaces it; an id that is not the content id pattern throws before touching the disk (no path traversal).
  - S3: against a local `node:http` fake that checks the path `/<bucket>/<id>`, method, and the presence of a SigV4 `authorization` header: put, get (200 → bytes, 404 → `null`), delete (204 and 404 both fine); a 500 throws an error whose message contains neither the secret key nor the response body.
  - Config: defaults (`disk`, `us-east-1`, the three limit defaults); `ORBIT_BLOB_DIR` missing with disk, and each required S3 variable missing with s3, is a `ConfigError` naming that variable; an unknown `ORBIT_BLOB_STORE` value is a `ConfigError`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- blob-store sigv4 config` and expect FAIL.
- [ ] **Step 3: Implement.** Disk writes to `<dir>/<id>.tmp-<random>` then renames. S3 uses `fetch` with path-style URLs and signs the SHA-256 of the body (never `UNSIGNED-PAYLOAD`). Existing tests that build a config get a disk store in a temp dir from the test helper.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(server): blob store with disk and S3 drivers`.

### Task 3: Server: blob routes, table and sweep

**Files:**
- Create: `apps/server/migrations/0006_blobs.sql`, `apps/server/src/routes/blobs.ts`
- Modify: `apps/server/src/app.ts` (register routes; one-minute sweep like the others), `apps/server/src/queue.ts` or a new `apps/server/src/blobs/sweep.ts`, `docs/protocol.md` (new section for blobs), the env-variable table in the root `README.md`
- Test: `apps/server/test/blobs.test.ts`

**Interfaces:**
- Consumes: `BlobStore`, `Config.limits.blob*`, `LIMITS.maxBlobBytes`, `LIMITS.blobTtlMs`, `BlobUploadResponse`.
- Produces: `POST /v1/blobs` (device token, `content-type: application/octet-stream`, raw body) → `200 { id }`; `GET /v1/blobs/:id` (no token) → `200` raw bytes with `content-type: application/octet-stream` and `cache-control: no-store`, or `404 { error: 'not_found' }`; `sweepExpiredBlobs(pool, store, now): Promise<number>`.
- Table: `blobs(id text primary key, size integer not null, expires_at bigint not null)` plus an index on `expires_at`. Use the timestamp type the other tables use.

- [ ] **Step 1: Write failing tests.**
  - Upload without a token → `invalid_credentials` (the existing unauthenticated error); with a token → `{ id }` matching the id pattern, and GET returns the same bytes with the two headers.
  - Empty body and `maxBlobBytes + 1` bytes → rejected (`invalid_request` / `payload_too_large`, whichever the app already maps), nothing stored; exactly `maxBlobBytes` → accepted. A JSON content type → rejected.
  - GET with a malformed id, an unknown id, or an expired id (move the clock past `blobTtlMs`) → `404 not_found`; GET ignores an `authorization` header (still works, does not require it).
  - Upload limits: the 61st upload in an hour, and an upload that would pass 524_288_000 bytes in a day (lower the config in the test), → `rate_limited` with `Retry-After`. Download limit per IP prefix → `rate_limited`.
  - The `blobs` row has exactly the columns `id`, `size`, `expires_at`.
  - Sweep: removes expired blobs from the store and the table, keeps live ones; a store `delete` failure leaves the row for the next sweep.
  - A store failure on upload or download → `500 internal` with the app's fixed message, and the error log line holds only the code.
- [ ] **Step 2: Run** `pnpm --filter @orbit/server test -- blobs` and expect FAIL.
- [ ] **Step 3: Implement.** Register an `application/octet-stream` parser (`parseAs: 'buffer'`) on the blob route only, with `bodyLimit: LIMITS.maxBlobBytes`. Insert the row only after the store `put` succeeds. Document both routes, the limits and the 30-day lifetime in `docs/protocol.md`, and the env variables where the others are documented.
- [ ] **Step 4: Run** `pnpm --filter @orbit/server test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(server): blob upload and download routes, 30-day sweep`.

### Task 4: client-core: binary transport and blob API

**Files:**
- Modify: `packages/client-core/src/types.ts` (`TransportRequest`, `TransportResponse`), `packages/client-core/src/fetch-transport.ts`, `packages/client-core/src/api.ts`, `packages/client-core/test/helpers/world.ts` (the in-process server gets a disk blob store in a temp dir)
- Test: `packages/client-core/test/fetch-transport.test.ts`, `packages/client-core/test/api.test.ts`

**Interfaces:**
- Produces:
  - `TransportRequest.bytes?: Uint8Array` (sent as `application/octet-stream`; exclusive with `body`) and `TransportRequest.expect?: 'json' | 'bytes'` (default `json`)
  - `TransportResponse.body` is a `Uint8Array` when `expect: 'bytes'` and the status is 2xx; error replies are parsed as JSON as today.
  - `api.uploadBlob(ciphertext: Uint8Array): Promise<string>` (signed in; returns the id; maps `rate_limited`, `payload_too_large` → `too_large`, others as the existing send errors)
  - `api.downloadBlob(id: string): Promise<Uint8Array | null>` (no token, `null` on 404, throws the existing network error type otherwise)

- [ ] **Step 1: Write failing tests.** Fetch transport sends `bytes` with the octet-stream content type and returns a `Uint8Array` for `expect: 'bytes'`. `uploadBlob`: a reply id that does not match the id pattern → `bad_response`. `downloadBlob`: the request carries no `authorization` header (assert on the recorded request); 404 → `null`; a non-bytes 200 body → `bad_response`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- fetch-transport api` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS (the web package's transport, if it has its own, gets the same two fields).
- [ ] **Step 5: Commit** `feat(client-core): binary transport and blob API`.

### Task 5: client-core: sending photos

**Files:**
- Create: `packages/client-core/src/photos.ts`
- Modify: `packages/client-core/src/state.ts` (`keys.photo(id) = 'photo/<id>'`; `MessageRecord.photo?`; `OutboxRecord.photo?`; `toMessage`), `packages/client-core/src/types.ts` (`Message.photo?`, `ClientEvents.photo`), `packages/client-core/src/outbox.ts`, `packages/client-core/src/client.ts` + `core.ts` (`sendPhoto`, `photo`)
- Test: `packages/client-core/test/photos-send.test.ts`

**Interfaces:**
- Produces:
  - `client.sendPhoto(username: string, photo: { bytes: Uint8Array; width: number; height: number }, caption: string): Promise<{ id: string }>`
  - `client.photo(id: string): Promise<Uint8Array | null>` (the plain JPEG, or `null` unless ready)
  - `Message.photo?: { width: number; height: number; state: 'downloading' | 'ready' | 'failed' | 'request' }`
  - `MessageRecord.photo?: { width; height; state; ref?: PhotoRef; tries?: number }` (`ref` kept for received photos and for retries)
  - `OutboxRecord.photo?: { width; height; ref?: PhotoRef; uploadedAt?: number }`
  - `ClientEvents.photo: { conversation: string; id: string }`

- [ ] **Step 1: Write failing tests** (two clients in the test world):
  - `sendPhoto` stores the outgoing message at once with `photo.state: 'ready'`, and `client.photo(id)` returns the bytes before any network step.
  - The outbox uploads, then sends; the receiver's decoded content has `photo` with matching `size`, `width`, `height` and the caption as `body`.
  - Upload failure (network) retries with the normal backoff; `too_large` fails the message with that reason.
  - Width or height outside 1 … 2048, or encrypted size over `maxBlobBytes`, rejects `sendPhoto` with `invalid_input` and stores nothing.
  - An entry that uploaded and then restarted (new client on the same store) sends without a second upload; one whose `uploadedAt` is older than 29 days uploads again first.
  - The own-device `syncTo` copy carries the same `photo` pointer.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- photos-send` and expect FAIL.
- [ ] **Step 3: Implement.** `sendPhoto` encrypts with `encryptAttachment` only at upload time (the key never lives on the entry before then); keep the plain JPEG under `keys.photo(id)`. Persist `ref` and `uploadedAt` on the entry in the same store batch that records the upload.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): send photos through the outbox`.

### Task 6: client-core: receiving photos

**Files:**
- Modify: `packages/client-core/src/photos.ts`, `packages/client-core/src/receive.ts` (store the record with its photo state), `packages/client-core/src/requests.ts` (accept starts downloads; `wipeOps` deletes `photo/…`), the `contact_state` receive path (an accepted request starts downloads), `client.ts` (`retryPhoto`; on `start()` resume `downloading` and `failed` photos)
- Test: `packages/client-core/test/photos-receive.test.ts`

**Interfaces:**
- Produces: `client.retryPhoto(id: string): Promise<void>`; downloads emit `photo { conversation, id }` on every state change.

- [ ] **Step 1: Write failing tests:**
  - A trusted contact's photo arrives as `downloading`, then becomes `ready` with the exact bytes; one `photo` event per change.
  - **Request:** a stranger's photo is stored as `request` and the transport records **no** blob GET; accepting it starts the download; accepting on a second own device starts it on this device too (via `contact_state`); blocking or deleting the request leaves no `photo/…` entry and makes no GET.
  - 404, wrong length vs `size`, digest mismatch (tamper one byte on the server's store), and a thrown network error each count as a try; after 3 the state is `failed` with no bytes stored; `retryPhoto` and a restart try again.
  - Deleting the chat while the GET is pending: when it resolves, no `photo/…` entry and no message are written.
  - The download request carries no token.
  - A photo from the sending device's own `syncTo` copy is downloaded on the other own device; the sending device does not download its own.
- [ ] **Step 2: Run** `pnpm --filter @orbit/client-core test -- photos-receive` and expect FAIL.
- [ ] **Step 3: Implement.** Downloads run outside the receive transaction, one at a time per client (a small serial queue), and re-read the message record before writing, skipping if it is gone.
- [ ] **Step 4: Run** `pnpm --filter @orbit/client-core test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(client-core): download incoming photos; requests wait for accept`.

### Task 7: Web: picking, redrawing and sending

**Files:**
- Create: `apps/web/src/app/photo.ts`, `apps/web/src/screens/PhotoPreviewSheet.tsx`
- Modify: `apps/web/src/ui/Composer.tsx`, `apps/web/src/ui/icons.tsx`, `apps/web/src/screens/Conversation.tsx`, `apps/web/src/app/session.ts` / `real-client.ts` (expose `sendPhoto`, `photo`, `retryPhoto`, the `photo` event), `apps/web/src/test-support/fake-client.ts`, `apps/web/scripts/csp.ts`, `apps/web/deploy/headers.md`, the CSP test
- Test: `apps/web/src/app/photo.test.ts`, `apps/web/src/ui/Composer.test.tsx`, `apps/web/src/screens/PhotoPreviewSheet.test.tsx`

**Interfaces:**
- Produces: `redrawPhoto(file: Blob): Promise<{ bytes: Uint8Array; width: number; height: number }>` throwing `PhotoError('too_large' | 'unreadable')`; `fitWithin(w: number, h: number, max: number): { width: number; height: number }`.

- [ ] **Step 1: Write failing tests.**
  - `fitWithin`: 4000×3000 → 2048×1536; 1000×3000 → 683×2048; 100×50 unchanged; 1×1 unchanged; results are integers ≥ 1.
  - `redrawPhoto`: a file over 52_428_800 bytes → `too_large` without decoding; a decode failure → `unreadable`; it calls `createImageBitmap` with `{ imageOrientation: 'from-image' }`, fills white before drawing, and encodes with `toBlob('image/jpeg', 0.85)` (stub the canvas in jsdom).
  - Composer: a button named "Attach photo" opens the file input (`accept="image/*"`); pasting an image file opens the preview; a too-large file shows "This photo is too large."
  - Preview sheet: shows the image, "Add a caption", Send calls `sendPhoto(username, photo, caption)` once and closes; Cancel sends nothing.
  - CSP: `img-src 'self' data: blob:` in both the built policy and `deploy/headers.md`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- photo Composer PhotoPreviewSheet csp` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(web): attach, redraw and send photos`.

### Task 8: Web: showing photos

**Files:**
- Create: `apps/web/src/ui/PhotoBubble.tsx` (or extend `MessageBubble.tsx`), `apps/web/src/screens/PhotoViewer.tsx`, a `usePhotoUrl(id, state)` hook in `apps/web/src/app/hooks.ts`
- Modify: `apps/web/src/ui/MessageBubble.tsx`, `apps/web/src/ui/ConversationRow.tsx` (preview text), styles
- Test: `apps/web/src/ui/PhotoBubble.test.tsx`, `apps/web/src/screens/PhotoViewer.test.tsx`, `apps/web/src/ui/ConversationRow.test.tsx`

- [ ] **Step 1: Write failing tests.**
  - Bubble reserves the photo's aspect ratio at most 280 px wide before it loads; `downloading` has the screen-reader text "Loading photo…"; `ready` shows an `img` from a `blob:` URL with the right alt; `failed` shows "Photo didn't load" and "Retry" calls `retryPhoto(id)`; `request` shows "Photo" and no `img`; the caption shows under the photo.
  - The object URL is revoked on unmount and when the photo changes.
  - Viewer: opens on tap of a ready photo, traps focus, Esc and "Close" close it, "Save" is a link with `download="orbit-photo-YYYY-MM-DD.jpg"` (date of the message).
  - Chat list row: caption if any, else "Photo".
  - A `photo` event re-renders the right bubble.
- [ ] **Step 2: Run** `pnpm --filter @orbit/web test -- PhotoBubble PhotoViewer ConversationRow` and expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --filter @orbit/web test && pnpm -r typecheck` and expect PASS.
- [ ] **Step 5: Commit** `feat(web): photo bubbles and full-screen viewer`.

### Task 9: End-to-end, accessibility and docs

**Files:**
- Create: `apps/web/e2e/photos.spec.ts` (with a small JPEG and a PNG with EXIF/transparency fixture under `apps/web/e2e/fixtures/`)
- Modify: the e2e server setup (disk blob store in a temp dir), the a11y spec, `apps/web/README.md`, `docs/superpowers/roadmap.md` (08 → merged magicbf/Orbit#5; 09 implemented), root `README.md` env table
- Test: the specs themselves

- [ ] **Step 1: Write the specs.**
  - Alice attaches a JPEG with a caption; Bob sees the photo and caption, opens the viewer, Save is offered; Alice's message reaches "Read" after Bob opens the chat.
  - The bytes Bob receives (read back via `client.photo` in the page) are a JPEG with no EXIF `APP1` segment, even though the fixture had GPS data.
  - A stranger's photo in Requests shows "Photo" and the page makes no `/v1/blobs/` GET until Accept; after Accept the photo shows.
  - An axe check of the conversation with a photo and of the open viewer reports no violations.
- [ ] **Step 2: Run** `cd apps/web && npx playwright test --trace off` and expect the new specs to pass and the existing ones to stay green.
- [ ] **Step 3: Update the docs** (roadmap, web README feature list, env table).
- [ ] **Step 4: Run** `pnpm -r typecheck && pnpm -r test` and expect PASS.
- [ ] **Step 5: Commit** `test(web): photo e2e; docs: roadmap and env vars`.
