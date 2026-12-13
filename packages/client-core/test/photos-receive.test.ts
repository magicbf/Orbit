import { encryptAttachment, randomBytes, toBase64Url } from '@orbit/crypto';
import { encodeContent, type PhotoRef } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { keys, listJson, loadAccount, type MessageRecord } from '../src/state';
import type { ClientEvents } from '../src/types';
import { newMessageId, RawPeer } from './helpers/raw-peer';
import { createWorld, receive, type TestClient, type World } from './helpers/world';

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

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
}

function jpeg(n = 3000): Uint8Array {
  const bytes = randomBytes(n);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  return bytes;
}

const isBlobGet = (r: { method: string; path: string }): boolean => r.method === 'GET' && r.path.startsWith('/v1/blobs/');
const gets = (c: TestClient) => c.transport.log.filter(isBlobGet);
const photoKeys = async (c: TestClient): Promise<string[]> => (await c.store.list('photo/')).map((e) => e.key);
const stateOf = async (c: TestClient, conv: string, id: string): Promise<string | undefined> =>
  (await c.client.messages(conv)).find((m) => m.id === id)?.photo?.state;

/** A photo of `plain`, uploaded by `uploader` (any signed-in client), as the content a sender would make. */
async function uploaded(uploader: TestClient, plain: Uint8Array): Promise<{ ref: PhotoRef; cipher: Uint8Array }> {
  const { ciphertext, key, digest } = encryptAttachment(plain);
  const blob = await uploader.core.api.uploadBlob(ciphertext);
  return { ref: { blob, key: toBase64Url(key), digest: toBase64Url(digest), size: ciphertext.length, width: 5, height: 5 }, cipher: ciphertext };
}

/** Delivers a photo message from a raw contact `peer` to `c` through the receive path. */
async function deliver(c: TestClient, peer: RawPeer, ref: PhotoRef, id = newMessageId(), o: { syncTo?: string } = {}): Promise<string> {
  const plaintext = encodeContent({ id, t: 1, kind: 'text', body: '', photo: ref, ...(o.syncTo === undefined ? {} : { syncTo: o.syncTo }) });
  const envelope = peer.sessions.length === 0 ? peer.raw(plaintext, { bundle: await peer.bundleOf(c.store) }) : peer.raw(plaintext);
  expect(await receive(c, envelope)).toBe('stored');
  return id;
}

/** Polls the state of a photo while moving the client's clock, as the waits between download tries need it. */
const stateAfterWaits = (c: TestClient, conv: string, id: string) => async (): Promise<string | undefined> => {
  await c.clock.advance(12_000);
  return stateOf(c, conv, id);
};

async function receiver(): Promise<{ c: TestClient; photos: ClientEvents['photo'][] }> {
  const c = world.newClient('rcv');
  await world.signUp(c);
  const photos: ClientEvents['photo'][] = [];
  c.client.on('photo', (e) => photos.push(e));
  return { c, photos };
}

describe('receiving a photo from a contact', () => {
  it('arrives as downloading, then ready with the exact bytes, without a token', async () => {
    const { c, photos } = await receiver();
    const peer = new RawPeer('alice_rx');
    const plain = jpeg();
    const { ref } = await uploaded(c, plain);
    const shown: ClientEvents['message'][] = [];
    c.client.on('message', (e) => shown.push(e));
    const id = await deliver(c, peer, ref);
    expect(shown[0]!.message.photo).toEqual({ width: 5, height: 5, state: 'downloading' });
    await expect.poll(() => stateOf(c, peer.username, id), WAIT).toBe('ready');
    expect([...(await c.client.photo({ conversation: peer.username, id, direction: 'in' }))!]).toEqual([...plain]);
    expect(photos).toEqual([{ conversation: peer.username, id }]);
    expect(gets(c)).toHaveLength(1);
    expect(gets(c)[0]!.authorized).toBe(false);
    // The pointer (a key) is not kept once the photo is.
    const rec = (await listJson<MessageRecord>(c.store, keys.messagePrefix(peer.username)))[0]!.value;
    expect(rec.photo).toEqual({ width: 5, height: 5, state: 'ready' });
  });

  it('downloads without being signed in to a running connection (the client need not be started)', async () => {
    const { c } = await receiver();
    expect((await loadAccount(c.store))?.token).toBeTypeOf('string');
    expect(c.transport.sockets()).toBe(0);
    const peer = new RawPeer('alice_rx2');
    const { ref } = await uploaded(c, jpeg(100));
    const id = await deliver(c, peer, ref);
    await expect.poll(() => stateOf(c, peer.username, id), WAIT).toBe('ready');
  });
});

describe('bad downloads', () => {
  async function failing(tamper: (ref: PhotoRef, cipher: Uint8Array) => Promise<void> | void): Promise<{ c: TestClient; peer: RawPeer; id: string; ref: PhotoRef; cipher: Uint8Array; photos: ClientEvents['photo'][] }> {
    const { c, photos } = await receiver();
    const peer = new RawPeer('alice_bad');
    const { ref, cipher } = await uploaded(c, jpeg());
    await tamper(ref, cipher);
    const id = await deliver(c, peer, ref);
    await expect.poll(stateAfterWaits(c, peer.username, id), WAIT).toBe('failed');
    return { c, peer, id, ref, cipher, photos };
  }

  it('a 404 counts three tries, then failed with no bytes; retryPhoto tries again', async () => {
    const { c, peer, id, ref, cipher, photos } = await failing(async (r) => world.blobs.delete(r.blob));
    expect(gets(c)).toHaveLength(3);
    expect(await photoKeys(c)).toEqual([]);
    expect(await c.client.photo({ conversation: peer.username, id, direction: 'in' })).toBeNull();
    expect(photos).toEqual([{ conversation: peer.username, id }]);
    // The blob is back (a retry after a restore of the server); retry resets the tries.
    await world.blobs.put(ref.blob, cipher);
    await c.client.retryPhoto({ conversation: peer.username, id, direction: 'in' });
    await expect.poll(() => stateOf(c, peer.username, id), WAIT).toBe('ready');
    expect(gets(c)).toHaveLength(4);
    expect(photos).toHaveLength(3);
  });

  it('a wrong length is a failed try', async () => {
    const { c } = await failing(async (r, cipher) => world.blobs.put(r.blob, new Uint8Array([...cipher, 0])));
    expect(gets(c)).toHaveLength(3);
    expect(await photoKeys(c)).toEqual([]);
  });

  it('a digest mismatch is a failed try', async () => {
    const { c } = await failing(async (r, cipher) => {
      const bad = cipher.slice();
      bad[bad.length - 1]! ^= 1;
      await world.blobs.put(r.blob, bad);
    });
    expect(gets(c)).toHaveLength(3);
    expect(await photoKeys(c)).toEqual([]);
  });

  it('a network error is a failed try, and a restart tries again from three', async () => {
    const { c, photos } = await receiver();
    const peer = new RawPeer('alice_net');
    const { ref } = await uploaded(c, jpeg());
    c.transport.onRequest(isBlobGet, 'fail-before', 3);
    const id = await deliver(c, peer, ref);
    await expect.poll(stateAfterWaits(c, peer.username, id), WAIT).toBe('failed');
    expect(gets(c)).toHaveLength(3);
    expect(await photoKeys(c)).toEqual([]);
    expect(photos).toHaveLength(1);

    const again = world.reopen(c);
    again.client.on('photo', (e) => photos.push(e));
    await start(again);
    await expect.poll(() => stateOf(again, peer.username, id), WAIT).toBe('ready');
    expect(photos).toHaveLength(3);
    expect(await again.client.photo({ conversation: peer.username, id, direction: 'in' })).not.toBeNull();
  });

  it('spaces the tries: 2 s before the second, 10 s before the third', async () => {
    const { c } = await receiver();
    const peer = new RawPeer('alice_spaced');
    const { ref } = await uploaded(c, jpeg());
    c.transport.onRequest(isBlobGet, 'fail-before', 2);
    const id = await deliver(c, peer, ref);
    await expect.poll(() => gets(c).length, WAIT).toBe(1);
    await c.clock.advance(1_999);
    await c.core.photos.idle();
    expect(gets(c)).toHaveLength(1);
    await c.clock.advance(1);
    await expect.poll(() => gets(c).length, WAIT).toBe(2);
    await c.clock.advance(9_999);
    await c.core.photos.idle();
    expect(gets(c)).toHaveLength(2);
    await c.clock.advance(1);
    await expect.poll(() => stateOf(c, peer.username, id), WAIT).toBe('ready');
    expect(gets(c)).toHaveLength(3);
  });

  it('retryPhoto of a photo that is not failed is invalid_state', async () => {
    const { c } = await receiver();
    const peer = new RawPeer('alice_ok');
    const { ref } = await uploaded(c, jpeg(100));
    const id = await deliver(c, peer, ref);
    await expect.poll(() => stateOf(c, peer.username, id), WAIT).toBe('ready');
    await expect(c.client.retryPhoto({ conversation: peer.username, id, direction: 'in' })).rejects.toMatchObject({ code: 'invalid_state' });
    await expect(c.client.retryPhoto({ conversation: peer.username, id: 'nope', direction: 'in' })).rejects.toMatchObject({ code: 'invalid_state' });
  });

  it('a restart resumes a download that was still running', async () => {
    const { c } = await receiver();
    const peer = new RawPeer('alice_resume');
    const { ref } = await uploaded(c, jpeg());
    // Never answers: the process "dies" with the photo downloading.
    const real = c.transport.request.bind(c.transport);
    let asked = 0;
    c.transport.request = (req) => (isBlobGet(req) ? (asked++, new Promise(() => {})) : real(req));
    const id = await deliver(c, peer, ref);
    await expect.poll(() => asked, WAIT).toBe(1);
    expect(await stateOf(c, peer.username, id)).toBe('downloading');
    const again = world.reopen(c);
    await start(again);
    await expect.poll(() => stateOf(again, peer.username, id), WAIT).toBe('ready');
  });
});

describe('photo bytes belong to their own chat and direction', () => {
  const ref = (id: string, conversation: string, direction: 'in' | 'out') => ({ conversation, id, direction });

  it("a contact that reuses the id of our sent photo does not replace our bytes", async () => {
    const { c } = await receiver();
    const peer = new RawPeer('alice_clash');
    // The contact is known (pinned) before we write to it.
    await deliver(c, peer, (await uploaded(c, jpeg(100))).ref);
    const mine = jpeg(200);
    const { id } = await c.client.sendPhoto(peer.username, { bytes: mine, width: 5, height: 5 }, '');
    const theirs = jpeg(300);
    const { ref: theirRef } = await uploaded(c, theirs);
    await deliver(c, peer, theirRef, id);
    await expect.poll(async () => (await c.client.messages(peer.username)).filter((m) => m.photo?.state === 'ready').length, WAIT).toBe(3);
    expect([...(await c.client.photo(ref(id, peer.username, 'out')))!]).toEqual([...mine]);
    expect([...(await c.client.photo(ref(id, peer.username, 'in')))!]).toEqual([...theirs]);
  });

  it('deleting one chat leaves the photo of another chat with the same id', async () => {
    const { c } = await receiver();
    const p1 = new RawPeer('alice_one');
    const p2 = new RawPeer('alice_two');
    const id = newMessageId();
    const one = jpeg(200);
    const two = jpeg(300);
    await deliver(c, p1, (await uploaded(c, one)).ref, id);
    await deliver(c, p2, (await uploaded(c, two)).ref, id);
    await expect.poll(() => photoKeys(c).then((k) => k.length), WAIT).toBe(2);
    await c.client.contacts.block(p1.username);
    expect(await c.client.photo(ref(id, p1.username, 'in'))).toBeNull();
    expect([...(await c.client.photo(ref(id, p2.username, 'in')))!]).toEqual([...two]);
  });

  it('retryPhoto retries the photo of the chat it names', async () => {
    const { c } = await receiver();
    const p1 = new RawPeer('alice_r1');
    const p2 = new RawPeer('alice_r2');
    const id = newMessageId();
    const a = await uploaded(c, jpeg(200));
    const b = await uploaded(c, jpeg(300));
    world.blobs.delete(a.ref.blob);
    world.blobs.delete(b.ref.blob);
    await deliver(c, p1, a.ref, id);
    await deliver(c, p2, b.ref, id);
    await expect.poll(async () => `${await stateAfterWaits(c, p1.username, id)()}/${await stateAfterWaits(c, p2.username, id)()}`, WAIT).toBe('failed/failed');
    await world.blobs.put(b.ref.blob, b.cipher);
    await c.client.retryPhoto(ref(id, p2.username, 'in'));
    await expect.poll(() => stateOf(c, p2.username, id), WAIT).toBe('ready');
    expect(await stateOf(c, p1.username, id)).toBe('failed');
  });
});

describe('a chat deleted while its photo downloads', () => {
  it('writes neither the photo nor the message when the download ends later', async () => {
    const { c, photos } = await receiver();
    const peer = new RawPeer('alice_gone');
    const { ref } = await uploaded(c, jpeg());
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const real = c.transport.request.bind(c.transport);
    let asked = 0;
    c.transport.request = async (req) => {
      if (isBlobGet(req)) {
        asked++;
        await gate;
      }
      return real(req);
    };
    const id = await deliver(c, peer, ref);
    await expect.poll(() => asked, WAIT).toBe(1);
    await c.client.contacts.block(peer.username);
    release();
    await c.core.photos.idle();
    expect(await photoKeys(c)).toEqual([]);
    expect(await c.client.messages(peer.username)).toEqual([]);
    expect(await c.store.list(keys.messagePrefix(peer.username))).toEqual([]);
    expect(photos).toEqual([]);
    expect(id).toBeTypeOf('string');
  });
});

describe('deleting a request', () => {
  it('deletes stray photo bytes with its messages', async () => {
    const { c } = await receiver();
    const s = world.newClient('stranger');
    await world.signUp(s);
    const first = await RawPeer.ownDevice(s.store, 1);
    const { ref } = await uploaded(c, jpeg(100));
    const plaintext = encodeContent({ id: newMessageId(), t: 1, kind: 'text', body: 'x', photo: ref });
    expect(await receive(c, first.raw(plaintext, { bundle: await first.bundleOf(c.store) }), { stranger: true })).toBe('stored');
    const old = (await listJson<MessageRecord>(c.store, keys.messagePrefix(s.username)))[0]!.value;
    // Pretend the bytes were kept (a request never downloads; the key must still not survive a wipe).
    await c.store.batch([{ type: 'put', key: keys.photo(s.username, 'in', old.id), value: 'AAAA' }]);
    await c.client.requests.delete(s.username);
    expect(await photoKeys(c)).toEqual([]);
  });
});

/** Alice (`a1`, and `a2` when `second`) and bob, all started; bob's photo waits as a request. */
async function requestedPhoto(second: boolean): Promise<{ a1: TestClient; a2?: TestClient; b: TestClient; id: string; plain: Uint8Array }> {
  const a1 = world.newClient('pa', { shareProfileKey: true });
  const b = world.newClient('pb', { shareProfileKey: true });
  await world.signUp(a1);
  await world.signUp(b);
  const a2 = second ? await world.addDevice(a1) : undefined;
  await start(a1);
  if (a2 !== undefined) await start(a2);
  await start(b);
  const plain = jpeg();
  const { id } = await b.client.sendPhoto(a1.username, { bytes: plain, width: 5, height: 5 }, '');
  const devices = a2 === undefined ? [a1] : [a1, a2];
  for (const d of devices) await expect.poll(async () => (await d.client.requests.list()).length, WAIT).toBe(1);
  return { a1, ...(a2 === undefined ? {} : { a2 }), b, id, plain };
}

describe('photos from a request', () => {
  it('is stored as request, not fetched while it is only looked at, and fetched on accept', async () => {
    const { a1, b, id, plain } = await requestedPhoto(false);
    const photos: ClientEvents['photo'][] = [];
    a1.client.on('photo', (e) => photos.push(e));
    expect(await stateOf(a1, b.username, id)).toBe('request');
    await a1.client.requests.list();
    await a1.client.messages(b.username);
    expect(gets(a1)).toHaveLength(0);
    expect(await photoKeys(a1)).toEqual([]);
    await a1.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a1, b.username, id), WAIT).toBe('ready');
    expect([...(await a1.client.photo({ conversation: b.username, id, direction: 'in' }))!]).toEqual([...plain]);
    expect(gets(a1)).toHaveLength(1);
    expect(photos).toEqual([
      { conversation: b.username, id },
      { conversation: b.username, id },
    ]);
  });

  it('replying to the request accepts it and fetches the photo', async () => {
    const { a1, b, id, plain } = await requestedPhoto(false);
    expect(await stateOf(a1, b.username, id)).toBe('request');
    await a1.client.send(b.username, 'hi');
    await expect.poll(() => stateOf(a1, b.username, id), WAIT).toBe('ready');
    expect([...(await a1.client.photo({ conversation: b.username, id, direction: 'in' }))!]).toEqual([...plain]);
    expect(gets(a1)).toHaveLength(1);
  });

  it('accepting on a second own device starts the download on this device too', async () => {
    const { a1, a2, b, id, plain } = await requestedPhoto(true);
    expect(await stateOf(a2!, b.username, id)).toBe('request');
    expect(gets(a2!)).toHaveLength(0);
    await a1.client.requests.accept(b.username);
    await expect.poll(() => stateOf(a2!, b.username, id), WAIT).toBe('ready');
    expect([...(await a2!.client.photo({ conversation: b.username, id, direction: 'in' }))!]).toEqual([...plain]);
    expect(gets(a2!)).toHaveLength(1);
    expect(gets(a2!)[0]!.authorized).toBe(false);
  });

  it('blocking leaves no photo entry and makes no GET', async () => {
    const { a1, b, id } = await requestedPhoto(false);
    await a1.client.contacts.block(b.username);
    expect(await photoKeys(a1)).toEqual([]);
    expect(await stateOf(a1, b.username, id)).toBeUndefined();
    expect(gets(a1)).toHaveLength(0);
  });

  it('deleting the request leaves no photo entry and makes no GET', async () => {
    const { a1, b } = await requestedPhoto(false);
    await a1.client.requests.delete(b.username);
    expect(await photoKeys(a1)).toEqual([]);
    expect(await a1.store.list(keys.messagePrefix(b.username))).toEqual([]);
    expect(gets(a1)).toHaveLength(0);
  });
});

describe('own devices', () => {
  it("the other own device downloads a photo's sync copy; the sending device does not download its own", async () => {
    const a1 = world.newClient('sa', { shareProfileKey: true });
    const b = world.newClient('sb', { shareProfileKey: true });
    await world.signUp(a1);
    await world.signUp(b);
    const a2 = await world.addDevice(a1);
    await start(a1);
    await start(a2);
    await start(b);
    const plain = jpeg();
    const { id } = await a1.client.sendPhoto(b.username, { bytes: plain, width: 5, height: 5 }, 'hi');
    await expect.poll(() => stateOf(a2, b.username, id), WAIT).toBe('ready');
    expect([...(await a2.client.photo({ conversation: b.username, id, direction: 'out' }))!]).toEqual([...plain]);
    expect((await a2.client.messages(b.username)).find((m) => m.id === id)).toMatchObject({ direction: 'out', body: 'hi' });
    expect(gets(a2)).toHaveLength(1);
    expect(gets(a1)).toHaveLength(0);
    // The sender still shows its own bytes.
    expect([...(await a1.client.photo({ conversation: b.username, id, direction: 'out' }))!]).toEqual([...plain]);
  });
});
