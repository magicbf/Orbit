import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/memory-store';
import type { SocketHandlers, StoreOp, Transport, TransportRequest, TransportResponse } from '../src/types';
import { ControlledTransport } from './helpers/controlled-transport';
import { CrashStore } from './helpers/crash-store';
import { FakeClock } from './helpers/fake-clock';
import { totpCode } from './helpers/totp';
import { createWorld, type World } from './helpers/world';

describe('totpCode', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // base32 of '12345678901234567890'

  it('matches the RFC 6238 SHA-1 vectors', () => {
    expect(totpCode(secret, 59_000)).toBe('287082');
    expect(totpCode(secret, 1_111_111_109_000)).toBe('081804');
  });

  it('stays the same within a 30 s step and changes at the boundary', () => {
    expect(totpCode(secret, 30_000)).toBe(totpCode(secret, 59_999));
    expect(totpCode(secret, 59_999)).not.toBe(totpCode(secret, 60_000));
  });
});

describe('FakeClock', () => {
  it('fires a timer after its delay, not before', async () => {
    const clock = new FakeClock();
    let fired = 0;
    clock.setTimeout(() => void (fired += 1), 100);
    await clock.advance(99);
    expect(fired).toBe(0);
    await clock.advance(1);
    expect(fired).toBe(1);
  });

  it('moves now() by the advanced amount', async () => {
    const clock = new FakeClock(1000);
    expect(clock.now()).toBe(1000);
    await clock.advance(250);
    expect(clock.now()).toBe(1250);
  });

  it('never fires a cancelled timer', async () => {
    const clock = new FakeClock();
    let fired = 0;
    const cancel = clock.setTimeout(() => void (fired += 1), 50);
    cancel();
    await clock.advance(1000);
    expect(fired).toBe(0);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('fires due timers in order and sees now() at the timer time', async () => {
    const clock = new FakeClock(0);
    const seen: [string, number][] = [];
    clock.setTimeout(() => seen.push(['b', clock.now()]), 200);
    clock.setTimeout(() => seen.push(['a', clock.now()]), 100);
    await clock.advance(500);
    expect(seen).toEqual([
      ['a', 100],
      ['b', 200],
    ]);
    expect(clock.now()).toBe(500);
  });

  it('fires a timer scheduled by a firing timer inside the advanced window', async () => {
    const clock = new FakeClock(0);
    const seen: number[] = [];
    clock.setTimeout(() => {
      seen.push(clock.now());
      clock.setTimeout(() => seen.push(clock.now()), 50);
    }, 100);
    await clock.advance(120);
    expect(seen).toEqual([100]);
    await clock.advance(30);
    expect(seen).toEqual([100, 150]);

    const clock2 = new FakeClock(0);
    const seen2: number[] = [];
    clock2.setTimeout(() => {
      seen2.push(clock2.now());
      clock2.setTimeout(() => seen2.push(clock2.now()), 50);
    }, 100);
    await clock2.advance(500);
    expect(seen2).toEqual([100, 150]);
  });

  it('lets pending promise work settle between timers', async () => {
    const clock = new FakeClock(0);
    const seen: string[] = [];
    clock.setTimeout(() => {
      void Promise.resolve().then(() => {
        seen.push('microtask');
        clock.setTimeout(() => seen.push('second'), 10);
      });
    }, 10);
    await clock.advance(100);
    expect(seen).toEqual(['microtask', 'second']);
  });

  it('counts live timers', async () => {
    const clock = new FakeClock();
    expect(clock.pendingTimers()).toBe(0);
    const cancel = clock.setTimeout(() => {}, 10);
    clock.setTimeout(() => {}, 20);
    expect(clock.pendingTimers()).toBe(2);
    cancel();
    expect(clock.pendingTimers()).toBe(1);
    await clock.advance(20);
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe('CrashStore', () => {
  const put = (key: string, value: string): StoreOp => ({ type: 'put', key, value });

  it('passes through to the inner store and records every batch', async () => {
    const inner = new MemoryStore();
    const store = new CrashStore(inner);
    await store.batch([put('a', '1'), put('b', '2')]);
    expect(await store.get('a')).toBe('1');
    expect(await store.list('')).toEqual([
      { key: 'a', value: '1' },
      { key: 'b', value: '2' },
    ]);
    expect(store.batches).toEqual([[put('a', '1'), put('b', '2')]]);
    expect(await store.snapshot()).toEqual({ a: '1', b: '2' });
    expect(await inner.get('b')).toBe('2');
  });

  it('works without an inner store', async () => {
    const store = new CrashStore();
    await store.batch([put('k', 'v')]);
    expect(await store.snapshot()).toEqual({ k: 'v' });
  });

  it('failBatch rejects, writes nothing, records the attempt, and is once-only by default', async () => {
    const inner = new MemoryStore();
    const store = new CrashStore(inner);
    store.failBatch((ops) => ops.some((o) => o.key === 'x'));
    await expect(store.batch([put('x', '1')])).rejects.toThrow('crash');
    expect(await store.snapshot()).toEqual({});
    expect(store.batches).toHaveLength(1);
    await store.batch([put('x', '1')]);
    expect(await store.snapshot()).toEqual({ x: '1' });
    expect(store.batches).toHaveLength(2);
  });

  it('failBatch does not trigger on a non-matching batch and honours times', async () => {
    const store = new CrashStore();
    store.failBatch((ops) => ops.some((o) => o.key === 'x'), 2);
    await store.batch([put('y', '1')]);
    await expect(store.batch([put('x', '1')])).rejects.toThrow('crash');
    await expect(store.batch([put('x', '2')])).rejects.toThrow('crash');
    await store.batch([put('x', '3')]);
    expect(await store.snapshot()).toEqual({ y: '1', x: '3' });
  });

  it('failAfterBatch writes, then rejects, once', async () => {
    const store = new CrashStore();
    store.failAfterBatch((ops) => ops.some((o) => o.key === 'x'));
    await expect(store.batch([put('x', '1')])).rejects.toThrow('crash');
    expect(await store.snapshot()).toEqual({ x: '1' });
    expect(store.batches).toHaveLength(1);
    await store.batch([put('x', '2')]);
    expect(await store.snapshot()).toEqual({ x: '2' });
  });

  it('snapshot equals the inner content', async () => {
    const inner = new MemoryStore();
    await inner.batch([put('p/1', 'a'), put('q', 'b')]);
    const store = new CrashStore(inner);
    expect(await store.snapshot()).toEqual({ 'p/1': 'a', q: 'b' });
  });
});

describe('ControlledTransport (fake inner)', () => {
  function fakeInner() {
    const seen: TransportRequest[] = [];
    const inner: Transport = {
      request: async (req) => {
        seen.push(req);
        return { status: 200, body: { echo: req.path } };
      },
      connect: () => ({ send: () => {}, close: () => {} }),
    };
    return { inner, seen };
  }
  const get = (path: string): TransportRequest => ({ method: 'GET', path });

  it('fail-before rejects without reaching the inner transport', async () => {
    const { inner, seen } = fakeInner();
    const t = new ControlledTransport(inner);
    t.onRequest((r) => r.path === '/a', 'fail-before');
    await expect(t.request(get('/a'))).rejects.toThrow('network');
    expect(seen).toEqual([]);
    expect((await t.request(get('/a'))).status).toBe(200); // once only
    expect(seen).toHaveLength(1);
  });

  it('fail-after sends, discards the reply and rejects', async () => {
    const { inner, seen } = fakeInner();
    const t = new ControlledTransport(inner);
    t.onRequest(() => true, 'fail-after');
    await expect(t.request(get('/a'))).rejects.toThrow('network');
    expect(seen).toHaveLength(1);
  });

  it('a function action rewrites the real reply', async () => {
    const { inner } = fakeInner();
    const t = new ControlledTransport(inner);
    t.onRequest(
      () => true,
      (res: TransportResponse) => ({ ...res, status: 500, body: undefined }),
    );
    expect(await t.request(get('/a'))).toEqual({ status: 500, body: undefined });
  });

  it('a respond action answers without reaching the inner transport', async () => {
    const { inner, seen } = fakeInner();
    const t = new ControlledTransport(inner);
    t.onRequest(() => true, { respond: { status: 409, body: { error: 'stale_device_list' } } });
    expect(await t.request(get('/a'))).toEqual({ status: 409, body: { error: 'stale_device_list' } });
    expect(seen).toEqual([]);
  });

  it('pass consumes a rule so that a later rule applies to later requests; times repeats', async () => {
    const { inner } = fakeInner();
    const t = new ControlledTransport(inner);
    t.onRequest(() => true, 'pass', 1);
    t.onRequest(() => true, 'fail-before', 2);
    expect((await t.request(get('/a'))).status).toBe(200);
    await expect(t.request(get('/a'))).rejects.toThrow('network');
    await expect(t.request(get('/a'))).rejects.toThrow('network');
    expect((await t.request(get('/a'))).status).toBe(200);
  });

  it('log records method, path, body, status and parsed response', async () => {
    const { inner } = fakeInner();
    const t = new ControlledTransport(inner);
    await t.request({ method: 'POST', path: '/p', body: { a: 1 } });
    t.onRequest(() => true, 'fail-before');
    await expect(t.request(get('/q'))).rejects.toThrow();
    expect(t.log).toEqual([
      { method: 'POST', path: '/p', body: { a: 1 }, authorized: false, status: 200, response: { echo: '/p' } },
      { method: 'GET', path: '/q', body: undefined, authorized: false },
    ]);
  });
});

describe('createWorld', () => {
  const worlds: World[] = [];
  afterEach(async () => {
    await Promise.all(worlds.splice(0).map((w) => w.close()));
  });
  const make = async (...args: Parameters<typeof createWorld>): Promise<World> => {
    const w = await createWorld(...args);
    worlds.push(w);
    return w;
  };

  const health = (t: Transport) => t.request({ method: 'GET', path: '/v1/health' });

  it('serves /v1/health through a world transport', async () => {
    const world = await make();
    expect(await health(world.makeTransport())).toEqual({ status: 200, body: { ok: true } });
  });

  it('runs two worlds side by side with different databases', async () => {
    const a = await make();
    const b = await make();
    expect(a.url).not.toBe(b.url);
    expect(a.db.url).not.toBe(b.db.url);
    expect((await health(a.makeTransport())).status).toBe(200);
    expect((await health(b.makeTransport())).status).toBe(200);
  });

  it('captures the server log lines', async () => {
    const world = await make();
    await health(world.makeTransport());
    await expect.poll(() => world.serverLog.length).toBeGreaterThan(0);
  });

  it('nextTotp advances the server clock by 30 s and returns the code for it', async () => {
    const world = await make();
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const before = world.serverClock.now();
    const code = world.nextTotp(secret);
    expect(world.serverClock.now()).toBe(before + 30_000);
    expect(code).toBe(totpCode(secret, before + 30_000));
  });

  it('applies config overrides', async () => {
    const world = await make({ powDifficultyBits: 2 });
    const res = await world.makeTransport().request({ method: 'GET', path: '/v1/signup/challenge' });
    expect((res.body as { difficultyBits: number }).difficultyBits).toBe(2);
  });

  it('close() closes sockets, the server and the database, and is idempotent', async () => {
    const world = await createWorld();
    const t = world.makeTransport();
    const events: unknown[][] = [];
    t.connect({
      open: () => events.push(['open']),
      frame() {},
      close: (code) => events.push(['close', code]),
      error: () => events.push(['error']),
    });
    await expect.poll(() => events.length).toBe(1);
    await expect.poll(() => world.app.server.listening).toBe(true);
    await world.close();
    await world.close();
    expect(world.app.server.listening).toBe(false);
    await expect(fetch(`${world.url}/v1/health`)).rejects.toThrow();
    await expect(world.db.pool.query('SELECT 1')).rejects.toThrow();
    expect(events).toEqual([['open']]); // teardown is silent
  });

  it('closeSockets() ends the server side of every live socket', async () => {
    const world = await make();
    const t = world.makeTransport();
    let opened = 0;
    t.connect({ open: () => (opened += 1), frame() {}, close() {}, error() {} });
    await expect.poll(() => opened).toBe(1);
    const connections = () =>
      new Promise<number>((resolve, reject) =>
        world.app.server.getConnections((err, n) => (err ? reject(err) : resolve(n))),
      );
    expect(await connections()).toBe(1);
    t.closeSockets();
    await expect.poll(connections).toBe(0);
  });

  it('fail-before keeps a request from the server; fail-after lets it through', async () => {
    const world = await make();
    const t = world.makeTransport();
    const requests = () => world.serverLog.filter((l) => l.includes('"route":"/v1/health"')).length;
    t.onRequest(() => true, 'fail-before');
    await expect(health(t)).rejects.toThrow('network');
    await health(world.makeTransport()); // a probe: the server logs a line per answered request
    expect(requests()).toBe(1); // only the probe
    t.onRequest(() => true, 'fail-after');
    await expect(health(t)).rejects.toThrow('network');
    expect(requests()).toBe(2);
    expect(t.log.map((e) => [e.path, e.status])).toEqual([
      ['/v1/health', undefined],
      ['/v1/health', 200],
    ]);
  });
});

describe('ControlledTransport (real socket)', () => {
  let world: World;
  afterEach(async () => {
    await world.close();
  });

  function recorder() {
    const events: unknown[][] = [];
    const handlers: SocketHandlers = {
      open: () => events.push(['open']),
      frame: (t) => events.push(['frame', t]),
      close: (c, r) => events.push(['close', c, r]),
      error: () => events.push(['error']),
    };
    return { events, handlers };
  }

  it('connects, counts sockets and drops with code 1006', async () => {
    world = await createWorld();
    const t = world.makeTransport();
    expect(t.sockets()).toBe(0);
    const { events, handlers } = recorder();
    t.connect(handlers);
    expect(t.sockets()).toBe(1);
    await expect.poll(() => events.length).toBe(1);
    expect(events[0]).toEqual(['open']);
    t.dropSocket();
    expect(events.at(-1)).toEqual(['close', 1006, '']);
    // No second close, and nothing from the abandoned socket afterwards.
    await new Promise((r) => setTimeout(r, 400));
    expect(events.filter((e) => e[0] === 'close')).toHaveLength(1);
    expect(t.sockets()).toBe(1);
  });

  it('injectFrame delivers to the current handlers', async () => {
    world = await createWorld();
    const t = world.makeTransport();
    const { events, handlers } = recorder();
    t.connect(handlers);
    await expect.poll(() => events.length).toBe(1);
    t.injectFrame('{"type":"ready"}');
    expect(events.at(-1)).toEqual(['frame', '{"type":"ready"}']);
  });

  it('injectFrame throws when there is no live socket', async () => {
    world = await createWorld();
    const t = world.makeTransport();
    expect(() => t.injectFrame('x')).toThrow();
    t.connect(recorder().handlers);
    t.dropSocket();
    expect(() => t.injectFrame('x')).toThrow();
  });

  it('forwards frames to the server, and a swallowed frame never arrives', async () => {
    world = await createWorld();
    const t = world.makeTransport();
    const { events, handlers } = recorder();
    const handle = t.connect(handlers);
    await expect.poll(() => events.length).toBe(1);
    t.swallowOutgoingFrames((text) => text.includes('"bogus"'));
    handle.send(JSON.stringify({ type: 'bogus' }));
    // The server never saw the frame (which it would answer with 4003), so it closes with the 4002 auth timeout (300 ms in testConfig).
    await expect.poll(() => events.some((e) => e[0] === 'close')).toBe(true);
    expect(events.find((e) => e[0] === 'close')?.[1]).toBe(4002);
  });

  it('an unswallowed frame reaches the server (a protocol violation is answered with 4003)', async () => {
    world = await createWorld();
    const t = world.makeTransport();
    const { events, handlers } = recorder();
    const handle = t.connect(handlers);
    await expect.poll(() => events.length).toBe(1);
    handle.send(JSON.stringify({ type: 'bogus' }));
    await expect.poll(() => events.some((e) => e[0] === 'close')).toBe(true);
    expect(events.find((e) => e[0] === 'close')?.[1]).toBe(4003);
  });
});
