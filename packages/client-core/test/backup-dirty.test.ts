import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { markOwnList } from '../src/account';
import { keys, loadAccount, newContact, put, readJson, type ContactRecord } from '../src/state';
import type { ClientEvents } from '../src/types';
import { RawPeer } from './helpers/raw-peer';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
const started: TestClient[] = [];

beforeAll(async () => {
  world = await createWorld();
});

afterEach(async () => {
  for (const c of started.splice(0)) await c.client.stop();
});

afterAll(async () => {
  await world.close();
});

async function running(name: string): Promise<TestClient> {
  const c = world.newClient(name);
  await world.signUp(c);
  const states: ClientEvents['connection']['state'][] = [];
  c.client.on('connection', (e) => states.push(e.state));
  started.push(c);
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
  return c;
}

const dirty = async (c: TestClient): Promise<boolean | undefined> => (await loadAccount(c.store))?.backupDirty;
const bodies = async (c: TestClient, conv: string): Promise<string[]> => (await c.client.messages(conv, { limit: 50 })).map((m) => m.body);

/** The debounce fires and the pending backup goes out: the account is clean and no backup timer is left. */
async function flush(c: TestClient): Promise<void> {
  await c.clock.advance(2000);
  await expect.poll(() => dirty(c), WAIT).toBe(false);
  expect(c.core.backupTimerArmed?.()).toBe(false);
}

function settle(ms = 200): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('backup dirty marking', () => {
  it('a first message from a new contact marks the backup and arms the upload timer', async () => {
    const a = await running('rcv');
    const b = await signedUpPeer(world.newClient('peer'));
    // A chat begun on another own device left a record with no pin; the server's own record of the name vouches for b.
    await a.store.batch([put(keys.contact(b.username), newContact(b.username))]);
    // start() generated the profile key, which the backup carries, and uploaded it.
    expect(await dirty(a)).toBe(false);
    await world.rawSend(b, await RawPeer.ownDevice(b.store, (await loadAccount(b.store))!.deviceId!), a, 'hello');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hello']);
    expect(await dirty(a)).toBe(true);
    expect(a.core.backupTimerArmed?.()).toBe(true);
  });

  it('a later message under the same pin leaves the backup alone', async () => {
    const a = await running('same');
    const b = await signedUpPeer(world.newClient('peer'));
    const peer = new RawPeer(b.username);
    await world.rawSend(b, peer, a, 'one');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['one']);
    await flush(a);
    await world.rawSend(b, peer, a, 'two');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['one', 'two']);
    await settle();
    expect(await dirty(a)).toBe(false);
    expect(a.core.backupTimerArmed?.()).toBe(false);
  });

  it('without a backup key a new pin marks nothing', async () => {
    const a = await running('nokey');
    // start() generated the profile key and uploaded the backup that carries it: let that finish before the key goes.
    await expect.poll(() => dirty(a), WAIT).toBe(false);
    await a.clock.advance(2000);
    await a.core.queue.idle();
    const { backupKey: _k, ...rest } = (await loadAccount(a.store))!;
    await a.store.batch([put(keys.account, { ...rest, backupDirty: false })]);
    const b = await signedUpPeer(world.newClient('peer'));
    await world.rawSend(b, new RawPeer(b.username), a, 'hello');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['hello']);
    expect(await dirty(a)).toBe(false);
    expect(a.core.backupTimerArmed?.()).toBe(false);
  });

  it('sending to a new contact (first pin from its bundle) marks the backup and arms the timer', async () => {
    const a = await running('snd');
    const b = await running('rcpt');
    // The first send reads the own list, which would raise the own-list mark (and mark the backup) by itself: settle that first.
    await markOwnList(a.core, 1);
    await flush(a);
    const { id } = await a.client.send(b.username, 'hi');
    await expect.poll(async () => (await a.client.messages(b.username)).find((m) => m.id === id)?.status, WAIT).toBe('sent');
    expect((await readJson<ContactRecord>(a.store, keys.contact(b.username)))?.identityKey).not.toBeNull();
    expect(await dirty(a)).toBe(true);
    expect(a.core.backupTimerArmed?.()).toBe(true);
  });

  it('accepting a changed identity marks the backup and arms the timer', async () => {
    const a = await running('acc');
    const b = await running('real');
    const impostor = new RawPeer(b.username);
    await world.rawSend(b, impostor, a, 'impostor first');
    await expect.poll(() => bodies(a, b.username), WAIT).toEqual(['impostor first']);
    await b.client.send(a.username, 'from the real one');
    await expect.poll(async () => (await a.client.identity.status(b.username)).state, WAIT).toBe('changed');
    // The pin is only now changed by the user: what came before is uploaded first.
    await flush(a);
    await a.client.identity.accept(b.username);
    expect(await dirty(a)).toBe(true);
    expect(a.core.backupTimerArmed?.()).toBe(true);
  });
});

/** `world.rawSend` needs a signed-in sender for its token only. */
async function signedUpPeer(c: TestClient): Promise<TestClient> {
  await world.signUp(c);
  return c;
}
