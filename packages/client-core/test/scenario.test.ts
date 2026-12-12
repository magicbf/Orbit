import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keys } from '../src/state';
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
});
