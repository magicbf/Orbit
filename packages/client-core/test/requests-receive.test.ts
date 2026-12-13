import { randomBytes, toBase64Url } from '@orbit/crypto';
import { encodeContent } from '@orbit/protocol';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { TIMING } from '../src/constants';
import { keys, listJson, loadSessions, newContact, put, readJson, type ContactRecord } from '../src/state';
import type { ClientEvents } from '../src/types';
import { newMessageId, RawPeer } from './helpers/raw-peer';
import { createWorld, receive as receiveKnown, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

/** Every name in these tests is a real stranger: the request check must run. */
const receive = (c: TestClient, envelope: Uint8Array): ReturnType<typeof receiveKnown> => receiveKnown(c, envelope, { stranger: true });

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
      deliveryTokenPerAccountPerHour: unlimited,
      bundlesPerAccountPerHour: unlimited,
      bundleTargetsPerAccountPerHour: unlimited,
      bundlesPerIpPerHour: unlimited,
    },
  });
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
});

afterAll(async () => {
  await world.close();
});

async function signedUp(name: string, shareProfileKey = false): Promise<TestClient> {
  const c = world.newClient(name, { shareProfileKey });
  await world.signUp(c);
  return c;
}

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.includes('online'), WAIT).toBe(true);
}

interface Recorded {
  received: ClientEvents['requestReceived'][];
  changed: ClientEvents['requestChanged'][];
  undecryptable: ClientEvents['undecryptable'][];
  messages: ClientEvents['message'][];
}

function listen(c: TestClient): Recorded {
  const r: Recorded = { received: [], changed: [], undecryptable: [], messages: [] };
  c.client.on('requestReceived', (e) => r.received.push(e));
  c.client.on('requestChanged', (e) => r.changed.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  c.client.on('message', (e) => r.messages.push(e));
  return r;
}

const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));

/** A raw peer holding the identity of the signed-up client `s` (so the server's record of the name matches it). */
const asStranger = (s: TestClient, deviceId = 1): Promise<RawPeer> => RawPeer.ownDevice(s.store, deviceId);

const profileKeyContent = (): Uint8Array => encodeContent({ id: newMessageId(), t: 1, kind: 'profile_key', key: toBase64Url(randomBytes(32)) });

const isIdentityOf = (u: string) => (r: { method: string; path: string }) => r.method === 'GET' && r.path === `/v1/identity/${u}`;

describe('request check on receive', () => {
  let c: TestClient;
  let ev: Recorded;

  beforeAll(async () => {
    c = await signedUp('rcv');
    ev = listen(c);
  });

  it('a stranger whose first envelope is text becomes a request and no conversation', async () => {
    const s = await signedUp('st1');
    const peer = await asStranger(s);
    const { envelope } = peer.first(await peer.bundleOf(c.store), 'hello stranger');
    expect(await receive(c, envelope)).toBe('stored');
    const rec = await contactOf(c, s.username);
    expect(rec?.state).toBe('request');
    expect(rec?.requestCount).toBe(1);
    expect(rec?.identityKey).toBe(toBase64Url(peer.identity.signing.publicKey));
    expect(rec?.deviceIds).toEqual([1]);
    expect(rec?.listVersion).toBeGreaterThan(0);
    expect((await c.client.messages(s.username)).map((m) => m.body)).toEqual(['hello stranger']);
    expect((await c.client.conversations()).map((x) => x.username)).not.toContain(s.username);
    expect(ev.received).toEqual([{ username: s.username }]);
    expect(await loadSessions(c.store, s.username, 1)).toBeDefined();
    // A second message is stored and reported as a change, not as a new request.
    expect(await receive(c, peer.next('again').envelope)).toBe('stored');
    expect((await contactOf(c, s.username))?.requestCount).toBe(2);
    expect(ev.received).toHaveLength(1);
    expect(ev.changed).toContainEqual({ username: s.username });
  });

  it('a profile_key first creates a silent request that the first text announces', async () => {
    const s = await signedUp('st2', true);
    const peer = await asStranger(s);
    const key = toBase64Url(randomBytes(32));
    const before = ev.received.length;
    const pk = peer.raw(encodeContent({ id: newMessageId(), t: 1, kind: 'profile_key', key }), { bundle: await peer.bundleOf(c.store) });
    expect(await receive(c, pk)).toBe('stored');
    const rec = await contactOf(c, s.username);
    expect(rec?.state).toBe('request');
    expect(rec?.requestCount).toBe(0);
    expect(rec?.profileKey).toBe(key);
    expect(rec?.identityKey).toBe(toBase64Url(peer.identity.signing.publicKey));
    expect(await c.client.messages(s.username)).toEqual([]);
    expect(ev.received).toHaveLength(before);
    expect(await receive(c, peer.next('now the text').envelope)).toBe('stored');
    expect((await contactOf(c, s.username))?.requestCount).toBe(1);
    expect(ev.received.slice(before)).toEqual([{ username: s.username }]);
    expect((await c.client.conversations()).map((x) => x.username)).not.toContain(s.username);
  });

  it('a forged sender name is dropped with no record', async () => {
    const alice = await signedUp('fa');
    const mallory = new RawPeer(alice.username);
    const { envelope } = mallory.first(await mallory.bundleOf(c.store), 'I am alice');
    const reqs = ev.received.length;
    expect(await receive(c, envelope)).toBe('dropped');
    expect(await contactOf(c, alice.username)).toBeUndefined();
    expect(await loadSessions(c.store, alice.username, 1)).toBeUndefined();
    expect(await c.client.messages(alice.username)).toEqual([]);
    expect(ev.received).toHaveLength(reqs);
    // The same through a profile_key.
    const m2 = new RawPeer(alice.username);
    expect(await receive(c, m2.raw(profileKeyContent(), { bundle: await m2.bundleOf(c.store) }))).toBe('dropped');
    expect(await contactOf(c, alice.username)).toBeUndefined();
  });

  it('a name the server does not know is dropped', async () => {
    const ghost = new RawPeer(`ghost_${toBase64Url(randomBytes(5)).toLowerCase().replace(/[-_]/g, 'x')}`);
    expect(await receive(c, ghost.first(await ghost.bundleOf(c.store), 'boo').envelope)).toBe('dropped');
    expect(await contactOf(c, ghost.username)).toBeUndefined();
  });

  it('a device id that is not in the name\'s list is dropped', async () => {
    const s = await signedUp('st3');
    const peer = await asStranger(s, 7);
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'phantom device').envelope)).toBe('dropped');
    expect(await contactOf(c, s.username)).toBeUndefined();
    expect(await loadSessions(c.store, s.username, 7)).toBeUndefined();
  });

  it('lookup failure writes nothing and the same envelope is accepted once the lookup works', async () => {
    const s = await signedUp('st4');
    const peer = await asStranger(s);
    const bundle = await peer.bundleOf(c.store);
    const oneTimeBefore = (await listJson(c.store, keys.oneTimePreKeyPrefix)).length;
    const { envelope } = peer.first(bundle, 'patience');
    for (const fault of ['fail-before', { respond: { status: 503, body: {} } }, { respond: { status: 429, body: { error: 'rate_limited' } } }] as const) {
      c.transport.onRequest(isIdentityOf(s.username), fault);
      const writes = c.store.batches.length;
      expect(await receive(c, envelope)).toBe('retry');
      expect(await contactOf(c, s.username)).toBeUndefined();
      expect(await loadSessions(c.store, s.username, 1)).toBeUndefined();
      expect((await listJson(c.store, keys.oneTimePreKeyPrefix)).length).toBe(oneTimeBefore);
      expect(c.store.batches.length).toBe(writes);
    }
    expect(await receive(c, envelope)).toBe('stored');
    expect((await contactOf(c, s.username))?.state).toBe('request');
    // The session works: the next message of the same chain decrypts.
    expect(await receive(c, peer.next('second').envelope)).toBe('stored');
    expect((await c.client.messages(s.username)).map((m) => m.body)).toEqual(['patience', 'second']);
  });

  it('the 21st message of a request is acknowledged and dropped, the session still advances', async () => {
    const s = await signedUp('st5');
    const peer = await asStranger(s);
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'm1').envelope)).toBe('stored');
    for (let i = 2; i <= TIMING.maxRequestMessages; i++) expect(await receive(c, peer.next(`m${i}`).envelope)).toBe('stored');
    expect((await contactOf(c, s.username))?.requestCount).toBe(TIMING.maxRequestMessages);
    expect(await receive(c, peer.next('m21').envelope)).toBe('dropped');
    expect(await receive(c, peer.next('m22').envelope)).toBe('dropped');
    expect((await contactOf(c, s.username))?.requestCount).toBe(TIMING.maxRequestMessages);
    expect(await c.client.messages(s.username, { limit: 500 })).toHaveLength(TIMING.maxRequestMessages);
  });

  it('the 20-message cap also holds for a request that began with a profile_key', async () => {
    const s = await signedUp('st8', true);
    const peer = await asStranger(s);
    const pk = peer.raw(profileKeyContent(), { bundle: await peer.bundleOf(c.store) });
    expect(await receive(c, pk)).toBe('stored');
    expect((await contactOf(c, s.username))?.requestCount).toBe(0);
    for (let i = 1; i <= TIMING.maxRequestMessages; i++) expect(await receive(c, peer.next(`p${i}`).envelope)).toBe('stored');
    expect((await contactOf(c, s.username))?.requestCount).toBe(TIMING.maxRequestMessages);
    expect(await receive(c, peer.next('p21').envelope)).toBe('dropped');
    expect((await contactOf(c, s.username))?.requestCount).toBe(TIMING.maxRequestMessages);
    expect(await c.client.messages(s.username, { limit: 500 })).toHaveLength(TIMING.maxRequestMessages);
  });

  it('an open request under a key the server does not list is dropped and stays as it was', async () => {
    const s = await signedUp('st9');
    const peer = await asStranger(s);
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'real one').envelope)).toBe('stored');
    const before = await contactOf(c, s.username);
    const reqs = ev.received.length;
    const mallory = new RawPeer(s.username, 1, { stranger: true });
    expect(await receive(c, mallory.first(await mallory.bundleOf(c.store), 'impostor').envelope)).toBe('dropped');
    const m2 = new RawPeer(s.username, 1, { stranger: true });
    expect(await receive(c, m2.raw(profileKeyContent(), { bundle: await m2.bundleOf(c.store) }))).toBe('dropped');
    expect(await contactOf(c, s.username)).toEqual(before);
    expect(before?.state).toBe('request');
    expect(await listJson(c.store, keys.heldPrefix(s.username))).toEqual([]);
    expect((await c.client.messages(s.username)).map((m) => m.body)).toEqual(['real one']);
    expect(ev.received).toHaveLength(reqs);
    expect((await c.client.conversations()).map((x) => x.username)).not.toContain(s.username);
    // The genuine stranger still reaches the request.
    expect(await receive(c, peer.next('still me').envelope)).toBe('stored');
  });

  it('a stranger the server now lists under a new key replaces the open request, which stays a request', async () => {
    const s = await signedUp('st10');
    const peer = await asStranger(s);
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'old key 1').envelope)).toBe('stored');
    expect(await receive(c, peer.next('old key 2').envelope)).toBe('stored');
    // The account is deleted and the name taken again under a new identity.
    await world.db.pool.query('DELETE FROM accounts WHERE username = $1', [s.username]);
    const s2 = world.newClient('st10b');
    s2.username = s.username;
    await world.signUp(s2);
    const peer2 = await asStranger(s2);
    expect(toBase64Url(peer2.identity.signing.publicKey)).not.toBe(toBase64Url(peer.identity.signing.publicKey));
    const reqs = ev.received.length;
    expect(await receive(c, peer2.first(await peer2.bundleOf(c.store), 'new key').envelope)).toBe('stored');
    const rec = await contactOf(c, s.username);
    expect(rec).toMatchObject({ state: 'request', requestCount: 1, identityKey: toBase64Url(peer2.identity.signing.publicKey), heldCount: 0 });
    expect(rec?.changedKey).toBeNull();
    expect((await c.client.messages(s.username)).map((m) => m.body)).toEqual(['new key']);
    expect((await listJson(c.store, keys.sessionPrefix(s.username))).length).toBe(1);
    expect(ev.received.slice(reqs)).toEqual([{ username: s.username }]);
    expect((await c.client.conversations()).map((x) => x.username)).not.toContain(s.username);
    expect(await receive(c, peer2.next('and more').envelope)).toBe('stored');
    // Through a profile_key too: the next re-key restarts at count 0 and reports a change.
    await world.db.pool.query('DELETE FROM accounts WHERE username = $1', [s.username]);
    const s3 = world.newClient('st10c');
    s3.username = s.username;
    await world.signUp(s3);
    const peer3 = await asStranger(s3);
    const changed = ev.changed.length;
    expect(await receive(c, peer3.raw(profileKeyContent(), { bundle: await peer3.bundleOf(c.store) }))).toBe('stored');
    expect(await contactOf(c, s.username)).toMatchObject({ state: 'request', requestCount: 0, identityKey: toBase64Url(peer3.identity.signing.publicKey) });
    expect(await c.client.messages(s.username)).toEqual([]);
    expect(ev.changed.slice(changed)).toEqual([{ username: s.username }]);
  });

  it('the 51st request is dropped', async () => {
    const d = await signedUp('cap');
    await d.store.batch(
      Array.from({ length: TIMING.maxOpenRequests }, (_, i) =>
        put(keys.contact(`seeded_${i}`), { ...newContact(`seeded_${i}`), state: 'request', requestCount: 1 }),
      ),
    );
    const s = await signedUp('st6');
    const peer = await asStranger(s);
    expect(await receive(d, peer.first(await peer.bundleOf(d.store), 'one too many').envelope)).toBe('dropped');
    expect(await contactOf(d, s.username)).toBeUndefined();
    expect(await loadSessions(d.store, s.username, 1)).toBeUndefined();
    // A request that exists keeps receiving.
    const first = new RawPeer(s.username, 1, { identity: peer.identity });
    await d.store.batch([put(keys.contact(s.username), { ...newContact(s.username), state: 'request', identityKey: toBase64Url(peer.identity.signing.publicKey), requestCount: 1 })]);
    expect(await receive(d, first.first(await first.bundleOf(d.store), 'still welcome').envelope)).toBe('stored');
  });

  it('requests that hold no message do not fill the cap: the oldest of them makes room for a new stranger', async () => {
    const d = await signedUp('capz');
    await d.store.batch(
      Array.from({ length: TIMING.maxOpenRequests }, (_, i) =>
        put(keys.contact(`silent_${i}`), { ...newContact(`silent_${i}`), state: 'request', requestCount: 0, updatedAt: 100 + i }),
      ),
    );
    const s = await signedUp('st6z');
    const peer = await asStranger(s);
    expect(await receive(d, peer.first(await peer.bundleOf(d.store), 'room for me').envelope)).toBe('stored');
    expect(await contactOf(d, s.username)).toMatchObject({ state: 'request', requestCount: 1 });
    expect((await d.client.requests.list()).map((r) => r.username)).toEqual([s.username]);
    // The oldest invisible request went, the others stayed.
    expect(await contactOf(d, 'silent_0')).toBeUndefined();
    expect(await contactOf(d, 'silent_1')).toBeDefined();
    const total = (await listJson<ContactRecord>(d.store, keys.contactPrefix)).filter((e) => e.value.state === 'request').length;
    expect(total).toBe(TIMING.maxOpenRequests);
  });

  it('a contact record with no pin goes through the request check, so a forged name is never pinned', async () => {
    const d = await signedUp('nopin');
    const alice = await signedUp('npa');
    await d.store.batch([put(keys.contact(alice.username), newContact(alice.username))]);
    const mallory = new RawPeer(alice.username);
    expect(await receive(d, mallory.first(await mallory.bundleOf(d.store), 'I am alice').envelope)).toBe('dropped');
    expect(await contactOf(d, alice.username)).toMatchObject({ identityKey: null, state: 'trusted' });
    expect(await d.client.messages(alice.username)).toEqual([]);
    expect(await loadSessions(d.store, alice.username, 1)).toBeUndefined();
    // The real alice is pinned as before, with the server's list recorded and the state kept.
    const peer = await asStranger(alice);
    expect(await receive(d, peer.first(await peer.bundleOf(d.store), 'hi, really me').envelope)).toBe('stored');
    expect(await contactOf(d, alice.username)).toMatchObject({
      state: 'trusted',
      identityKey: toBase64Url(peer.identity.signing.publicKey),
      deviceIds: [1],
    });
    expect((await d.client.messages(alice.username)).map((m) => m.body)).toEqual(['hi, really me']);
    expect((await d.client.conversations()).map((x) => x.username)).toContain(alice.username);
  });

  it('a blocked name is dropped before decryption and no session is touched', async () => {
    const s = await signedUp('st7');
    const peer = await asStranger(s);
    await c.store.batch([put(keys.contact(s.username), { ...newContact(s.username), state: 'blocked', identityKey: toBase64Url(peer.identity.signing.publicKey) })]);
    const msgs = ev.messages.length;
    const undec = ev.undecryptable.length;
    expect(await receive(c, peer.first(await peer.bundleOf(c.store), 'let me in').envelope)).toBe('dropped');
    expect(await loadSessions(c.store, s.username, 1)).toBeUndefined();
    expect(await c.client.messages(s.username)).toEqual([]);
    expect(ev.messages).toHaveLength(msgs);
    expect(ev.undecryptable).toHaveLength(undec);
    expect((await contactOf(c, s.username))?.state).toBe('blocked');
    expect((await c.client.conversations()).map((x) => x.username)).not.toContain(s.username);
  });
});

describe('request check on the connection', () => {
  async function pair(name: string): Promise<{ r: TestClient; s: TestClient }> {
    const r = await signedUp(`${name}r`);
    const s = await signedUp(`${name}s`, true);
    return { r, s };
  }

  it('lookup failure leaves the envelope unacknowledged; it arrives after reconnecting', async () => {
    const { r, s } = await pair('lf');
    const ev = listen(r);
    await s.client.start();
    started.push(s);
    // The recipient is offline: the stranger's profile_key and text queue up on the server.
    await s.client.send(r.username, 'queued hello');
    await expect.poll(() => world.queued(r).then((q) => q.length), WAIT).toBe(2);
    r.transport.onRequest(isIdentityOf(s.username), 'fail-before', 1);
    await start(r);
    await expect.poll(() => r.transport.log.filter((l) => isIdentityOf(s.username)(l)).length, WAIT).toBe(1);
    await new Promise((res) => setTimeout(res, 150));
    // Nothing stored, nothing acknowledged, and the second envelope of the same name was not looked up at all.
    expect((await world.queued(r)).length).toBe(2);
    expect(await contactOf(r, s.username)).toBeUndefined();
    expect(r.transport.log.filter((l) => isIdentityOf(s.username)(l))).toHaveLength(1);
    expect(ev.received).toEqual([]);
    // The client reconnects (backoff on the fake clock); both are redelivered, checked and stored.
    await r.clock.advance(1_300);
    await expect.poll(() => r.client.messages(s.username).then((m) => m.map((x) => x.body)), WAIT).toEqual(['queued hello']);
    expect(ev.received).toEqual([{ username: s.username }]);
    await expect.poll(() => world.queued(r), WAIT).toEqual([]);
    expect((await contactOf(r, s.username))?.state).toBe('request');
  });

  it('an unchecked name does not hold up another sender', async () => {
    const r = await signedUp('hur');
    const s1 = await signedUp('hu1', true);
    const s2 = await signedUp('hu2', true);
    const ev = listen(r);
    for (const s of [s1, s2]) {
      await s.client.start();
      started.push(s);
    }
    await s1.client.send(r.username, 'from one');
    await s2.client.send(r.username, 'from two');
    await expect.poll(() => world.queued(r).then((q) => q.length), WAIT).toBe(4);
    r.transport.onRequest(isIdentityOf(s1.username), 'fail-before', 1000);
    await start(r);
    await expect.poll(() => r.client.messages(s2.username).then((m) => m.map((x) => x.body)), WAIT).toEqual(['from two']);
    expect(ev.received).toEqual([{ username: s2.username }]);
    expect(await contactOf(r, s1.username)).toBeUndefined();
    expect((await world.queued(r)).length).toBe(2);
  });
});
