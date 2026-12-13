import { decryptBackup, deriveRecoveryKeys, encryptBackup, fromBase64Url } from '@orbit/crypto';
import { encodeContent } from '@orbit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { decodeBackup, encodeBackup, uploadBackup } from '../src/backup';
import { currentSettings } from '../src/settings';
import { keys, listJson, loadAccount, type OutboxRecord } from '../src/state';
import { newMessageId, RawPeer } from './helpers/raw-peer';
import { createWorld, receive, type TestClient, type World } from './helpers/world';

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

async function start(c: TestClient): Promise<void> {
  started.push(c);
  const states: string[] = [];
  c.client.on('connection', (e) => states.push(e.state));
  await c.client.start();
  await expect.poll(() => states.at(-1), WAIT).toBe('online');
}

const outboxOf = async (c: TestClient): Promise<OutboxRecord[]> => (await listJson<OutboxRecord>(c.store, keys.outboxPrefix)).map((e) => e.value);

describe('settings', () => {
  it('defaults to both on, persists, and marks the backup dirty', async () => {
    const c = world.newClient('sd');
    await world.signUp(c);
    expect(await c.client.settings.get()).toEqual({ readReceipts: true, typing: true });
    let events = 0;
    c.client.on('settingsChanged', () => events++);
    await c.client.settings.set({ readReceipts: false });
    expect(events).toBe(1);
    expect(await c.client.settings.get()).toEqual({ readReceipts: false, typing: true });
    expect(currentSettings((await loadAccount(c.store))!)).toEqual({ readReceipts: false, typing: true });
    expect((await loadAccount(c.store))!.backupDirty).toBe(true);
    // The app restarts over the same store.
    const again = world.reopen(c);
    expect(await again.client.settings.get()).toEqual({ readReceipts: false, typing: true });
  });

  it('a second own device applies the sync, emits settingsChanged and sends nothing back', async () => {
    const a1 = world.newClient('s2a');
    await world.signUp(a1);
    const a2 = await world.addDevice(a1);
    await start(a1);
    await start(a2);
    const seen: unknown[] = [];
    a2.client.on('settingsChanged', (e) => seen.push(e));
    await a1.client.settings.set({ typing: false });
    await expect.poll(async () => (await a2.client.settings.get()).typing, WAIT).toBe(false);
    expect(seen).toEqual([{}]);
    expect(await a2.client.settings.get()).toEqual({ readReceipts: true, typing: false });
    await expect.poll(async () => (await outboxOf(a1)).length, WAIT).toBe(0);
    expect(await outboxOf(a2)).toEqual([]);
    expect((await loadAccount(a2.store))!.backupDirty).toBe(true);
  });

  it('drops a settings content from a contact or an unlisted own device', async () => {
    const a = world.newClient('sdr');
    await world.signUp(a);
    await world.addDevice(a);
    const content = encodeContent({ id: newMessageId(), t: 1, kind: 'settings', readReceipts: false, typing: false });
    const peer = new RawPeer('bob_settings');
    expect(await receive(a, peer.raw(content, { bundle: await peer.bundleOf(a.store) }), { stranger: true })).toBe('dropped');
    const unlisted = await RawPeer.ownDevice(a.store, 9);
    expect(await receive(a, unlisted.raw(content, { bundle: await unlisted.bundleOf(a.store) }))).toBe('dropped');
    expect(await a.client.settings.get()).toEqual({ readReceipts: true, typing: true });
  });
});

describe('backup v4 settings', () => {
  it('round-trips through the uploaded backup', async () => {
    const c = world.newClient('sbk');
    const { recoveryCode } = await world.signUp(c);
    await c.client.settings.set({ readReceipts: false, typing: false });
    expect(await c.core.queue.run(() => uploadBackup(c.core))).toBe('uploaded');
    const got = await c.core.api.getBackup();
    const decoded = decodeBackup(decryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, got.backup));
    expect(decoded).toMatchObject({ v: 4, settings: { readReceipts: false, typing: false } });
  });

  it('a recovery restore takes the backup settings; a v3 backup restores with both on', async () => {
    for (const [name, settings] of [['sr4', { readReceipts: false, typing: true }], ['sr3', undefined]] as const) {
      const old = world.newClient(name);
      const { recoveryCode } = await world.signUp(old);
      const a = (await loadAccount(old.store))!;
      const got = await old.core.api.getBackup();
      const plain = JSON.parse(new TextDecoder().decode(encodeBackup({ v: 4, identityPrivateKey: a.identityPrivateKey, contacts: [], ownListVersion: 1, seq: got.version + 1, ...(settings === undefined ? {} : { settings }) }))) as Record<string, unknown>;
      if (settings === undefined) plain['v'] = 3;
      await old.core.api.putBackup(encryptBackup(deriveRecoveryKeys(recoveryCode).backupKey, new TextEncoder().encode(JSON.stringify(plain))), got.version);
      const c = world.newClient();
      c.username = old.username;
      const { totp } = await c.client.account.recoverBegin({ username: old.username, recoveryCode });
      c.password = 'new-' + old.password;
      c.totpSecret = totp.secret;
      await c.client.account.recoverFinish({ password: c.password, code: world.nextTotp(totp.secret) });
      expect(await c.client.settings.get()).toEqual(settings ?? { readReceipts: true, typing: true });
      expect(fromBase64Url((await loadAccount(c.store))!.identityPrivateKey)).toHaveLength(64);
      if (settings !== undefined) continue;
      // An own device's later sync wins over the restored defaults.
      const b = await world.addDevice(c);
      await start(c);
      await start(b);
      await b.client.settings.set({ readReceipts: false });
      await expect.poll(async () => (await c.client.settings.get()).readReceipts, WAIT).toBe(false);
    }
  });
});
