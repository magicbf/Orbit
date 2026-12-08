import { describe, expect, it } from 'vitest';
import { FailureGuard, SlidingWindowCounter, admitDistinct, ipPrefix, pairKey, type AttemptTicket } from '../src/ratelimit';
import { FakeClock } from './helpers/clock';

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe('ipPrefix', () => {
  it('keeps the first three octets of an IPv4 address', () => {
    expect(ipPrefix('203.0.113.7')).toBe('203.0.113');
  });

  it('keeps the first three groups of an IPv6 address', () => {
    expect(ipPrefix('2001:db8:1:2::9')).toBe('2001:db8:1');
    expect(ipPrefix('2001:0db8:0001:0002:0003:0004:0005:0006')).toBe('2001:db8:1');
  });

  it('maps IPv4-mapped IPv6 to the IPv4 prefix', () => {
    expect(ipPrefix('::ffff:203.0.113.7')).toBe('203.0.113');
    expect(ipPrefix('::FFFF:203.0.113.7')).toBe('203.0.113');
    expect(ipPrefix('::ffff:cb00:7107')).toBe('203.0.113');
    expect(ipPrefix('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113');
  });

  it('gives an expanded and a compressed spelling of one prefix the same string', () => {
    const compressed = ipPrefix('2001:db8:1::9');
    expect(compressed).toBe('2001:db8:1');
    expect(ipPrefix('2001:0DB8:0001:0000:0000:0000:0000:0009')).toBe(compressed);
    expect(ipPrefix('2001:db8:1:0:0:0:0:9')).toBe(compressed);
    expect(ipPrefix('2001:DB8:1::')).toBe(compressed);
  });

  it('expands compressed forms that start with ::', () => {
    expect(ipPrefix('::1')).toBe('0:0:0');
    expect(ipPrefix('::')).toBe('0:0:0');
    expect(ipPrefix('0:0:0:0:0:0:0:1')).toBe('0:0:0');
    expect(ipPrefix('::2:3:4')).toBe('0:0:0');
  });

  it('returns unparseable input unchanged', () => {
    for (const bad of [
      '',
      'not-an-ip',
      '203.0.113',
      '203.0.113.7.8',
      '256.0.113.7',
      '203.0.113.x',
      '01.2.3.4x',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      '12345::1',
      'g::1',
      ':1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7::8',
    ]) {
      expect(ipPrefix(bad)).toBe(bad);
    }
  });
});

describe('SlidingWindowCounter', () => {
  const windowMs = 60_000;

  it('limits after max adds and recovers once the window has passed', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 5, windowMs, maxKeys: 100, now: clock.now });
    for (let i = 0; i < 4; i++) c.add('k');
    expect(c.isLimited('k')).toBe(false);
    c.add('k');
    expect(c.count('k')).toBe(5);
    expect(c.isLimited('k')).toBe(true);
    clock.advance(windowMs + 1);
    expect(c.isLimited('k')).toBe(false);
    expect(c.count('k')).toBe(0);
  });

  it('ages entries out one by one (sliding window)', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 3, windowMs, maxKeys: 100, now: clock.now });
    c.add('k');
    clock.advance(20_000);
    c.add('k');
    clock.advance(20_000);
    c.add('k');
    expect(c.isLimited('k')).toBe(true);
    clock.advance(20_001); // first entry is now outside the window, the others are not
    expect(c.count('k')).toBe(2);
    expect(c.isLimited('k')).toBe(false);
    clock.advance(20_000);
    expect(c.count('k')).toBe(1);
    clock.advance(20_000);
    expect(c.count('k')).toBe(0);
  });

  it('keys are independent', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 1, windowMs, maxKeys: 100, now: clock.now });
    c.add('a');
    expect(c.isLimited('a')).toBe(true);
    expect(c.isLimited('b')).toBe(false);
    expect(c.count('b')).toBe(0);
  });

  it('retryAfterSeconds is the ceiling of the oldest entry remaining time, at least 1', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 2, windowMs, maxKeys: 100, now: clock.now });
    expect(c.retryAfterSeconds('k')).toBe(0);
    c.add('k');
    expect(c.retryAfterSeconds('k')).toBe(0);
    clock.advance(10_000);
    c.add('k');
    expect(c.isLimited('k')).toBe(true);
    expect(c.retryAfterSeconds('k')).toBe(50);
    clock.advance(500);
    expect(c.retryAfterSeconds('k')).toBe(50); // 49.5 s left rounds up
    clock.advance(49_499); // 1 ms left
    expect(c.retryAfterSeconds('k')).toBe(1);
    clock.advance(1);
    expect(c.isLimited('k')).toBe(false);
    expect(c.retryAfterSeconds('k')).toBe(0);
  });

  it('retryAfterSeconds waits for enough entries to expire when over the max', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 2, windowMs, maxKeys: 100, now: clock.now });
    c.add('k');
    clock.advance(10_000);
    c.add('k');
    clock.advance(10_000);
    c.add('k');
    // limited until the second-oldest of the three entries expires: 60 - 10 s from now-ish
    expect(c.isLimited('k')).toBe(true);
    expect(c.retryAfterSeconds('k')).toBe(50);
    clock.advance(50_000);
    expect(c.isLimited('k')).toBe(false);
  });

  it('never keeps more than maxKeys keys when flooded with distinct keys', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 5, windowMs, maxKeys: 100, now: clock.now });
    for (let i = 0; i < 1000; i++) {
      c.add(`user${i}`);
      expect(c.size()).toBeLessThanOrEqual(100);
    }
    expect(c.size()).toBe(100);
    // the oldest-inserted keys were dropped, the newest are kept
    expect(c.count('user999')).toBe(1);
    expect(c.count('user0')).toBe(0);
  });

  it('evicts expired keys before the oldest live key', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 5, windowMs, maxKeys: 3, now: clock.now });
    c.add('first');
    clock.advance(windowMs - 1);
    c.add('second');
    c.add('third');
    clock.advance(2); // 'first' has expired, the other two are live
    c.add('fourth');
    expect(c.size()).toBe(3);
    expect(c.count('second')).toBe(1);
    expect(c.count('third')).toBe(1);
    expect(c.count('fourth')).toBe(1);
  });

  it('keeps a limited key when flooded with fresh non-limited keys', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 5, windowMs, maxKeys: 10, now: clock.now });
    for (let i = 0; i < 5; i++) c.add('victim');
    expect(c.isLimited('victim')).toBe(true);
    for (let i = 0; i < 1000; i++) {
      c.add(`fake${i}`);
      expect(c.size()).toBeLessThanOrEqual(10);
    }
    expect(c.isLimited('victim')).toBe(true);
    expect(c.size()).toBe(10);
  });

  it('evicts an expired key inserted later before an older live key', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 5, windowMs, maxKeys: 3, now: clock.now });
    c.add('old');
    clock.advance(10);
    c.add('young');
    clock.advance(10);
    c.add('third');
    clock.advance(windowMs - 21);
    c.add('old'); // keeps the earliest-inserted key live
    clock.advance(12); // 'young' has expired; 'old' (re-hit), 'third' are live
    expect(c.count('old')).toBe(1);
    c.add('fourth');
    expect(c.size()).toBe(3);
    expect(c.count('old')).toBe(1);
    expect(c.count('third')).toBe(1);
    expect(c.count('fourth')).toBe(1);
    expect(c.count('young')).toBe(0);
  });

  it('evicts the oldest-inserted key when every key is limited, and keeps the bound', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 1, windowMs, maxKeys: 3, now: clock.now });
    c.add('a');
    c.add('b');
    c.add('c');
    c.add('d');
    expect(c.size()).toBe(3);
    expect(c.count('a')).toBe(0);
    expect(c.isLimited('b')).toBe(true);
    expect(c.isLimited('c')).toBe(true);
    expect(c.isLimited('d')).toBe(true);
    for (let i = 0; i < 100; i++) {
      c.add(`x${i}`);
      expect(c.size()).toBeLessThanOrEqual(3);
    }
  });

  it('does not grow an existing key past max entries', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 3, windowMs, maxKeys: 10, now: clock.now });
    for (let i = 0; i < 1000; i++) c.add('k');
    expect(c.isLimited('k')).toBe(true);
    expect(c.count('k')).toBeLessThanOrEqual(3);
    clock.advance(windowMs + 1);
    expect(c.isLimited('k')).toBe(false);
  });

  it('treats prototype-ish strings as ordinary keys', () => {
    const clock = fakeClock();
    const c = new SlidingWindowCounter({ max: 1, windowMs, maxKeys: 10, now: clock.now });
    expect(c.isLimited('__proto__')).toBe(false);
    c.add('__proto__');
    expect(c.isLimited('__proto__')).toBe(true);
    expect(c.isLimited('constructor')).toBe(false);
  });
});

describe('FailureGuard', () => {
  /** Seconds until an attempt would be allowed; an allowed probe is released, recording nothing. */
  function wait(g: FailureGuard, username: string, ip: string): number {
    const r = g.begin(username, ip);
    if (r.limited) return r.retryAfterSeconds;
    r.ticket.release();
    return 0;
  }
  /** Records one failure; the attempt must be allowed. */
  function fail(g: FailureGuard, username: string, ip: string): void {
    const r = g.begin(username, ip);
    if (r.limited) throw new Error('unexpectedly limited');
    r.ticket.fail();
  }
  function open(g: FailureGuard, username: string, ip: string): AttemptTicket {
    const r = g.begin(username, ip);
    if (r.limited) throw new Error('unexpectedly limited');
    return r.ticket;
  }
  const windowMs = 3_600_000;
  const cfg = { perUsername: 10, perIp: 30, windowMs, maxKeys: 1000 };

  it('allows everything when nothing has failed', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
  });

  it('locks a username, known or not, after perUsername failures from any ip', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 9; i++) fail(g, 'ghost', `198.51.${i}`);
    expect(wait(g, 'ghost', '192.0.2')).toBe(0);
    fail(g, 'ghost', '198.51.100');
    expect(wait(g, 'ghost', '192.0.2')).toBeGreaterThan(0);
    expect(wait(g, 'other', '192.0.2')).toBe(0);
  });

  it('locks an ip prefix after perIp failures across different usernames', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 30; i++) fail(g, `name${i}`, '203.0.113');
    expect(wait(g, 'fresh', '203.0.113')).toBeGreaterThan(0);
    expect(wait(g, 'fresh', '198.51.100')).toBe(0);
  });

  it('returns the larger of the two limiters seconds', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 10; i++) fail(g, 'ghost', `198.51.${i}`); // username limited, 3600 s
    expect(wait(g, 'ghost', '192.0.2')).toBe(3600);
    clock.advance(1_800_000);
    for (let i = 0; i < 30; i++) fail(g, `n${i}`, '203.0.113'); // ip limited, 3600 s
    expect(wait(g, 'ghost', '203.0.113')).toBe(3600);
    expect(wait(g, 'ghost', '192.0.2')).toBe(1800);
    expect(wait(g, 'fresh', '203.0.113')).toBe(3600);
  });

  it('records nothing unless fail is called, and recovers after the window', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 100; i++) expect(wait(g, 'alice', '203.0.113')).toBe(0);
    for (let i = 0; i < 10; i++) fail(g, 'alice', '203.0.113');
    expect(wait(g, 'alice', '203.0.113')).toBeGreaterThan(0);
    clock.advance(windowMs + 1);
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
  });

  it('keeps a username and an ip prefix with the same text apart', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 1, perIp: 1 }, clock.now);
    fail(g, '203.0.113', 'x');
    expect(wait(g, 'y', '203.0.113')).toBe(0);
    expect(wait(g, '203.0.113', 'z')).toBeGreaterThan(0);
  });

  it('keeps a locked username locked through a flood of fake usernames and ip prefixes', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, maxKeys: 100 }, clock.now);
    for (let i = 0; i < 10; i++) fail(g, 'alice', '198.51.100');
    expect(wait(g, 'alice', '192.0.2')).toBeGreaterThan(0);
    for (let i = 0; i < 5000; i++) fail(g, `fake${i}`, `10.${i % 250}.${Math.floor(i / 250)}`);
    expect(wait(g, 'alice', '192.0.2')).toBeGreaterThan(0);
  });

  it('counts attempts in flight toward both limits, with at least one second to wait', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 3, perIp: 4 }, clock.now);
    const held = [open(g, 'alice', '203.0.113'), open(g, 'alice', '198.51.1'), open(g, 'alice', '198.51.2')];
    expect(g.begin('alice', '192.0.2')).toEqual({ limited: true, retryAfterSeconds: 1 });
    expect(wait(g, 'bob', '192.0.2')).toBe(0);
    // The ip limit counts them too: 3 held + 1 more fill 4 for 203.0.113.
    const more = [open(g, 'carol', '203.0.113')];
    expect(wait(g, 'dave', '203.0.113')).toBe(0); // only 2 held for this prefix
    more.push(open(g, 'erin', '203.0.113'), open(g, 'frank', '203.0.113'));
    expect(g.begin('gina', '203.0.113')).toEqual({ limited: true, retryAfterSeconds: 1 });
    for (const t of [...held, ...more]) t.release();
  });

  it('frees the slot on release without recording anything', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 1, perIp: 1 }, clock.now);
    const t = open(g, 'alice', '203.0.113');
    expect(wait(g, 'alice', '203.0.113')).toBeGreaterThan(0);
    t.release();
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
  });

  it('turns a reservation into a recorded failure that outlives the attempt and ages out', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 1, perIp: 1 }, clock.now);
    open(g, 'alice', '203.0.113').fail();
    expect(wait(g, 'alice', '198.51.100')).toBe(3600);
    clock.advance(windowMs + 1);
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
  });

  it('ignores a second settle, whichever settles come first', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 2, perIp: 2 }, clock.now);
    const a = open(g, 'alice', '203.0.113');
    a.release();
    a.release();
    a.fail(); // no-op after release: nothing recorded, no negative in-flight count
    const b = open(g, 'alice', '203.0.113');
    const c = open(g, 'alice', '203.0.113');
    expect(wait(g, 'alice', '203.0.113')).toBeGreaterThan(0);
    b.fail();
    b.fail();
    b.release();
    c.release();
    // One recorded failure only: one more fits under the limit of 2, a second does not.
    const d = open(g, 'alice', '203.0.113');
    expect(wait(g, 'alice', '203.0.113')).toBeGreaterThan(0);
    d.release();
    expect(wait(g, 'alice', '203.0.113')).toBe(0);
  });

  it('keeps a locked username locked through a flood of in-flight and failed attempts', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, maxKeys: 100 }, clock.now);
    for (let i = 0; i < 10; i++) fail(g, 'alice', '198.51.100');
    const held = Array.from({ length: 50 }, (_, i) => open(g, `held${i}`, `10.1.${i}`));
    for (let i = 0; i < 2000; i++) fail(g, `fake${i}`, `10.${i % 250}.${Math.floor(i / 250)}`);
    expect(wait(g, 'alice', '192.0.2')).toBeGreaterThan(0);
    for (const t of held) t.release();
  });
});

describe('admitDistinct', () => {
  const HOUR = 3_600_000;

  function setup(max = 2) {
    const clock = new FakeClock();
    const now = () => clock.now();
    const pairs = new SlidingWindowCounter({ max: 1, windowMs: HOUR, maxKeys: 100, now });
    const perAccount = new SlidingWindowCounter({ max, windowMs: HOUR, maxKeys: 100, now });
    return { clock, pairs, perAccount };
  }

  it('admits new pairs up to the account limit, then refuses a further new pair without recording it', () => {
    const { pairs, perAccount } = setup();
    expect(admitDistinct(pairs, perAccount, 'a', 'a:x')).toBe(0);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:y')).toBe(0);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:z')).toBeGreaterThanOrEqual(1);
    expect(pairs.count('a:z')).toBe(0);
    expect(perAccount.count('a')).toBe(2);
  });

  it('reports the wait until the account has room again', () => {
    const { clock, pairs, perAccount } = setup();
    admitDistinct(pairs, perAccount, 'a', 'a:x');
    clock.advance(1000);
    admitDistinct(pairs, perAccount, 'a', 'a:y');
    expect(admitDistinct(pairs, perAccount, 'a', 'a:z')).toBe(HOUR / 1000 - 1);
  });

  it('admits a known pair even while the account is limited, without recording anything', () => {
    const { pairs, perAccount } = setup();
    admitDistinct(pairs, perAccount, 'a', 'a:x');
    admitDistinct(pairs, perAccount, 'a', 'a:y');
    expect(perAccount.isLimited('a')).toBe(true);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:x')).toBe(0);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:y')).toBe(0);
    expect(perAccount.count('a')).toBe(2);
  });

  it('does not extend or shorten any window when a pair is presented again', () => {
    const { clock, pairs, perAccount } = setup();
    admitDistinct(pairs, perAccount, 'a', 'a:x');
    clock.advance(HOUR / 2);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:x')).toBe(0);
    // One hour after the first admission the pair is new again and takes a fresh account slot.
    clock.advance(HOUR / 2);
    expect(pairs.count('a:x')).toBe(0);
    expect(perAccount.count('a')).toBe(0);
    admitDistinct(pairs, perAccount, 'a', 'a:y');
    admitDistinct(pairs, perAccount, 'a', 'a:z');
    expect(admitDistinct(pairs, perAccount, 'a', 'a:x')).toBeGreaterThanOrEqual(1);
  });

  it('frees an account slot when the earliest admission leaves the window', () => {
    const { clock, pairs, perAccount } = setup();
    admitDistinct(pairs, perAccount, 'a', 'a:x');
    clock.advance(1000);
    admitDistinct(pairs, perAccount, 'a', 'a:y');
    expect(admitDistinct(pairs, perAccount, 'a', 'a:z')).toBeGreaterThanOrEqual(1);
    clock.advance(HOUR - 1000);
    expect(admitDistinct(pairs, perAccount, 'a', 'a:z')).toBe(0);
  });

  it('does not share the account limit between accounts', () => {
    const { pairs, perAccount } = setup();
    admitDistinct(pairs, perAccount, 'a', 'a:x');
    admitDistinct(pairs, perAccount, 'a', 'a:y');
    expect(admitDistinct(pairs, perAccount, 'a', 'a:z')).toBeGreaterThanOrEqual(1);
    expect(admitDistinct(pairs, perAccount, 'b', 'b:x')).toBe(0);
    expect(admitDistinct(pairs, perAccount, 'b', 'b:y')).toBe(0);
    expect(admitDistinct(pairs, perAccount, 'b', 'b:z')).toBeGreaterThanOrEqual(1);
  });
});

describe('pairKey', () => {
  const id = '3f2b8c1e-0000-4000-8000-000000000000';

  it('has a fixed size however long the name is', () => {
    expect(pairKey(id, 'a').length).toBe(pairKey(id, 'a'.repeat(16_000)).length);
    expect(pairKey(id, '').length).toBe(id.length + 1 + 43);
  });

  it('is equal exactly for equal names of the same account', () => {
    expect(pairKey(id, 'bob')).toBe(pairKey(id, 'bob'));
    expect(pairKey(id, 'bob')).not.toBe(pairKey(id, 'bob2'));
    expect(pairKey(id, 'bob')).not.toBe(pairKey('3f2b8c1e-0000-4000-8000-000000000001', 'bob'));
    expect(pairKey(id, 'b\u00f6b')).not.toBe(pairKey(id, 'bob'));
  });
});
