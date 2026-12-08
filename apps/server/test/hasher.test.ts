import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from '@orbit/crypto';
import { BusyError, createInlineHasher, createPoolHasher } from '../src/hasher';

const MIB = 1024 * 1024;

type Pool = ReturnType<typeof createPoolHasher>;
const pools: Pool[] = [];
function pool(opts: { workers: number; queueMax: number }): Pool {
  const p = createPoolHasher(opts);
  pools.push(p);
  return p;
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

describe('pool hasher', () => {
  it('returns the same 32 bytes as the inline hasher', async () => {
    const secret = randomBytes(32);
    const salt = randomBytes(16);
    const expected = await createInlineHasher().hash(secret, salt, 1, 8 * MIB);
    const got = await pool({ workers: 2, queueMax: 4 }).hash(secret, salt, 1, 8 * MIB);
    expect(got.length).toBe(32);
    expect(got).toEqual(expected);
  });

  it('does not consume or alias the caller secret', async () => {
    const secret = randomBytes(32);
    const copy = secret.slice();
    await pool({ workers: 1, queueMax: 1 }).hash(secret, randomBytes(16), 1, 8 * MIB);
    expect(secret).toEqual(copy);
  });

  it('rejects with BusyError when workers and queue are full', async () => {
    const p = pool({ workers: 1, queueMax: 1 });
    const salt = randomBytes(16);
    const jobs = [1, 2, 3].map((i) =>
      p.hash(new Uint8Array(32).fill(i), salt, 2, 64 * MIB).then(
        () => 'ok' as const,
        (e: unknown) => (e instanceof BusyError ? ('busy' as const) : ('other' as const)),
      ),
    );
    const results = await Promise.all(jobs);
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(results[2]).toBe('busy');
    expect(results.filter((r) => r === 'other')).toHaveLength(0);
  });

  it('keeps the event loop responsive while hashing', async () => {
    const p = pool({ workers: 2, queueMax: 4 });
    const salt = randomBytes(16);
    let last = performance.now();
    let maxGap = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 10);
    try {
      await Promise.all(
        [1, 2, 3, 4].map((i) => p.hash(new Uint8Array(32).fill(i), salt, 3, 64 * MIB)),
      );
    } finally {
      clearInterval(timer);
    }
    expect(maxGap).toBeLessThan(500);
  });

  it('rejects a job the worker fails on without hanging, and stays usable', async () => {
    const p = pool({ workers: 1, queueMax: 2 });
    const salt = randomBytes(16);
    // A zero-length salt makes libsodium throw inside the worker; invalid params must reject, not hang.
    await expect(p.hash(randomBytes(32), new Uint8Array(0), 1, 8 * MIB)).rejects.toThrow();
    // The pool still works afterwards.
    const ok = await p.hash(randomBytes(32), salt, 1, 8 * MIB);
    expect(ok.length).toBe(32);
  });

  it('rejects the running job when its worker dies, and keeps its size', async () => {
    const p = pool({ workers: 1, queueMax: 2 });
    const salt = randomBytes(16);
    const running = p.hash(randomBytes(32), salt, 3, 64 * MIB);
    const queued = p.hash(randomBytes(32), salt, 1, 8 * MIB);
    p.killWorkersForTest();
    await expect(running).rejects.toThrow();
    // The queued job runs on the replacement worker.
    expect((await queued).length).toBe(32);
    expect((await p.hash(randomBytes(32), salt, 1, 8 * MIB)).length).toBe(32);
  });

  it('close() terminates the workers and later hash calls reject', async () => {
    const p = pool({ workers: 2, queueMax: 2 });
    await p.hash(randomBytes(32), randomBytes(16), 1, 8 * MIB);
    await p.close();
    await expect(p.hash(randomBytes(32), randomBytes(16), 1, 8 * MIB)).rejects.toThrow();
  });
});
