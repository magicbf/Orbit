import { describe, expect, it } from 'vitest';
import { FailureGuard, SlidingWindowCounter, ipPrefix } from '../src/ratelimit';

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
  const windowMs = 3_600_000;
  const cfg = { perUsername: 10, perIp: 30, windowMs, maxKeys: 1000 };

  it('allows everything when nothing has failed', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    expect(g.retryAfter('alice', '203.0.113')).toBe(0);
  });

  it('locks a username, known or not, after perUsername failures from any ip', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 9; i++) g.fail('ghost', `198.51.${i}`);
    expect(g.retryAfter('ghost', '192.0.2')).toBe(0);
    g.fail('ghost', '198.51.100');
    expect(g.retryAfter('ghost', '192.0.2')).toBeGreaterThan(0);
    expect(g.retryAfter('other', '192.0.2')).toBe(0);
  });

  it('locks an ip prefix after perIp failures across different usernames', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 30; i++) g.fail(`name${i}`, '203.0.113');
    expect(g.retryAfter('fresh', '203.0.113')).toBeGreaterThan(0);
    expect(g.retryAfter('fresh', '198.51.100')).toBe(0);
  });

  it('returns the larger of the two limiters seconds', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 10; i++) g.fail('ghost', `198.51.${i}`); // username limited, 3600 s
    expect(g.retryAfter('ghost', '192.0.2')).toBe(3600);
    clock.advance(1_800_000);
    for (let i = 0; i < 30; i++) g.fail(`n${i}`, '203.0.113'); // ip limited, 3600 s
    expect(g.retryAfter('ghost', '203.0.113')).toBe(3600);
    expect(g.retryAfter('ghost', '192.0.2')).toBe(1800);
    expect(g.retryAfter('fresh', '203.0.113')).toBe(3600);
  });

  it('records nothing unless fail is called, and recovers after the window', () => {
    const clock = fakeClock();
    const g = new FailureGuard(cfg, clock.now);
    for (let i = 0; i < 100; i++) expect(g.retryAfter('alice', '203.0.113')).toBe(0);
    for (let i = 0; i < 10; i++) g.fail('alice', '203.0.113');
    expect(g.retryAfter('alice', '203.0.113')).toBeGreaterThan(0);
    clock.advance(windowMs + 1);
    expect(g.retryAfter('alice', '203.0.113')).toBe(0);
  });

  it('keeps a username and an ip prefix with the same text apart', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, perUsername: 1, perIp: 1 }, clock.now);
    g.fail('203.0.113', 'x');
    expect(g.retryAfter('y', '203.0.113')).toBe(0);
    expect(g.retryAfter('203.0.113', 'z')).toBeGreaterThan(0);
  });

  it('keeps a locked username locked through a flood of fake usernames and ip prefixes', () => {
    const clock = fakeClock();
    const g = new FailureGuard({ ...cfg, maxKeys: 100 }, clock.now);
    for (let i = 0; i < 10; i++) g.fail('alice', '198.51.100');
    expect(g.retryAfter('alice', '192.0.2')).toBeGreaterThan(0);
    for (let i = 0; i < 5000; i++) g.fail(`fake${i}`, `10.${i % 250}.${Math.floor(i / 250)}`);
    expect(g.retryAfter('alice', '192.0.2')).toBeGreaterThan(0);
  });
});
