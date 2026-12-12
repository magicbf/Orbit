import { fromBase64Url, generateIdentityKeyPair, MessageType, openSealedSender, signDeviceList, toBase64Url } from '@orbit/crypto';
import { testConfig } from '@orbit/server/testing/config';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrbitError } from '../src/errors';
import { storedIdentity } from '../src/prekeys';
import { keys, listJson, loadAccount, put, readJson, type ContactRecord, type OutboxRecord } from '../src/state';
import type { ClientEvents, TransportRequest, TransportResponse } from '../src/types';
import type { LogEntry } from './helpers/controlled-transport';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
/** Clients started by a test; stopped after it. */
const started: TestClient[] = [];
/** Every recorder of the current test: none may have seen `undecryptable`. */
const recorders: Recorded[] = [];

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
  for (const r of recorders.splice(0)) expect(r.undecryptable).toEqual([]);
});

afterAll(async () => {
  await world.close();
});

interface Recorded {
  states: ClientEvents['connection']['state'][];
  message: ClientEvents['message'][];
  undecryptable: ClientEvents['undecryptable'][];
  signedOut: number;
}

function listen(c: TestClient): Recorded {
  const r: Recorded = { states: [], message: [], undecryptable: [], signedOut: 0 };
  c.client.on('connection', (e) => r.states.push(e.state));
  c.client.on('message', (e) => r.message.push(e));
  c.client.on('undecryptable', (e) => r.undecryptable.push(e));
  c.client.on('signedOut', () => (r.signedOut += 1));
  recorders.push(r);
  return r;
}

async function start(c: TestClient, r: Recorded): Promise<void> {
  started.push(c);
  await c.client.start();
  await expect.poll(() => r.states.at(-1), WAIT).toBe('online');
}

async function signedUp(name: string): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  return c;
}

/** Lets real I/O run for `ms` of wall time (for negative assertions only). */
function settle(ms = 200): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OrbitError);
  expect((err as OrbitError).code).toBe(code);
  expect((err as OrbitError).message).toBe(code);
}

interface SendBody {
  deviceListVersion: number;
  messages: { deviceId: number; envelope: string }[];
}

const isPost = (to: string) => (r: { method: string; path: string }) => r.method === 'POST' && r.path === `/v1/messages/${to}`;
const isBundle = (of: string) => (r: { method: string; path: string }) => r.method === 'GET' && r.path === `/v1/bundles/${of}`;
const isPutList = (r: { method: string; path: string }) => r.method === 'PUT' && r.path === '/v1/device-list';
const isGetDevices = (r: TransportRequest | LogEntry) => r.method === 'GET' && r.path === '/v1/devices';

async function bodies(c: TestClient, conversation: string): Promise<string[]> {
  return (await c.client.messages(conversation, { limit: 500 })).map((m) => m.body);
}

async function outbox(c: TestClient): Promise<OutboxRecord[]> {
  return (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);
}

async function deviceId(c: TestClient): Promise<number> {
  const id = (await loadAccount(c.store))?.deviceId;
  if (typeof id !== 'number') throw new Error('not signed in');
  return id;
}

/** The device rows the server holds for `c`'s account. */
async function serverDevices(c: TestClient): Promise<number[]> {
  const r = await world.db.pool.query<{ id: number }>(
    'SELECT d.id FROM devices d JOIN accounts a ON a.id = d.account_id WHERE a.username = $1 ORDER BY d.id',
    [c.username],
  );
  return r.rows.map((row) => Number(row.id));
}

/** The list the server stores for `c`'s account. */
async function serverList(c: TestClient): Promise<{ version: number; deviceIds: number[] }> {
  const r = await world.db.pool.query<{ device_list_version: number; device_list_ids: number[] }>(
    'SELECT device_list_version, device_list_ids FROM accounts WHERE username = $1',
    [c.username],
  );
  const row = r.rows[0]!;
  return { version: row.device_list_version, deviceIds: [...row.device_list_ids].sort((x, y) => x - y) };
}

async function open(c: TestClient, envelope: string): Promise<ReturnType<typeof openSealedSender>> {
  const a = await loadAccount(c.store);
  if (a === undefined) throw new Error('no account');
  return openSealedSender(storedIdentity(a.identityPrivateKey), fromBase64Url(envelope));
}

/** B with devices B1 (1) and B2 (2). */
async function twoDevices(): Promise<{ b1: TestClient; b2: TestClient }> {
  const b1 = await signedUp('b');
  const b2 = await world.addDevice(b1);
  return { b1, b2 };
}

describe('devices', () => {
  it('list shows both devices, self for the caller', async () => {
    const { b1, b2 } = await twoDevices();
    const l1 = await b1.client.devices.list();
    expect(l1.devices.map((d) => ({ id: d.id, self: d.self }))).toEqual([
      { id: 1, self: true },
      { id: 2, self: false },
    ]);
    for (const d of l1.devices) expect(Number.isSafeInteger(d.createdAt)).toBe(true);
    expect(l1.list).toEqual({ version: 2, deviceIds: [1, 2] });
    const l2 = await b2.client.devices.list();
    expect(l2.devices.map((d) => d.self)).toEqual([false, true]);
    expect(l2.list).toEqual(l1.list);

    const nobody = world.newClient('nobody');
    await rejectsWith(nobody.client.devices.list(), 'not_signed_in');
    expect(nobody.transport.log).toEqual([]);
  });

  it('publishList signs the next version; unknown ids and bad input are refused', async () => {
    const { b1 } = await twoDevices();
    await b1.client.devices.publishList([1]);
    expect((await b1.client.devices.list()).list).toEqual({ version: 3, deviceIds: [1] });
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    await b1.client.devices.publishList([2, 1]);
    expect((await b1.client.devices.list()).list).toEqual({ version: 4, deviceIds: [1, 2] });

    // An id that is no device of this account: refused before any PUT, nothing published.
    const puts = b1.transport.log.filter(isPutList).length;
    await rejectsWith(b1.client.devices.publishList([1, 99]), 'unknown_device');
    expect(b1.transport.log.filter(isPutList).length).toBe(puts);
    expect(await serverList(b1)).toEqual({ version: 4, deviceIds: [1, 2] });

    // The server's own check, should the device vanish between the read and the PUT.
    b1.transport.onRequest(isGetDevices, (res) => {
      const body = res.body as { devices: { id: number; createdAt: number }[] };
      return { ...res, body: { ...body, devices: [...body.devices, { id: 99, createdAt: 0 }] } };
    });
    await rejectsWith(b1.client.devices.publishList([1, 99]), 'unknown_device');
    expect(b1.transport.log.filter(isPutList).at(-1)?.status).toBe(422);
    expect(await serverList(b1)).toEqual({ version: 4, deviceIds: [1, 2] });

    const log = b1.transport.log.length;
    const bad: unknown[] = [[], [0], [-1], [1.5], ['1'], [1, 1], [2 ** 32], 'x', null, undefined, Array.from({ length: 65 }, (_, i) => i + 1)];
    for (const ids of bad) await rejectsWith(b1.client.devices.publishList(ids as number[]), 'invalid_request');
    expect(b1.transport.log.length).toBe(log);

    const nobody = world.newClient('nobody');
    await rejectsWith(nobody.client.devices.publishList([1]), 'not_signed_in');
    expect(nobody.transport.log).toEqual([]);
  });

  it('two concurrent publishList calls end with a consistent version', async () => {
    const { b1, b2 } = await twoDevices();
    // On one client the calls are serialised: two versions, no stale retry.
    await Promise.all([b1.client.devices.publishList([1]), b1.client.devices.publishList([1, 2])]);
    expect(b1.transport.log.filter(isPutList).map((e) => [e.status, (e.body as { version: number }).version])).toEqual([
      [200, 3],
      [200, 4],
    ]);
    expect(await serverList(b1)).toEqual({ version: 4, deviceIds: [1, 2] });

    // Across two devices: B1 read version 4 before B2 published version 5, so B1's first PUT is stale and it retries.
    const staleRead = await b1.transport.request({ method: 'GET', path: '/v1/devices', token: (await loadAccount(b1.store))!.token! });
    b1.transport.onRequest(isGetDevices, { respond: staleRead });
    await b2.client.devices.publishList([2]);
    await b1.client.devices.publishList([1, 2]);
    const puts = b1.transport.log.filter(isPutList).slice(2);
    expect(puts.map((e) => [e.status, (e.body as { version: number }).version])).toEqual([
      [409, 5],
      [200, 6],
    ]);
    expect(await serverList(b1)).toEqual({ version: 6, deviceIds: [1, 2] });
    expect((await b2.client.devices.list()).list).toEqual({ version: 6, deviceIds: [1, 2] });
  });

  it('publishList gives up after three stale attempts', async () => {
    const { b1 } = await twoDevices();
    const staleRead = await b1.transport.request({ method: 'GET', path: '/v1/devices', token: (await loadAccount(b1.store))!.token! });
    await b1.client.devices.publishList([1, 2]);
    // The replayed read is older than the own-list mark now stored (a rollback the client rejects as bad_response);
    // lowering the mark leaves the stale-PUT path under test.
    await b1.store.batch([put(keys.account, { ...(await loadAccount(b1.store))!, ownListVersion: 0 })]);
    b1.transport.onRequest(isGetDevices, { respond: staleRead }, 3);
    await rejectsWith(b1.client.devices.publishList([1]), 'stale_device_list');
    expect(b1.transport.log.filter(isPutList).slice(1).map((e) => e.status)).toEqual([409, 409, 409]);
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1, 2] });
  });

  it('remove: list first, then the device; its socket closes and it signs out', async () => {
    const { b1, b2 } = await twoDevices();
    const a = await signedUp('a');
    const ra = listen(a);
    const rb1 = listen(b1);
    const rb2 = listen(b2);
    await start(a, ra);
    await start(b1, rb1);
    await start(b2, rb2);

    // B1 holds a session with B2 and caches it as its other device (a sync copy went there).
    await b1.client.send(a.username, 'before');
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['before']);
    await expect.poll(() => outbox(b1), WAIT).toEqual([]);
    expect(await b1.store.get(keys.session(b1.username, 2))).toBeDefined();
    expect((await readJson<ContactRecord>(b1.store, keys.contact(b1.username)))).toMatchObject({ deviceIds: [2], listVersion: 2 });

    await rejectsWith(b1.client.devices.remove(1), 'invalid_request');
    for (const id of [0, -1, 1.5, 2 ** 32, '2', null]) await rejectsWith(b1.client.devices.remove(id as number), 'invalid_request');
    // No such device: already removed, as far as anyone can tell; nothing listed changes.
    await b1.client.devices.remove(99);
    expect(await serverDevices(b1)).toEqual([1, 2]);
    expect(await serverList(b1)).toEqual({ version: 2, deviceIds: [1, 2] });

    const log = b1.transport.log.length;
    await b1.client.devices.remove(2);
    const window = b1.transport.log.slice(log).filter((e) => e.method !== 'GET');
    expect(window.map((e) => `${e.method} ${e.path} ${e.status}`)).toEqual(['PUT /v1/device-list 200', 'DELETE /v1/devices/2 204']);
    expect(await serverDevices(b1)).toEqual([1]);
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    expect((await b1.client.devices.list()).list).toEqual({ version: 3, deviceIds: [1] });

    await expect.poll(() => rb2.signedOut, WAIT).toBe(1);
    expect(await b2.client.account.status()).toEqual({ state: 'signed_out', username: b2.username });
    await expect.poll(() => b2.transport.openSockets(), WAIT).toBe(0);
    expect(rb1.signedOut).toBe(0);

    // Local state forgets device 2: no session, no cached own device.
    expect(await b1.store.get(keys.session(b1.username, 2))).toBeUndefined();
    expect(await readJson<ContactRecord>(b1.store, keys.contact(b1.username))).toMatchObject({ deviceIds: [], listVersion: 3 });

    // The next send makes no sync copy and meets no 409.
    const sends = b1.transport.log.length;
    await b1.client.send(a.username, 'after');
    await expect.poll(() => bodies(a, b1.username), WAIT).toEqual(['before', 'after']);
    await expect.poll(() => outbox(b1), WAIT).toEqual([]);
    const after = b1.transport.log.slice(sends);
    expect(after.filter(isPost(b1.username))).toEqual([]);
    expect(after.filter((e) => e.status === 409)).toEqual([]);
    expect(rb1.signedOut).toBe(0);
  });

  it('remove: a failed DELETE leaves the local state for a retry; a repeat resolves', async () => {
    const { b1, b2 } = await twoDevices();
    const a = await signedUp('a');
    const ra = listen(a);
    const rb1 = listen(b1);
    const rb2 = listen(b2);
    await start(a, ra);
    await start(b1, rb1);
    await start(b2, rb2);
    await b1.client.send(a.username, 'before');
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['before']);
    await expect.poll(() => outbox(b1), WAIT).toEqual([]);
    const ownContact = () => readJson<ContactRecord>(b1.store, keys.contact(b1.username));
    const session = await b1.store.get(keys.session(b1.username, 2));
    expect(session).toBeDefined();
    expect(await ownContact()).toMatchObject({ deviceIds: [2], listVersion: 2 });

    // The list goes out, the DELETE never reaches the server.
    const isDelete = (r: { method: string; path: string }) => r.method === 'DELETE' && r.path === '/v1/devices/2';
    b1.transport.onRequest(isDelete, 'fail-before');
    await rejectsWith(b1.client.devices.remove(2), 'network');
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    expect(await serverDevices(b1)).toEqual([1, 2]);
    expect(await b1.store.get(keys.session(b1.username, 2))).toBe(session);
    expect(await ownContact()).toMatchObject({ deviceIds: [2], listVersion: 2 });

    // B2 is still signed in: its sync copy to B1 still decrypts on the kept session (afterEach: no undecryptable).
    await b2.client.send(a.username, 'from b2');
    await expect.poll(() => bodies(b1, a.username), WAIT).toEqual(['before', 'from b2']);
    await expect.poll(() => outbox(b2), WAIT).toEqual([]);
    expect(rb2.signedOut).toBe(0);

    // The retry: the list is already without it, so only the DELETE and the cleanup remain.
    let log = b1.transport.log.length;
    await b1.client.devices.remove(2);
    const nonGet = () => b1.transport.log.slice(log).filter((e) => e.method !== 'GET').map((e) => `${e.method} ${e.path} ${e.status}`);
    expect(nonGet()).toEqual(['DELETE /v1/devices/2 204']);
    expect(await serverDevices(b1)).toEqual([1]);
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    await expect.poll(() => rb2.signedOut, WAIT).toBe(1);
    expect(await b1.store.get(keys.session(b1.username, 2))).toBeUndefined();
    expect(await ownContact()).toMatchObject({ deviceIds: [] });

    // Again: the device is gone on the server and locally; it resolves and changes nothing.
    const snapshot = await b1.store.snapshot();
    log = b1.transport.log.length;
    await b1.client.devices.remove(2);
    expect(nonGet()).toEqual(['DELETE /v1/devices/2 204']);
    expect(await b1.store.snapshot()).toEqual(snapshot);
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    expect(rb1.signedOut).toBe(0);
  });

  it('multi-device end to end', async () => {
    const { b1, b2 } = await twoDevices();
    const a = await signedUp('a');
    const ra = listen(a);
    const rb1 = listen(b1);
    const rb2 = listen(b2);
    await start(a, ra);
    await start(b1, rb1);
    await start(b2, rb2);

    // A → B reaches both of B's devices.
    await a.client.send(b1.username, 'to both');
    await expect.poll(() => bodies(b1, a.username), WAIT).toEqual(['to both']);
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['to both']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);

    // B1 → A reaches A, and B2 gets the sync copy as an outgoing, sent message in conversation `a`.
    const { id } = await b1.client.send(a.username, 'from b1');
    await expect.poll(() => bodies(a, b1.username), WAIT).toEqual(['to both', 'from b1']);
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['to both', 'from b1']);
    expect((await b2.client.messages(a.username))[1]).toMatchObject({ id, direction: 'out', status: 'sent', conversation: a.username });
    await expect.poll(() => outbox(b1), WAIT).toEqual([]);

    // B2 logs out: the list shrinks; A recovers through exactly one 409 and one bundle fetch.
    started.splice(started.indexOf(b2), 1);
    await b2.client.account.logout();
    expect(await serverList(b1)).toEqual({ version: 3, deviceIds: [1] });
    const log = a.transport.log.length;
    await a.client.send(b1.username, 'only b1');
    await expect.poll(() => bodies(b1, a.username), WAIT).toEqual(['to both', 'from b1', 'only b1']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);
    const window = a.transport.log.slice(log);
    const toB = window.filter(isPost(b1.username)) as (LogEntry & { body: SendBody })[];
    expect(toB.map((p) => p.status)).toEqual([409, 204]);
    expect(toB[1]!.body.messages.map((m) => m.deviceId)).toEqual([1]);
    expect(window.filter(isBundle(b1.username))).toHaveLength(1);
    expect(rb1.message.map((e) => e.message.body)).toEqual(['to both', 'only b1']);
    expect(rb2.signedOut).toBe(0);
  });

  it('device added after A cached', async () => {
    const { b1, b2 } = await twoDevices();
    const a = await signedUp('a');
    const ra = listen(a);
    const rb1 = listen(b1);
    const rb2 = listen(b2);
    await start(a, ra);
    await start(b1, rb1);
    await start(b2, rb2);
    await a.client.send(b1.username, 'cached');
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['cached']);
    await expect.poll(() => outbox(a), WAIT).toEqual([]);

    const b3 = await world.addDevice(b1);
    const rb3 = listen(b3);
    await start(b3, rb3);
    const b3Id = await deviceId(b3);
    expect((await b1.client.devices.list()).list).toEqual({ version: 3, deviceIds: [1, 2, b3Id] });

    const log = a.transport.log.length;
    await a.client.send(b1.username, 'three');
    await expect.poll(() => bodies(b3, a.username), WAIT).toEqual(['three']);
    await expect.poll(() => bodies(b1, a.username), WAIT).toEqual(['cached', 'three']);
    await expect.poll(() => bodies(b2, a.username), WAIT).toEqual(['cached', 'three']);
    const window = a.transport.log.slice(log);
    const toB = window.filter(isPost(b1.username)) as (LogEntry & { body: SendBody })[];
    expect(toB.map((p) => p.status)).toEqual([409, 204]);
    expect(window.filter(isBundle(b1.username))).toHaveLength(1);
    const ok = toB[1]!.body.messages;
    expect(ok.map((m) => m.deviceId)).toEqual([1, 2, b3Id]);
    const forB3 = ok.find((m) => m.deviceId === b3Id)!;
    expect((await open(b3, forB3.envelope)).type).toBe(MessageType.PreKey);
    expect(rb3.message.map((e) => e.message.body)).toEqual(['three']);
  });

  it('unverifiable list', async () => {
    const { b1 } = await twoDevices();
    const other = generateIdentityKeyPair();
    const forge = (res: TransportResponse): TransportResponse => {
      const body = res.body as { deviceList: { username: string; version: number; deviceIds: number[]; signature: string } };
      const l = body.deviceList;
      const signed = signDeviceList(other, { username: l.username, version: l.version, deviceIds: l.deviceIds });
      return { ...res, body: { ...body, deviceList: { ...l, signature: toBase64Url(signed.signature) } } };
    };
    b1.transport.onRequest(isGetDevices, forge);
    await rejectsWith(b1.client.devices.list(), 'bad_response');
    // Publishing reads the same list: nothing is signed over a list that does not verify.
    b1.transport.onRequest(isGetDevices, forge);
    const puts = b1.transport.log.filter(isPutList).length;
    await rejectsWith(b1.client.devices.publishList([1]), 'bad_response');
    expect(b1.transport.log.filter(isPutList).length).toBe(puts);
    await settle(50);
    expect((await b1.client.devices.list()).list).toEqual({ version: 2, deviceIds: [1, 2] });
  });
});
