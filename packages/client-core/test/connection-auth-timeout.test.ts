import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadAccount } from '../src/state';
import type { ClientEvents } from '../src/types';
import { createWorld, type TestClient, type World } from './helpers/world';

const WAIT = { timeout: 15_000, interval: 20 };

let world: World;
let client: TestClient | undefined;

// The default test server closes a socket that has not authenticated within 300 ms, with the close code 4002.
beforeAll(async () => {
  world = await createWorld();
});

afterAll(async () => {
  await client?.client.stop();
  await world.close();
});

describe('connection: auth timeout', () => {
  it('a 4002 for a late auth frame does not sign out a valid session; the client reconnects', async () => {
    const c = world.newClient('late');
    client = c;
    await world.signUp(c);
    const states: ClientEvents['connection']['state'][] = [];
    let signedOut = 0;
    c.client.on('connection', (e) => states.push(e.state));
    c.client.on('signedOut', () => (signedOut += 1));
    await c.client.start();
    await expect.poll(() => states.at(-1), WAIT).toBe('online');

    // The next socket's auth frame never reaches the server, which closes it with 4002 once its auth timer runs out.
    let withhold = true;
    c.transport.swallowOutgoingFrames((t) => withhold && t.includes('"auth"'));
    c.transport.dropSocket();
    await c.clock.advance(999);
    while (c.transport.sockets() < 2) await c.clock.advance(10);
    await expect.poll(() => c.transport.openSockets(), WAIT).toBe(0);
    // The sign-out, were it to happen, is queued behind the close; wait for the client to settle (offline, no timers lost).
    await expect.poll(() => states.at(-1), WAIT).toBe('offline');
    await c.core.queue.idle();

    expect(signedOut).toBe(0);
    expect((await loadAccount(c.store))?.token).toBeTypeOf('string');
    expect((await c.client.account.status()).state).not.toBe('signed_out');

    withhold = false;
    await expect.poll(async () => {
      await c.clock.advance(1_000);
      return states.at(-1);
    }, WAIT).toBe('online');
    expect(signedOut).toBe(0);
  });

  it('a 4002 for a revoked token still signs out, once the request confirms it', async () => {
    const c = world.newClient('revoked');
    await world.signUp(c);
    let signedOut = 0;
    const states: ClientEvents['connection']['state'][] = [];
    c.client.on('connection', (e) => states.push(e.state));
    c.client.on('signedOut', () => (signedOut += 1));
    await c.client.start();
    await expect.poll(() => states.at(-1), WAIT).toBe('online');
    const token = (await loadAccount(c.store))!.token!;
    c.transport.dropSocket();
    expect((await world.makeTransport().request({ method: 'DELETE', path: '/v1/devices/1', token })).status).toBe(204);
    // The reconnect authenticates with the revoked token and is answered 4002.
    await expect.poll(async () => {
      await c.clock.advance(1_000);
      return signedOut;
    }, WAIT).toBe(1);
    expect((await c.client.account.status()).state).toBe('signed_out');
    await c.client.stop();
  });
});
