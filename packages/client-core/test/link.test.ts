import {
  fromBase64Url,
  generateIdentityKeyPair,
  normalizeLinkCode,
  sealLinkBundle,
  toBase64Url,
  utf8,
} from '@orbit/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { keys, loadAccount, readJson, type ContactRecord } from '../src/state';
import { createWorld, type TestClient, type World } from './helpers/world';

let world: World;
let base: TestClient;

beforeAll(async () => {
  world = await createWorld();
  base = world.newClient('lnk');
  await world.signUp(base);
});

afterAll(async () => {
  await world.close();
});

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
  expect((err as OrbitError).message).toBe(code);
}

async function awaitingDevice(): Promise<TestClient> {
  const c = world.newClient();
  c.username = base.username;
  c.password = base.password;
  await c.client.account.login({ username: c.username, password: c.password, code: world.nextTotp(base.totpSecret!) });
  return c;
}

interface Payload {
  v: 1;
  username: string;
  identityPrivateKey: string;
  backupKey: string | null;
  ownListVersion: number;
  contacts: { username: string; identityKey: string; updatedAt: number }[];
}

const peerKey = toBase64Url(generateIdentityKeyPair().signing.publicKey);

async function goodPayload(): Promise<Payload> {
  const a = (await loadAccount(base.store))!;
  return {
    v: 1,
    username: base.username,
    identityPrivateKey: a.identityPrivateKey,
    backupKey: a.backupKey ?? null,
    ownListVersion: a.ownListVersion ?? 1,
    contacts: [{ username: 'carol_peer', identityKey: peerKey, updatedAt: 5 }],
  };
}

/** The approver, stubbed: finds the new device's request and posts a bundle sealed for it. */
async function postBundle(c: TestClient, publicKey: string | null, code: string, payload: unknown): Promise<void> {
  const deviceId = (await c.client.account.status()).deviceId!;
  const req = (await base.core.api.linkRequests()).requests.find((r) => r.deviceId === deviceId)!;
  const bundle = sealLinkBundle(fromBase64Url(publicKey ?? req.publicKey), normalizeLinkCode(code), utf8(JSON.stringify(payload)));
  await base.core.api.putLinkBundle(deviceId, bundle);
}

describe('link, new-device side', () => {
  it('request is for the awaiting state only', async () => {
    await rejectsWith(base.client.link.request(), 'invalid_state');
    const empty = world.newClient();
    await rejectsWith(empty.client.link.request(), 'invalid_state');
  });

  it('poll is waiting before a bundle exists', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(await c.client.link.poll()).toBe('waiting');
    await c.client.account.logout({ wipe: true });
  });

  it('happy path: the identity, backup key and contacts arrive, nothing of the link is stored', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    const payload = await goodPayload();
    await postBundle(c, null, code, payload);
    const id = (await c.client.account.status()).deviceId!;

    expect(await c.client.link.poll()).toBe('linked');
    expect(await c.client.account.status()).toEqual({ state: 'signed_in', username: base.username, deviceId: id });
    const acct = (await loadAccount(c.store))!;
    expect(acct.setup).toBe('complete');
    expect(acct.identityPrivateKey).toBe(payload.identityPrivateKey);
    expect(acct.backupKey).toBe(payload.backupKey);
    expect((await c.client.devices.list()).list?.deviceIds).toContain(id);
    const carol = (await readJson<ContactRecord>(c.store, keys.contact('carol_peer')))!;
    expect(carol.state).toBe('trusted');
    expect(carol.identityKey).toBe(peerKey);
    expect(await c.store.get(keys.awaitingIdentity)).toBeUndefined();

    // Neither the code nor the link private key is anywhere in the store.
    const dump = JSON.stringify(await c.store.snapshot());
    expect(dump).not.toContain(normalizeLinkCode(code));
    expect(dump).not.toContain(code);
    // A second poll has nothing left to do.
    await rejectsWith(c.client.link.poll(), 'invalid_state');
    await c.client.account.logout();
  });

  it('a bundle sealed under another code is bad_response and the device keeps waiting', async () => {
    const c = await awaitingDevice();
    await c.client.link.request();
    await postBundle(c, null, 'ABCD-EFGH-JKMN', await goodPayload());
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect((await c.client.account.status()).state).toBe('awaiting_identity');
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    await c.client.account.logout({ wipe: true });
  });

  it('a payload whose identity does not sign the account list is bad_response, nothing stored', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    const other = generateIdentityKeyPair();
    await postBundle(c, null, code, { ...(await goodPayload()), identityPrivateKey: toBase64Url(other.signing.privateKey) });
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    await c.client.account.logout({ wipe: true });
  });

  it('a payload naming a list version above the server list is bad_response', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    await postBundle(c, null, code, { ...(await goodPayload()), ownListVersion: 999 });
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    await c.client.account.logout({ wipe: true });
  });

  it('a payload for another username is bad_response', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    await postBundle(c, null, code, { ...(await goodPayload()), username: 'someone_else' });
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    await c.client.account.logout({ wipe: true });
  });

  it('a malformed payload is bad_response', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    await postBundle(c, null, code, { ...(await goodPayload()), contacts: 'nope' });
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect(Object.keys(await c.store.snapshot())).toEqual([keys.awaitingIdentity]);
    await c.client.account.logout({ wipe: true });
  });

  it('a second request replaces the first: the first key can no longer open a bundle', async () => {
    const c = await awaitingDevice();
    const first = await c.client.link.request();
    const deviceId = (await c.client.account.status()).deviceId!;
    const firstPub = (await base.core.api.linkRequests()).requests.find((r) => r.deviceId === deviceId)!.publicKey;
    const second = await c.client.link.request();
    expect(normalizeLinkCode(second.code)).not.toBe(normalizeLinkCode(first.code));

    await postBundle(c, firstPub, first.code, await goodPayload());
    await rejectsWith(c.client.link.poll(), 'bad_response');
    expect((await c.client.account.status()).state).toBe('awaiting_identity');

    await postBundle(c, null, second.code, await goodPayload());
    expect(await c.client.link.poll()).toBe('linked');
    await c.client.account.logout();
  });

  it('cancel forgets the key: a posted bundle can no longer be opened', async () => {
    const c = await awaitingDevice();
    const { code } = await c.client.link.request();
    await postBundle(c, null, code, await goodPayload());
    c.client.link.cancel();
    await rejectsWith(c.client.link.poll(), 'invalid_state');
    await c.client.account.logout({ wipe: true });
  });
});
