import { toBase64Url } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
import { RawPeer } from './helpers/raw-peer';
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
      deliveryTokenPerAccountPerHour: unlimited,
      sealedSendsPerIpPerHour: unlimited,
      sealedBundlesPerIpPerHour: unlimited,
      sealedSendsPerRecipientPerHour: unlimited,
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

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
}

const bodies = async (c: TestClient, conversation: string): Promise<string[]> => (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
const contactOf = (c: TestClient, u: string): Promise<ContactRecord | undefined> => readJson<ContactRecord>(c.store, keys.contact(u));
const keyOf = async (c: TestClient): Promise<string> => toBase64Url(storedIdentity((await loadAccount(c.store))!.identityPrivateKey).signing.publicKey);

/** Both started and trusted each other through a first accepted message. */
async function contacts(name: string): Promise<{ a: TestClient; b: TestClient }> {
  const a = world.newClient(`${name}a`, { shareProfileKey: true });
  const b = world.newClient(`${name}b`, { shareProfileKey: true });
  await world.signUp(a);
  await world.signUp(b);
  await start(a);
  await start(b);
  await a.client.send(b.username, 'hi');
  await expect.poll(() => bodies(b, a.username), WAIT).toEqual(['hi']);
  await b.client.requests.accept(a.username);
  await expect.poll(async () => (await contactOf(a, b.username))?.identityKey, WAIT).toBe(await keyOf(b));
  return { a, b };
}

describe('safety codes', () => {
  it('both sides compute the same digits, in 12 groups of 5, with a QR payload', async () => {
    const { a, b } = await contacts('sc');
    const ca = await a.client.contacts.safetyCode(b.username);
    const cb = await b.client.contacts.safetyCode(a.username);
    expect(ca.digits).toMatch(/^\d{60}$/);
    expect(cb.digits).toBe(ca.digits);
    expect(ca.formatted.split(' ')).toHaveLength(12);
    for (const g of ca.formatted.split(' ')) expect(g).toMatch(/^\d{5}$/);
    expect(ca.formatted.replace(/ /g, '')).toBe(ca.digits);
    expect(ca.qr).toBeInstanceOf(Uint8Array);
    expect(ca.qr.length).toBe(65);
    // Each side's payload is its own perspective: they differ.
    expect(Array.from(ca.qr)).not.toEqual(Array.from(cb.qr));
  });

  it('is invalid_state without a pin and invalid_request for a bad name', async () => {
    const a = world.newClient('scn');
    await world.signUp(a);
    await rejectsWith(a.client.contacts.safetyCode('nobody_here'), 'invalid_state');
    await rejectsWith(a.client.contacts.safetyCode('Bad Name!'), 'invalid_request');
  });
});

describe('verification', () => {
  it('verify marks the contact, unverify clears it, only trusted contacts can be verified', async () => {
    const { a, b } = await contacts('vf');
    expect(await a.client.identity.status(b.username)).toMatchObject({ state: 'trusted', verified: false, wasVerified: false });
    await a.client.contacts.verify(b.username);
    expect(await a.client.identity.status(b.username)).toMatchObject({ state: 'trusted', verified: true, wasVerified: false });
    expect(await contactOf(a, b.username)).toMatchObject({ verified: true, verifiedKey: await keyOf(b) });
    await a.client.contacts.unverify(b.username);
    expect(await a.client.identity.status(b.username)).toMatchObject({ verified: false, wasVerified: false });
    expect((await contactOf(a, b.username))!.verifiedKey).toBeUndefined();

    await rejectsWith(a.client.contacts.verify('nobody_here'), 'invalid_state');
    await rejectsWith(a.client.contacts.unverify('nobody_here'), 'invalid_state');
    await rejectsWith(a.client.contacts.verify('Bad Name!'), 'invalid_request');
    expect(await a.client.identity.status('nobody_here')).toEqual({ state: 'unpinned', held: 0, verified: false, wasVerified: false });
  });

  it('safetyCode returns the pinned key it was computed for, and verify takes that key', async () => {
    const { a, b } = await contacts('vk');
    const code = await a.client.contacts.safetyCode(b.username);
    expect(code.identityKey).toBe(await keyOf(b));
    // A key other than the one shown (a re-pin in between) is refused and changes nothing.
    await rejectsWith(a.client.contacts.verify(b.username, { expectedKey: toBase64Url(new RawPeer(b.username).identity.signing.publicKey) }), 'invalid_state');
    expect((await contactOf(a, b.username))!.verified).toBeFalsy();
    await rejectsWith(a.client.contacts.verify(b.username, { expectedKey: 5 as unknown as string }), 'invalid_request');
    await a.client.contacts.verify(b.username, { expectedKey: code.identityKey });
    expect(await contactOf(a, b.username)).toMatchObject({ verified: true, verifiedKey: code.identityKey });
  });

  it('a request cannot be verified', async () => {
    const a = world.newClient('vrq', { shareProfileKey: true });
    const b = world.newClient('vrb', { shareProfileKey: true });
    await world.signUp(a);
    await world.signUp(b);
    await start(a);
    await start(b);
    await b.client.send(a.username, 'hello');
    await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
    await rejectsWith(a.client.contacts.verify(b.username), 'invalid_state');
  });

  it('a key change on a verified contact is changed with wasVerified; accepting clears the verification', async () => {
    const { a, b } = await contacts('kc');
    await a.client.contacts.verify(b.username);
    const impostor = new RawPeer(b.username);
    await world.rawSend(b, impostor, a, 'not really b');
    await expect.poll(async () => (await a.client.identity.status(b.username)).state, WAIT).toBe('changed');
    const status = await a.client.identity.status(b.username);
    expect(status).toMatchObject({ state: 'changed', verified: false, wasVerified: true });
    await a.client.identity.accept(b.username, { expectedKey: status.newIdentityKey as string });
    expect(await a.client.identity.status(b.username)).toMatchObject({ state: 'trusted', verified: false, wasVerified: false });
    const record = (await contactOf(a, b.username))!;
    expect(record.verified).toBeFalsy();
    expect(record.verifiedKey).toBeUndefined();
  });

  it('verify and unverify queue nothing when there is no other device', async () => {
    const { a, b } = await contacts('vq');
    await a.client.contacts.verify(b.username);
    await expect.poll(async () => (await listJson<OutboxRecord>(a.store, keys.outboxPrefix)).length, WAIT).toBe(0);
  });
});
