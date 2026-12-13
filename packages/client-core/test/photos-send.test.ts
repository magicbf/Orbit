import {
  decryptAttachment,
  encryptAttachment,
  decryptPreKeyMessage,
  fromBase64Url,
  openSealedSender,
  randomBytes,
  type KeyPair,
} from '@orbit/crypto';
import { decodeContent, LIMITS, type MessageContent } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { encryptedSize, REUPLOAD_AFTER_MS, validatePhoto } from '../src/photos';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, newContact, type OneTimePreKeyRecord, type OutboxRecord, type SignedPreKeyRecord } from '../src/state';
import type { LogEntry } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
const started: TestClient[] = [];

beforeAll(async () => {
  const base = testConfig();
  const unlimited = 1_000_000;
  world = await createWorld({
    limits: {
      ...base.limits,
      signupPerHour: unlimited,
      sendsPerAccountPerMinute: unlimited,
      sendRecipientsPerAccountPerHour: unlimited,
      sendTargetsPerAccountPerDay: unlimited,
      linkPerAccountPerHour: unlimited,
      deliveryTokenPerAccountPerHour: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
      blobUploadsPerAccountPerHour: unlimited,
      // In whole MiB on the server: a million bytes would be one.
      blobBytesPerAccountPerDay: 1_000_000 * 1_048_576,
    },
  });
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
});

afterAll(async () => {
  await world.close();
});

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  return c;
}

/** Marks `to` as already holding the profile key, so that only the photo is queued. */
async function skipProfileKey(from: TestClient, to: TestClient): Promise<void> {
  await from.store.seed(keys.contact(to.username), JSON.stringify({ ...newContact(to.username), profileKeySent: true }));
}

async function start(c: TestClient): Promise<void> {
  started.push(c);
  await c.client.start();
  await expect.poll(() => c.core.api !== undefined, WAIT).toBe(true);
}

/** `a` and `b` signed up; only `a` is started (`b` stays unstarted so that its keys can open what `a` sent). */
async function pair(): Promise<{ a: TestClient; b: TestClient }> {
  const a = await signedUp('a');
  const b = await signedUp('b');
  await skipProfileKey(a, b);
  return { a, b };
}

function jpeg(n = 3000): Uint8Array {
  const bytes = randomBytes(n);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  return bytes;
}

const isUpload = (r: { method: string; path: string }) => r.method === 'POST' && r.path === '/v1/blobs';
const isPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;

function uploads(c: TestClient): LogEntry[] {
  return c.transport.log.filter(isUpload);
}

interface SendBody {
  messages: { deviceId: number; envelope: string }[];
}

/** The first message envelope `from` posted to `to`, opened with `reader`'s keys (a started client would have consumed it). */
async function contentOf(reader: TestClient, from: TestClient, to: string): Promise<MessageContent> {
  const post = from.transport.log.filter(isPost(to)).find((p) => p.status === 204 || p.status === 200);
  if (post === undefined) throw new Error('nothing posted');
  const account = await loadAccount(reader.store);
  if (account === undefined) throw new Error('no account');
  const ours = storedIdentity(account.identityPrivateKey);
  const envelope = (post.body as SendBody).messages.find((m) => m.deviceId === account.deviceId)?.envelope;
  if (envelope === undefined) throw new Error('no envelope for the reader');
  const sealed = openSealedSender(ours, fromBase64Url(envelope));
  const signed = (await listJson<SignedPreKeyRecord>(reader.store, keys.signedPreKeyPrefix)).map((e) => e.value);
  const otps = (await listJson<OneTimePreKeyRecord>(reader.store, keys.oneTimePreKeyPrefix)).map((e) => e.value);
  const pair = (r: { privateKey: string; publicKey: string }): KeyPair => ({ privateKey: fromBase64Url(r.privateKey), publicKey: fromBase64Url(r.publicKey) });
  const r = decryptPreKeyMessage(
    ours,
    {
      signedPreKey: (id) => {
        const k = signed.find((s) => s.id === id);
        return k === undefined ? undefined : pair(k);
      },
      oneTimePreKey: (id) => {
        const k = otps.find((s) => s.id === id);
        return k === undefined ? undefined : pair(k);
      },
    },
    sealed.body,
  );
  const content = decodeContent(r.plaintext);
  if (content === null) throw new Error('unreadable');
  return content;
}

async function outbox(c: TestClient): Promise<OutboxRecord[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
}

describe('sendPhoto', () => {
  it('stores the message at once, with the bytes, before any network step', async () => {
    const { a, b } = await pair();
    const bytes = jpeg();
    const before = a.transport.log.length;
    const { id } = await a.client.sendPhoto(b.username, { bytes, width: 40, height: 30 }, 'look');
    expect(a.transport.log.length).toBe(before);
    expect(await a.client.messages(b.username)).toMatchObject([
      { id, direction: 'out', status: 'queued', body: 'look', photo: { width: 40, height: 30, state: 'ready' } },
    ]);
    expect([...(await a.client.photo({ conversation: b.username, id, direction: 'out' }))!]).toEqual([...bytes]);
    expect(await a.client.photo({ conversation: b.username, id: 'AAAAAAAAAAAAAAAAAAAAAA', direction: 'out' })).toBeNull();
    // The key never lives on the entry before the upload.
    expect(JSON.stringify(await outbox(a))).not.toContain('"key"');
  });

  it('uploads, then sends a text with the photo pointer; the blob decrypts to the JPEG', async () => {
    const { a, b } = await pair();
    const bytes = jpeg(5000);
    await start(a);
    const { id } = await a.client.sendPhoto(b.username, { bytes, width: 640, height: 480 }, 'caption');
    await expect.poll(async () => (await a.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    expect(uploads(a)).toHaveLength(1);
    expect(a.transport.log.filter((r) => r.path.startsWith('/v1/blobs') && r.authorized).length).toBe(1);
    const content = await contentOf(b, a, b.username);
    if (content.kind !== 'text') throw new Error('not text');
    expect(content).toMatchObject({ id, body: 'caption', photo: { width: 640, height: 480 } });
    const ref = content.photo!;
    const stored = await world.blobs.get(ref.blob);
    expect(stored!.length).toBe(ref.size);
    expect([...decryptAttachment(stored!, fromBase64Url(ref.key), fromBase64Url(ref.digest))]).toEqual([...bytes]);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
  });

  it('an empty caption is allowed for a photo', async () => {
    const { a, b } = await pair();
    await start(a);
    await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 1, height: 2048 }, '');
    await expect.poll(async () => (await a.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    const content = await contentOf(b, a, b.username);
    expect(content).toMatchObject({ kind: 'text', body: '', photo: { width: 1, height: 2048 } });
  });

  it('the own-device copy carries the same pointer', async () => {
    const { a, b } = await pair();
    const second = await world.addDevice(a);
    await start(a);
    await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 10, height: 10 }, 'x');
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    const toB = await contentOf(b, a, b.username);
    const toOwn = await contentOf(second, a, a.username);
    if (toB.kind !== 'text' || toOwn.kind !== 'text') throw new Error('not text');
    expect(toOwn.photo).toEqual(toB.photo);
    expect(toOwn.syncTo).toBe(b.username);
    expect(uploads(a)).toHaveLength(1);
  });

  it('rejects bad dimensions and an oversized photo with invalid_request, and stores nothing', async () => {
    const { a, b } = await pair();
    const snapshot = await a.store.snapshot();
    const ok = jpeg();
    const huge = new Uint8Array(LIMITS.maxBlobBytes - 100);
    const bad: [number, number, Uint8Array][] = [
      [0, 10, ok],
      [10, 0, ok],
      [2049, 10, ok],
      [10, 2049, ok],
      [1.5, 10, ok],
      [Number.NaN, 10, ok],
      [10, 10, new Uint8Array(0)],
      [10, 10, huge],
    ];
    for (const [width, height, bytes] of bad) {
      await rejectsWith(a.client.sendPhoto(b.username, { bytes, width, height }, ''), 'invalid_request');
    }
    await rejectsWith(a.client.sendPhoto('b!', { bytes: ok, width: 1, height: 1 }, ''), 'invalid_request');
    await rejectsWith(a.client.sendPhoto(b.username, { bytes: ok, width: 1, height: 1 }, 'x'.repeat(8001)), 'invalid_request');
    expect(await a.store.snapshot()).toEqual(snapshot);
  });

  it('the size check is arithmetic: the largest accepted JPEG fits the limit and one byte more is refused', () => {
    let lo = 1;
    let hi = LIMITS.maxBlobBytes;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (encryptedSize(mid) <= LIMITS.maxBlobBytes) lo = mid;
      else hi = mid - 1;
    }
    expect(encryptedSize(lo)).toBeLessThanOrEqual(LIMITS.maxBlobBytes);
    expect(encryptedSize(lo + 1)).toBeGreaterThan(LIMITS.maxBlobBytes);
    expect(() => validatePhoto({ bytes: new Uint8Array(lo), width: 1, height: 1 })).not.toThrow();
    expect(() => validatePhoto({ bytes: new Uint8Array(lo + 1), width: 1, height: 1 })).toThrow(OrbitError);
    // Matches the real encryption.
    expect(encryptAttachment(new Uint8Array(1234)).ciphertext.length).toBe(encryptedSize(1234));
  });

  it('retries an upload that fails on the network, with the normal backoff', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isUpload, 'fail-before', 1);
    const events: unknown[] = [];
    a.client.on('sent', (e) => events.push(e));
    await start(a);
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    // The connection coming up may end the delay at once; either way the message waited as `queued` for `network`.
    await expect.poll(async () => (await a.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    expect(events).toContainEqual({ id, conversation: b.username, status: 'queued', reason: 'network' });
    expect(uploads(a)).toHaveLength(2);
    expect(a.transport.log.filter(isPost(b.username))).toHaveLength(1);
  });

  it('too_large from the server fails the message with that reason', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isUpload, { respond: { status: 413, body: { error: 'too_large' } } }, 1);
    await start(a);
    const events: unknown[] = [];
    a.client.on('sent', (e) => events.push(e));
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await expect.poll(async () => (await a.client.messages(b.username))[0]?.status, WAIT).toBe('failed');
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'failed', reason: 'too_large' }]);
    expect(events).toContainEqual({ id, conversation: b.username, status: 'failed', reason: 'too_large' });
    expect(a.transport.log.filter(isPost(b.username))).toHaveLength(0);
  });

  it('a rate-limited upload backs off only its own entry: a text to someone else still goes', async () => {
    const { a, b } = await pair();
    const c = await signedUp('c');
    await skipProfileKey(a, c);
    a.transport.onRequest(isUpload, { respond: { status: 429, body: { error: 'rate_limited' }, retryAfterSeconds: 3600 } }, 1);
    await start(a);
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await expect.poll(() => uploads(a).length, WAIT).toBe(1);
    await a.client.send(c.username, 'hello');
    await expect.poll(() => a.transport.log.filter(isPost(c.username)).length, WAIT).toBe(1);
    // The photo itself waits for its Retry-After and is still queued.
    expect(a.transport.log.filter(isPost(b.username))).toHaveLength(0);
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'queued', reason: 'rate_limited' }]);
    const entry = (await outbox(a)).find((e) => e.id === id)!;
    expect(entry.nextAttemptAt).toBeGreaterThanOrEqual(a.clock.now() + 3_600_000);
  });

  it('invalid_request from the upload fails the message like too_large', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isUpload, { respond: { status: 400, body: { error: 'invalid_request' } } }, 1);
    await start(a);
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await expect.poll(async () => (await a.client.messages(b.username))[0]?.status, WAIT).toBe('failed');
    expect(await a.client.messages(b.username)).toMatchObject([{ id, status: 'failed', reason: 'invalid_request' }]);
    expect(uploads(a)).toHaveLength(1);
  });

  it('after an upload and a restart the entry sends without uploading again', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 1000);
    await start(a);
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, 'again');
    await expect.poll(() => a.transport.log.filter(isPost(b.username)).length, WAIT).toBeGreaterThan(0);
    const [entry] = await outbox(a);
    expect(entry!.photo).toMatchObject({ ref: { size: expect.any(Number) }, uploadedAt: a.clock.now() });
    const ref = entry!.photo!.ref!;
    await a.client.stop();

    const again = world.reopen(a);
    await start(again);
    await expect.poll(async () => (await again.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    expect(uploads(again)).toHaveLength(0);
    const content = await contentOf(b, again, b.username);
    expect(content).toMatchObject({ id, kind: 'text', photo: ref });
  });

  it('an upload older than 29 days is uploaded again first', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 1000);
    await start(a);
    await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await expect.poll(() => a.transport.log.filter(isPost(b.username)).length, WAIT).toBeGreaterThan(0);
    const [entry] = await outbox(a);
    const oldRef = entry!.photo!.ref!;
    await a.client.stop();
    // The failed attempt left built envelopes carrying the old pointer; only the upload's age is changed.
    expect(entry!.legs[0]!.envelopes.length).toBeGreaterThan(0);
    const key = keys.outbox(entry!.at, entry!.id);
    const aged: OutboxRecord = { ...entry!, photo: { ...entry!.photo!, uploadedAt: a.clock.now() - REUPLOAD_AFTER_MS - 1 } };
    await a.store.seed(key, JSON.stringify(aged));

    const again = world.reopen(a);
    await start(again);
    await expect.poll(async () => (await again.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    expect(uploads(again)).toHaveLength(1);
    const content = await contentOf(b, again, b.username);
    if (content.kind !== 'text') throw new Error('not text');
    expect(content.photo!.blob).not.toBe(oldRef.blob);
    expect(await world.blobs.get(content.photo!.blob)).not.toBeNull();
  });

  it('an upload just under 29 days old is kept', async () => {
    const { a, b } = await pair();
    a.transport.onRequest(isPost(b.username), 'fail-before', 1000);
    await start(a);
    await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await expect.poll(() => a.transport.log.filter(isPost(b.username)).length, WAIT).toBeGreaterThan(0);
    const [entry] = await outbox(a);
    await a.client.stop();
    const again = world.reopen(a);
    await again.clock.advance(REUPLOAD_AFTER_MS - 1000);
    await start(again);
    await expect.poll(async () => (await again.client.messages(b.username))[0]?.status, WAIT).toBe('sent');
    expect(uploads(again)).toHaveLength(0);
    expect(entry!.photo!.ref).toBeDefined();
  });

  it('discarding a photo message deletes its bytes', async () => {
    const { a, b } = await pair();
    const { id } = await a.client.sendPhoto(b.username, { bytes: jpeg(), width: 5, height: 5 }, '');
    await a.client.discard(id);
    expect(await a.client.photo({ conversation: b.username, id, direction: 'out' })).toBeNull();
    expect(await a.client.messages(b.username)).toEqual([]);
  });
});
