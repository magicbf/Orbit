# Orbit plan 09: photos — design

Status: approved by the owner on 2026-12-13 (design as proposed in conversation; owner's choices: photos only, no other
files; storage behind an interface with an S3 driver and a disk driver).
Parent spec: `2026-12-08-orbit-design.md` §2 ("Photos and files"), §5.6 ("Attachments"), §5.9 (MinIO).
Builds on plan 07 (sealed sender, requests, blocking) and plan 08 (read receipts; `read` status).

## 1. Intent

People can send each other photos in a 1:1 chat, as they would in any mainstream messenger, without the server (or
whoever runs it) being able to see the photo, where it was taken, or who sent it to whom. This is the last piece the
owner wants before groups. Other file types are out (owner's decision).

## 2. Goals

1. **Send a photo.** A 📎 button in the composer opens the system photo picker (`accept="image/*"`); pasting an image
   into the composer does the same. A preview sheet shows the photo with an optional caption field and Send / Cancel.
2. **Clean photos.** Before encryption the browser redraws the photo: EXIF orientation applied, longest side at most
   2048 px (never upscaled), saved as JPEG at quality 0.85. Redrawing drops every byte of metadata (location, camera,
   time). Animated images arrive as their first frame.
3. **Receive a photo.** It downloads in the background as soon as its message arrives and is kept encrypted on the
   device, so it outlives the server's 30-day deletion. Until then the bubble shows a placeholder at the photo's real
   proportions; tapping the photo opens a full-screen viewer with Save and Close.
4. **Everything messages already do still works:** delivered and read marks, own-device copies (`syncTo`), sealed
   sender, requests, blocking, deleting a chat (deletes its photos too).
5. **Storage** behind a small interface: an S3-compatible driver for production (MinIO or any S3 service) and a disk
   driver for development and tests, chosen by `ORBIT_BLOB_STORE=disk|s3`.

## 3. Non-goals

- Any file that is not a photo; videos; voice notes.
- Several photos in one message; albums; editing or cropping; sending the original full-size file.
- Thumbnails inside the message (the placeholder uses the photo's width and height instead).
- Docker Compose (parent spec §5.9). It comes with deployment work, not here.
- Photos in the backup or carried to a newly linked device (no history is, today).

## 4. Anti-goals (a failure even if it works)

1. The server, its storage or its operator can see a photo, its caption, or its metadata.
2. The server keeps any record linking the account that uploaded a photo to the photo or to whoever downloaded it.
   (Limit, accepted: at the moment of a request the server sees the uploader's account and a downloader's address, as
   with any request; it logs no addresses (parent spec §5.6) and stores no download record.)
3. A stranger can make the user's device fetch or show a picture before the user accepts the request.
4. A photo arrives with its location or other EXIF data.
5. A storage secret (S3 key) appears in a log line, an error message, a URL, or a reply.

## 5. Rules

### 5.1 The message

A photo travels as a `text` content with a new optional `photo` field; `body` is the caption and may be empty only when
`photo` is present.

| Field | Meaning | Check |
|---|---|---|
| `photo.blob` | the server's id of the encrypted photo | 16 bytes, unpadded base64url (the content id pattern) |
| `photo.key` | the 32-byte attachment key | key pattern |
| `photo.digest` | SHA-256 of the encrypted bytes | 32 bytes, key pattern |
| `photo.size` | length of the encrypted bytes | integer, 1 … `LIMITS.maxBlobBytes` |
| `photo.width`, `photo.height` | pixel size after redrawing | integers, 1 … 2048 |

Encryption is the existing `encryptAttachment` / `decryptAttachment` of `@orbit/crypto` (random key, padding, digest).
`LIMITS.maxBlobBytes = 10_485_760` (10 MiB of encrypted bytes; a redrawn 2048 px JPEG is far below it).

### 5.2 Server

- `POST /v1/blobs` — signed-in device only. Body `application/octet-stream`, 1 … `maxBlobBytes` bytes. The server picks
  a random 16-byte id, writes the bytes to the blob store, records it in a new `blobs` table as `(id, size, expires_at = now + 30 days)` — **no account column** (builder's call: a stored
  per-account list of uploads is message metadata kept after delivery, which parent spec §5.6 rules out) — and replies
  `{ id }`. The route takes its own content-type parser and a body limit of `maxBlobBytes` (the app-wide limit is
  64 KiB). Limits per account: `ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR`
  (default 60) and `ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY` (default 524_288_000). Over a limit: `rate_limited` with
  Retry-After, as for sends.
- `GET /v1/blobs/:id` — **no sign-in**, so a download cannot be tied to an account. Replies the bytes as
  `application/octet-stream` with `Cache-Control: no-store`, or `not_found` for an unknown, malformed or expired id.
  Limit per IP prefix: `ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR` (default 2000).
- Sweep (every minute): delete from storage, then from the table, every expired blob. With no account column, deleting
  an account leaves its uploaded (encrypted, unattributed) photos until they expire, at most 30 days.
- Blob store interface: `put(id, bytes)`, `get(id) → bytes | null`, `delete(id)` (missing is fine).
  - **disk**: one file per id under `ORBIT_BLOB_DIR` (required for disk), written to a temp name then renamed.
  - **s3**: path-style requests to `ORBIT_S3_ENDPOINT` / `ORBIT_S3_BUCKET` in `ORBIT_S3_REGION` (default `us-east-1`),
    signed with AWS Signature V4 using `ORBIT_S3_ACCESS_KEY_ID` / `ORBIT_S3_SECRET_ACCESS_KEY`. Written on Node's
    `node:crypto` HMAC-SHA256 and SHA-256 (no new dependency) and tested against AWS's published SigV4 examples.
    Storage errors become `internal` with a fixed message; no S3 reply body or key reaches a log or a client.
  - `ORBIT_BLOB_STORE` defaults to `disk`; startup fails with a `ConfigError` naming the missing variable.

### 5.3 Client core

- `client.sendPhoto(username, photo: { bytes, width, height }, caption)` → `{ id }`. `bytes` is the redrawn JPEG.
  It stores the photo locally right away (the sender sees it at once), then puts an outbox entry that first uploads
  (encrypt, `POST /v1/blobs`, keep the blob id, key and digest on the entry) and then sends like a text. Upload
  failures retry with the outbox's backoff; `too_large` and validation errors fail the message. The encrypted size is
  checked against `maxBlobBytes` before upload (padding adds up to 5 %). An entry whose upload is more than 29 days
  old uploads again before sending, so a late retry never points at an expired blob.
- On receiving a `text` with `photo` from a trusted contact or an own device: store the message with photo state
  `downloading`, then (outside the receive transaction) fetch `GET /v1/blobs/:id`, check `size`, decrypt (which checks
  the digest), and store the plain JPEG under `photo/<message id>`. State becomes `ready`, or `failed` after 3 tries
  (retried again on the next start, and on `client.retryPhoto(id)`). Each change emits `photo { conversation, id }`.
- The sending device never downloads its own photo; its other devices receive the `syncTo` copy and download it.
- **From a request: nothing is downloaded.** The message stores photo state `request`; accepting the request (here, or
  on another own device through the `contact_state` sync) starts the download. Blocking or deleting the request deletes the message without a download.
- `client.photo(id)` → the JPEG bytes, or `null` when not `ready`. `Message` gains
  `photo?: { width, height, state: 'downloading' | 'ready' | 'failed' | 'request' }`.
- Deleting a conversation (or a request) also deletes its `photo/…` entries.
- The download uses an unauthenticated request (no device token header), so it is not tied to the account.

### 5.4 Web

- Composer: a 📎 icon button labelled "Attach photo" opens a hidden `<input type="file" accept="image/*">`; paste of an
  image file does the same. Files over 50 MB are refused before decoding ("This photo is too large.").
- Redrawing (`apps/web/src/app/photo.ts`): `createImageBitmap(file, { imageOrientation: 'from-image' })`, scale so the
  longest side ≤ 2048, draw on a canvas, `toBlob('image/jpeg', 0.85)`. A decode failure shows "This photo can't be
  opened."
- Preview sheet: the photo, a caption field (same limit as a text), "Send" and "Cancel". Send calls `client.sendPhoto`.
- Bubble: the photo at most 280 px wide, keeping proportions (from `width`/`height`, so the list does not jump), caption
  under it. States: `downloading` shows a soft placeholder with "Loading photo…" (for screen readers); `failed` shows
  "Photo didn't load" with a "Retry" button; `request` shows "Photo" with no picture.
- Viewer: tapping a ready photo opens a full-screen dialog (focus trapped, Esc closes) with "Save" (an `<a download>` of
  `orbit-photo-YYYY-MM-DD.jpg`) and "Close". The image has `alt="Photo from <name>"` or `alt="Your photo"`.
- Photos are shown from `blob:` object URLs, revoked when the bubble or viewer goes away. The CSP's `img-src` gains
  `blob:` in both places it lives (`apps/web/scripts/csp.ts`, which feeds the `index.html` meta tag, and
  `apps/web/deploy/headers.md`); nothing else changes.
- The chat list preview of a photo message reads "Photo" (or the caption, if any).

## 6. Approaches considered

1. **Upload straight to S3 with a pre-signed URL** (parent spec's wording) — less load on the server, but it needs a
   second origin in the CSP and CORS on the bucket, the disk driver would need its own fake of the same flow, and a
   pre-signed URL is a credential in a URL. Rejected: the server relays the bytes instead.
2. **Downloads through the signed-in API** — simplest, but the server then learns who downloads each photo, which with
   the uploader's account links sender and receiver and undoes sealed sender. Rejected.
3. **A new content kind `photo`** — duplicates all of the text path (requests, sync, outbox, receipts). Rejected for an
   optional field on `text`.
4. **Chosen:** upload through the signed-in API, download without sign-in by an unguessable id, photo as a `text` field,
   storage interface with disk and S3 drivers.

## 7. Builder's calls (owner may override)

- JPEG at quality 0.85, longest side 2048 px; 10 MiB encrypted cap; 50 MB input cap.
- Limits: 60 uploads an hour and 500 MB a day per account; 2000 downloads an hour per IP prefix.
- No account column on `blobs` (see 5.2).
- Validation: `text.body` may be empty only with `photo`. No content version bump: all clients ship from this repo, and an
  older client drops the unknown field's message as `unsupported` until it updates.
- Three download tries, then `failed` until the next start or a manual retry.
- A blob is not deleted when the recipient has it: the server cannot know when every device has it, so it lives its
  30 days.

## 8. Left to the builder

Names of internal helpers, the exact sweep query, the placeholder's look (within the existing design tokens), test
structure.
