import { decryptAttachment, fromBase64Url, initCrypto, paddedSize, toBase64Url } from '@orbit/crypto';
import { LIMITS, type PhotoRef } from '@orbit/protocol';
import type { Core } from './core';
import { OrbitError } from './errors';
import { SerialQueue } from './serial-queue';
import { del, keys, listJson, put, readJson, type MessageRecord } from './state';
import type { Store, StoreOp } from './types';

/** Re-upload when the upload is older than this (29 days); the server keeps a blob for 30. */
export const REUPLOAD_AFTER_MS = 2_505_600_000;

/** Longest side the protocol allows. */
const MAX_SIDE = 2048;

/** version byte + XChaCha20-Poly1305 nonce (24) + tag (16), around the padded plaintext (see `encryptAttachment`). */
const CIPHERTEXT_OVERHEAD = 1 + 24 + 16;

/** The size of the encrypted photo, from the JPEG length alone (the plaintext is padded with its 4-byte length). */
export function encryptedSize(plainLength: number): number {
  return CIPHERTEXT_OVERHEAD + paddedSize(plainLength + 4);
}

function dimension(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_SIDE;
}

/** Throws `invalid_request` unless the photo can be sent; needs neither the store nor the network. */
export function validatePhoto(photo: unknown): { bytes: Uint8Array; width: number; height: number } {
  const p = photo as { bytes?: unknown; width?: unknown; height?: unknown } | null;
  if (typeof p !== 'object' || p === null || !(p.bytes instanceof Uint8Array) || p.bytes.length < 1) throw new OrbitError('invalid_request');
  if (!dimension(p.width) || !dimension(p.height)) throw new OrbitError('invalid_request');
  if (encryptedSize(p.bytes.length) > LIMITS.maxBlobBytes) throw new OrbitError('invalid_request');
  return { bytes: p.bytes, width: p.width, height: p.height };
}

export const photoValue = (bytes: Uint8Array): string => toBase64Url(bytes);

/** Which message a photo call means; anything else is `invalid_request`. */
function photoRef(ref: unknown): { conversation: string; id: string; direction: 'in' | 'out' } {
  const r = ref as { conversation?: unknown; id?: unknown; direction?: unknown } | null;
  if (typeof r !== 'object' || r === null || typeof r.conversation !== 'string' || typeof r.id !== 'string' || (r.direction !== 'in' && r.direction !== 'out')) {
    throw new OrbitError('invalid_request');
  }
  return { conversation: r.conversation, id: r.id, direction: r.direction };
}

/** The plain JPEG kept for a photo message, or null. */
export async function readPhoto(store: Store, ref: unknown): Promise<Uint8Array | null> {
  const { conversation, id, direction } = photoRef(ref);
  const v = await store.get(keys.photo(conversation, direction, id));
  return v === undefined ? null : fromBase64Url(v);
}

/** Fetches and decrypts one photo; any failure (404, network, wrong length, digest or decryption) is `null`. */
async function fetchPhoto(core: Core, ref: PhotoRef): Promise<Uint8Array | null> {
  try {
    const cipher = await core.api.downloadBlob(ref.blob);
    if (cipher === null || cipher.length !== ref.size) return null;
    await initCrypto();
    return decryptAttachment(cipher, fromBase64Url(ref.key), fromBase64Url(ref.digest));
  } catch {
    return null;
  }
}

/** Downloads incoming photos one at a time, outside the receive transaction. */
export class PhotoDownloads {
  private readonly queue = new SerialQueue();

  constructor(private readonly core: Core) {}

  /** Queues the download of the photo of message `id` (a message already in state `downloading`). Never throws. */
  start(conversation: string, at: number, id: string): void {
    this.queue.run(() => this.download(conversation, at, id)).catch(() => {
      // A store failure leaves the photo `downloading`; the next start() takes it up again.
    });
  }

  idle(): Promise<void> {
    return this.queue.idle();
  }

  private async download(conversation: string, at: number, id: string): Promise<void> {
    const { core } = this;
    const key = keys.message(conversation, at, id);
    const before = await readJson<MessageRecord>(core.store, key);
    if (before?.photo?.state !== 'downloading' || before.photo.ref === undefined) return;
    const plain = await fetchPhoto(core, before.photo.ref);
    // The write is re-checked inside the queue: the message may be gone (a deleted chat) or already settled.
    await core.queue.run(async (): Promise<void> => {
      const now = await readJson<MessageRecord>(core.store, key);
      if (now?.photo?.state !== 'downloading' || now.photo.ref === undefined) return;
      const { ref: _ref, tries: _tries, ...rest } = now.photo;
      if (plain !== null) {
        await core.store.batch([
          put(key, { ...now, photo: { ...rest, state: 'ready' } } satisfies MessageRecord),
          { type: 'put', key: keys.photo(conversation, now.direction, id), value: photoValue(plain) },
        ]);
        core.events.emit('photo', { conversation, id });
        return;
      }
      const tries = (now.photo.tries ?? 0) + 1;
      if (tries >= DOWNLOAD_TRIES) {
        await core.store.batch([put(key, { ...now, photo: { ...now.photo, state: 'failed', tries } } satisfies MessageRecord)]);
        core.events.emit('photo', { conversation, id });
        return;
      }
      await core.store.batch([put(key, { ...now, photo: { ...now.photo, tries } } satisfies MessageRecord)]);
      // The next try waits (2 s, then 10 s) and does not hold the download queue meanwhile.
      core.clock.setTimeout(() => this.start(conversation, at, id), TRY_DELAYS_MS[tries - 1] ?? 0);
    });
  }
}

/** The wait before the second and before the third try. */
const TRY_DELAYS_MS = [2_000, 10_000];

/** Tries a download gets before the photo is `failed`. */
export const DOWNLOAD_TRIES = 3;

/**
 * Inside `core.queue`. The photos of `conversation` that wait for a decision (`request`) become `downloading`; the
 * writes go in `ops` and the caller calls `started` once they are durable (events, then the downloads).
 */
export async function releaseRequestPhotos(core: Core, conversation: string): Promise<{ ops: StoreOp[]; started: () => void }> {
  const ops: StoreOp[] = [];
  const list: MessageRecord[] = [];
  for (const { value } of await listJson<MessageRecord>(core.store, keys.messagePrefix(conversation))) {
    if (value.photo?.state !== 'request') continue;
    ops.push(put(keys.message(conversation, value.at, value.id), { ...value, photo: { ...value.photo, state: 'downloading', tries: 0 } } satisfies MessageRecord));
    list.push(value);
  }
  return {
    ops,
    started: () => {
      for (const m of list) {
        core.events.emit('photo', { conversation: m.conversation, id: m.id });
        core.photos.start(m.conversation, m.at, m.id);
      }
    },
  };
}

/**
 * Inside `core.queue`, on start: every `downloading` or `failed` photo gets 3 fresh tries. A request's photo waits.
 */
export async function resumePhotos(core: Core): Promise<void> {
  const open = (await listJson<MessageRecord>(core.store, 'message/'))
    .map((e) => e.value)
    .filter((m) => (m.photo?.state === 'downloading' || m.photo?.state === 'failed') && m.photo.ref !== undefined);
  await restartPhotos(core, open);
}

/** `client.retryPhoto`, inside the queue: a `failed` photo is tried again from scratch; anything else is `invalid_state`. */
export async function retryPhoto(core: Core, ref: unknown): Promise<void> {
  const { conversation, id, direction } = photoRef(ref);
  const found = (await listJson<MessageRecord>(core.store, keys.messagePrefix(conversation))).map((e) => e.value).find((m) => m.id === id && m.direction === direction);
  if (found?.photo?.state !== 'failed' || found.photo.ref === undefined) throw new OrbitError('invalid_state');
  await restartPhotos(core, [found]);
}

async function restartPhotos(core: Core, records: MessageRecord[]): Promise<void> {
  const ops = records.map((m) =>
    put(keys.message(m.conversation, m.at, m.id), { ...m, photo: { ...(m.photo as NonNullable<MessageRecord['photo']>), state: 'downloading', tries: 0 } } satisfies MessageRecord),
  );
  if (ops.length > 0) await core.store.batch(ops);
  for (const m of records) {
    if (m.photo?.state === 'failed') core.events.emit('photo', { conversation: m.conversation, id: m.id });
    core.photos.start(m.conversation, m.at, m.id);
  }
}

/** The deletes of the JPEGs of `conversation`'s photo messages (every path that deletes messages adds them). */
export async function photoWipeOps(core: Core, conversation: string): Promise<StoreOp[]> {
  return (await core.store.list(keys.photoPrefix(conversation))).map((e) => del(e.key));
}
