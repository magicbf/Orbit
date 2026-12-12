import { decryptBackup, fromBase64Url } from '@orbit/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeBackup } from '../src/backup';
import { keys, loadAccount, readJson, type ContactRecord } from '../src/state';
import { runScenario, scenarioWorld } from './helpers/scenario';
import type { World } from './helpers/world';

let world: World;

beforeAll(async () => {
  world = await scenarioWorld();
});

afterAll(async () => {
  await world.close();
});

describe('scenario', () => {
  it('three clients, a restart, an offline backlog, a second device and failing POSTs', { timeout: 180_000 }, async () => {
    const r = await runScenario(world);
    expect(r.texts).toHaveLength(60);

    // Every conversation is the same on both sides: the same bodies in the same order, mirrored directions.
    for (const { pair, bodies } of r.expected) {
      expect(bodies).toHaveLength(20);
      const [x, y] = pair;
      const inX = await x.client.messages(y.username, { limit: 500 });
      const inY = await y.client.messages(x.username, { limit: 500 });
      expect(inX.map((m) => m.body)).toEqual(bodies);
      expect(inY.map((m) => m.body)).toEqual(bodies);
      expect(inX.map((m) => m.id)).toEqual(inY.map((m) => m.id));
      expect(inX.map((m) => m.direction)).toEqual(inY.map((m) => (m.direction === 'in' ? 'out' : 'in')));
      for (const m of [...inX, ...inY]) expect(m.status).toBe(m.direction === 'in' ? 'received' : 'sent');
    }
    // A's second device holds everything of A's conversations from its login on, as A shows it.
    for (const [peer, bodies] of r.sinceA2) {
      expect(bodies.length).toBeGreaterThan(0);
      const inA2 = await r.a2.client.messages(peer, { limit: 500 });
      const inA = await r.a.client.messages(peer, { limit: 500 });
      expect(inA2.map((m) => m.body)).toEqual(bodies);
      expect(inA2.map((m) => m.id)).toEqual(inA.slice(-bodies.length).map((m) => m.id));
      expect(inA2.map((m) => m.direction)).toEqual(inA.slice(-bodies.length).map((m) => m.direction));
    }

    for (const c of [r.a, r.a2, r.b, r.c]) {
      expect(await c.store.list(keys.outboxPrefix)).toEqual([]);
      expect(await c.store.list('held/')).toEqual([]);
      expect(await world.queued(c)).toEqual([]);
    }
    // B's first instance, A, A2, B, C: every stop left no timer behind.
    expect(r.timersAfterStop).toHaveLength(5);
    expect(r.timersAfterStop.every((n) => n === 0)).toBe(true);
    expect(r.undecryptable).toEqual([]);
  });

  it('a linked second device receives what the first receives (spec 7, two devices)', { timeout: 60_000 }, async () => {
    const a = world.newClient('la');
    await world.signUp(a);
    await a.client.start();
    const b = world.newClient();
    b.username = a.username;
    b.password = a.password;
    await b.client.account.login({ username: b.username, password: b.password, code: world.nextTotp(a.totpSecret!) });
    const { code } = await b.client.link.request();
    const { deviceId } = await a.client.devices.approveLink(code.toLowerCase().replace(/-/g, '  '));
    expect(deviceId).toBe((await b.client.account.status()).deviceId);
    expect(await b.client.link.poll()).toBe('linked');
    await b.client.start();

    const c = world.newClient('lc');
    await world.signUp(c);
    await c.client.start();
    await c.client.send(a.username, 'hello both of you');
    const WAIT = { timeout: 20_000, interval: 20 };
    for (const d of [a, b]) {
      await expect.poll(async () => (await d.client.messages(c.username, { limit: 10 })).map((m) => m.body), WAIT).toEqual(['hello both of you']);
    }
    for (const d of [a, b, c]) await d.client.stop();
  });

  it('stranger, request, accept, sealed chat, block: the backup follows every decision', { timeout: 90_000 }, async () => {
    const WAIT = { timeout: 20_000, interval: 20 };
    const a = world.newClient('qa', { shareProfileKey: true });
    const b = world.newClient('qb', { shareProfileKey: true });
    await world.signUp(a);
    await world.signUp(b);
    for (const c of [a, b]) {
      const states: string[] = [];
      c.client.on('connection', (e) => states.push(e.state));
      await c.client.start();
      await expect.poll(() => states.at(-1), WAIT).toBe('online');
    }
    const backupOf = async (): Promise<ReturnType<typeof decodeBackup>> => {
      const acc = (await loadAccount(a.store))!;
      return decodeBackup(decryptBackup(fromBase64Url(acc.backupKey!), (await a.core.api.getBackup()).backup));
    };
    const flush = async (): Promise<void> => {
      await a.clock.advance(2_000);
      await expect.poll(async () => (await loadAccount(a.store))?.backupDirty, WAIT).toBe(false);
    };
    const contactOfB = (): Promise<ContactRecord | undefined> => readJson<ContactRecord>(a.store, keys.contact(b.username));

    // A stranger writes: a request, and nothing in the backup.
    await b.client.send(a.username, 'hello stranger');
    await expect.poll(async () => (await a.client.requests.list()).length, WAIT).toBe(1);
    await flush();
    expect((await backupOf()).contacts).toEqual([]);

    // Accept: the conversation continues; b holds a's profile key and a holds b's.
    await a.client.requests.accept(b.username);
    await flush();
    const bProfileKey = (await loadAccount(b.store))!.profileKey;
    await expect.poll(async () => (await contactOfB())?.profileKey, WAIT).toBe(bProfileKey);
    await flush();
    expect((await backupOf()).contacts).toMatchObject([{ username: b.username, profileKey: bProfileKey }]);
    expect((await backupOf()).profileKey).toBe((await loadAccount(a.store))!.profileKey);

    await a.client.send(b.username, 'welcome');
    await expect.poll(async () => (await b.client.messages(a.username)).map((m) => m.body), WAIT).toEqual(['hello stranger', 'welcome']);
    await expect.poll(async () => (await readJson<ContactRecord>(b.store, keys.contact(a.username)))?.profileKey, WAIT).toBeDefined();
    await b.client.send(a.username, 'sealed from here');
    await expect.poll(async () => (await a.client.messages(b.username)).map((m) => m.body), WAIT).toEqual(['hello stranger', 'welcome', 'sealed from here']);
    expect(b.transport.log.some((r) => r.method === 'POST' && r.path === `/v1/sealed/messages/${a.username}` && r.status === 204 && !r.authorized)).toBe(true);

    // Block: the conversation and the profile key go; the backup keeps the pin only, as blocked.
    await a.client.contacts.block(b.username);
    expect(await a.client.contacts.blocked()).toEqual([b.username]);
    expect(await a.client.messages(b.username)).toEqual([]);
    await flush();
    const blocked = (await backupOf()).contacts;
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ username: b.username, state: 'blocked' });
    expect(blocked[0]!.profileKey).toBeUndefined();
    expect(blocked[0]!.verified).toBeUndefined();
    await b.client.send(a.username, 'still there?');
    // The send reached the server (sealed 401, then authenticated fallback) and a's queue has been drained and acknowledged.
    await expect.poll(async () => (await b.client.messages(a.username)).at(-1)?.status, WAIT).toBe('sent');
    await expect.poll(() => world.queued(a), WAIT).toEqual([]);
    await a.core.queue.idle();
    expect(await a.client.requests.list()).toEqual([]);
    expect((await contactOfB())!.state).toBe('blocked');
    for (const c of [a, b]) await c.client.stop();
  });
});
