import { sha256, toBase64Url, utf8 } from '@orbit/crypto';

/**
 * In-memory rate limiters. Pure: no I/O, no timers, time comes from an injected
 * clock, and expired entries are pruned on access.
 */

const DECIMAL_OCTET = /^\d{1,3}$/;
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

/** Parse dotted-quad IPv4 into four numbers, or null. */
function parseIPv4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!DECIMAL_OCTET.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** Parse the groups on one side of `::` (a dotted IPv4 tail counts as two groups). */
function parseGroups(s: string, allowV4Tail: boolean): number[] | null {
  if (s === '') return [];
  const parts = s.split(':');
  const out: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as string;
    if (allowV4Tail && i === parts.length - 1 && p.includes('.')) {
      const v4 = parseIPv4(p);
      if (!v4) return null;
      out.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
    } else {
      if (!HEX_GROUP.test(p)) return null;
      out.push(parseInt(p, 16));
    }
  }
  return out;
}

/** Parse an IPv6 literal into eight 16-bit groups, or null. */
function parseIPv6(s: string): number[] | null {
  const halves = s.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const g = parseGroups(s, true);
    return g && g.length === 8 ? g : null;
  }
  const head = parseGroups(halves[0] as string, false);
  const tail = parseGroups(halves[1] as string, true);
  if (!head || !tail || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/**
 * Reduce an address to the key the limiters use: the first three octets of an
 * IPv4 address (also when IPv4-mapped in IPv6), or the first three 16-bit groups
 * of an IPv6 address in lowercase hex without leading zeros. Compressed and
 * expanded spellings of the same address give the same string. Input that does
 * not parse is returned unchanged.
 */
export function ipPrefix(ip: string): string {
  const v4 = parseIPv4(ip);
  if (v4) return v4.slice(0, 3).join('.');
  const g = parseIPv6(ip);
  if (!g) return ip;
  const isMapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  if (isMapped) {
    const hi = g[6] as number;
    const lo = g[7] as number;
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}`;
  }
  return g
    .slice(0, 3)
    .map((x) => x.toString(16))
    .join(':');
}

export interface SlidingWindowOptions {
  max: number;
  windowMs: number;
  /** Upper bound on distinct keys held in memory. */
  maxKeys: number;
  now: () => number;
}

/**
 * Counts events per key over a sliding window. Any string is a valid key. At most
 * `maxKeys` keys are held: when a new key would exceed that, room is made in this
 * order: (1) every key whose entries have all expired; (2) the oldest-inserted key
 * that is not currently limited; (3) only if every key is limited, the
 * oldest-inserted key. A currently limited key therefore survives a flood of fresh
 * keys. Residual weakness: an attacker who fills the whole map with currently
 * limited keys (costing `max` hits per key) can still push one out. Keep `maxKeys`
 * moderate, because a full map sweeps all keys for every new key. Each key holds at
 * most `max` timestamps (the newest ones), which does not change `isLimited` or
 * `retryAfterSeconds` but keeps memory per key bounded; `count` therefore saturates
 * at `max`.
 */
export class SlidingWindowCounter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly opts: SlidingWindowOptions) {}

  /** Records `weight` events (default 1) at once; a heavier charge fills the window faster. */
  add(key: string, weight = 1): void {
    const now = this.opts.now();
    let list = this.live(key, now);
    if (!list) {
      if (this.hits.size >= this.opts.maxKeys) this.makeRoom(now);
      list = [];
      this.hits.set(key, list);
    }
    for (let i = 0; i < weight; i++) list.push(now);
    if (list.length > this.opts.max) list.splice(0, list.length - this.opts.max);
  }

  count(key: string): number {
    return this.live(key, this.opts.now())?.length ?? 0;
  }

  isLimited(key: string): boolean {
    return this.count(key) >= this.opts.max;
  }

  /** 0 when the key is not limited, else whole seconds (rounded up, at least 1) until it is not. */
  retryAfterSeconds(key: string): number {
    const now = this.opts.now();
    const list = this.live(key, now);
    if (!list || list.length < this.opts.max) return 0;
    // Limited until enough entries expire to drop below max: the one `max` places from the newest.
    const blocking = list[list.length - this.opts.max] as number;
    const remainingMs = blocking + this.opts.windowMs - now;
    return Math.max(1, Math.ceil(remainingMs / 1000));
  }

  /**
   * 0 when `weight` more events fit under `max`, else whole seconds (at least 1) until enough entries
   * have expired. A weight above `max` never fits; it waits for the whole window.
   */
  retryAfterSecondsFor(key: string, weight: number): number {
    const now = this.opts.now();
    const list = this.live(key, now) ?? [];
    const need = list.length + weight - this.opts.max;
    if (need <= 0) return 0;
    const blocking = list[Math.min(need, list.length) - 1] ?? now;
    return Math.max(1, Math.ceil((blocking + this.opts.windowMs - now) / 1000));
  }

  /** Number of keys currently held. */
  size(): number {
    return this.hits.size;
  }

  /** Entries of `key` inside the window, pruning expired ones; removes the key when none are left. */
  private live(key: string, now: number): number[] | undefined {
    const list = this.hits.get(key);
    if (!list) return undefined;
    const cutoff = now - this.opts.windowMs;
    let drop = 0;
    while (drop < list.length && (list[drop] as number) <= cutoff) drop++;
    if (drop > 0) list.splice(0, drop);
    if (list.length === 0) {
      this.hits.delete(key);
      return undefined;
    }
    return list;
  }

  private makeRoom(now: number): void {
    for (const key of [...this.hits.keys()]) this.live(key, now);
    if (this.hits.size < this.opts.maxKeys) return;
    // Map iteration order is insertion order. Prefer the oldest key that is not limited.
    for (const [key, list] of this.hits) {
      if (list.length < this.opts.max) {
        this.hits.delete(key);
        return;
      }
    }
    const oldest = this.hits.keys().next();
    if (!oldest.done) this.hits.delete(oldest.value);
  }
}

/**
 * Limits how many distinct pairs (for example caller and target username) one account may
 * touch per window, while letting a pair that is already known through at no cost.
 *
 * `pairs` must be built with `max: 1` and the same window as `perAccount`, so a pair counts as
 * known for exactly as long as the `perAccount` slot it took. A known pair records nothing, so
 * presenting it again neither extends its window nor spends another slot. Returns 0 when
 * admitted, else the whole seconds (at least 1) until `perAccount` has room; a refused pair is
 * not recorded. Check-then-add runs in one synchronous step, so callers must not await between
 * this call and acting on the result.
 */
export function admitDistinct(
  pairs: SlidingWindowCounter,
  perAccount: SlidingWindowCounter,
  accountKey: string,
  pairKey: string,
): number {
  if (pairs.isLimited(pairKey)) return 0;
  if (perAccount.isLimited(accountKey)) return Math.max(1, perAccount.retryAfterSeconds(accountKey));
  pairs.add(pairKey);
  perAccount.add(accountKey);
  return 0;
}

/**
 * The key for `admitDistinct`'s pair counter: the account and a fixed-size digest of the target
 * name (pass the already normalized name key). The name can be as long as a request line, and the
 * counters hold their keys in memory, so the key must not grow with it; two names share a key
 * exactly when they are equal strings.
 */
export function pairKey(accountId: string, name: string): string {
  return `${accountId}:${toBase64Url(sha256(utf8(name)))}`;
}

export interface FailureGuardConfig {
  perUsername: number;
  perIp: number;
  windowMs: number;
  maxKeys: number;
}

/** A reserved attempt. Settle it exactly once: `fail` records a failure, `release` records nothing. */
export interface AttemptTicket {
  fail(): void;
  release(): void;
}

export type BeginResult =
  | { limited: true; retryAfterSeconds: number }
  | { limited: false; ticket: AttemptTicket };

/**
 * Throttles repeated failures per username and per IP prefix. The username limiter
 * accepts any string, so an unknown username is throttled exactly like a real one.
 *
 * `begin` checks and reserves in one synchronous step, so attempts that are still being
 * worked on (waiting for a password hash) count toward both limits like recorded failures:
 * a burst cannot all pass the check before any of it is recorded. Of a ticket, only `fail`
 * records anything; a successful or abandoned attempt calls `release`. A second settle is a no-op.
 */
export class FailureGuard {
  private readonly byUsername: SlidingWindowCounter;
  private readonly byIp: SlidingWindowCounter;
  private readonly pendingUsername = new Map<string, number>();
  private readonly pendingIp = new Map<string, number>();

  constructor(
    private readonly cfg: FailureGuardConfig,
    now: () => number,
  ) {
    this.byUsername = new SlidingWindowCounter({
      max: cfg.perUsername,
      windowMs: cfg.windowMs,
      maxKeys: cfg.maxKeys,
      now,
    });
    this.byIp = new SlidingWindowCounter({
      max: cfg.perIp,
      windowMs: cfg.windowMs,
      maxKeys: cfg.maxKeys,
      now,
    });
  }

  /**
   * Limited when recorded failures plus attempts in flight reach a limit; the wait is the
   * recorded limiters' wait, or one second when only in-flight attempts fill the limit.
   * Otherwise reserves a slot in both and returns its ticket. `ip` is already a prefix.
   */
  begin(username: string, ip: string): BeginResult {
    const userFull = this.byUsername.count(username) + (this.pendingUsername.get(username) ?? 0) >= this.cfg.perUsername;
    const ipFull = this.byIp.count(ip) + (this.pendingIp.get(ip) ?? 0) >= this.cfg.perIp;
    if (userFull || ipFull) {
      const recorded = Math.max(this.byUsername.retryAfterSeconds(username), this.byIp.retryAfterSeconds(ip));
      return { limited: true, retryAfterSeconds: Math.max(1, recorded) };
    }
    bump(this.pendingUsername, username, 1);
    bump(this.pendingIp, ip, 1);
    let settled = false;
    const settle = (record: boolean): void => {
      if (settled) return;
      settled = true;
      bump(this.pendingUsername, username, -1);
      bump(this.pendingIp, ip, -1);
      if (record) {
        this.byUsername.add(username);
        this.byIp.add(ip);
      }
    };
    return { limited: false, ticket: { fail: () => settle(true), release: () => settle(false) } };
  }
}

function bump(map: Map<string, number>, key: string, delta: number): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}
