import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from '@orbit/crypto';
import { BusyError, HasherUnavailableError, createInlineHasher, createPoolHasher } from '../src/hasher';

const MIB = 1024 * 1024;

type Pool = ReturnType<typeof createPoolHasher>;
const pools: Pool[] = [];
function pool(opts: Parameters<typeof createPoolHasher>[0]): Pool {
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
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      ticks += 1;
    }, 10);
    try {
      await Promise.all(
        [1, 2, 3, 4].map((i) => p.hash(new Uint8Array(32).fill(i), salt, 3, 64 * MIB)),
      );
      // A blocked loop never ticks, so the final gap (last tick to now) must count too.
      maxGap = Math.max(maxGap, performance.now() - last);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(20);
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
    // A crash is "unavailable" (503 busy), not an unexpected error (500 internal).
    await expect(running).rejects.toBeInstanceOf(HasherUnavailableError);
    // The queued job runs on the replacement worker.
    expect((await queued).length).toBe(32);
    expect((await p.hash(randomBytes(32), salt, 1, 8 * MIB)).length).toBe(32);
  });

  it('gives up on workers that cannot start instead of respawning forever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orbit-hasher-'));
    const log = join(dir, 'spawns');
    writeFileSync(log, '');
    process.env.ORBIT_TEST_SPAWN_LOG = log;
    try {
      const p = pool({
        workers: 1,
        queueMax: 4,
        workerUrl: new URL('./helpers/failing-worker.mjs', import.meta.url),
      });
      const args = [new Uint8Array(32), new Uint8Array(16), 1, 8 * MIB] as const;
      // Jobs queued while the slot is still dying all reject, never hang.
      const early = [p.hash(...args), p.hash(...args)].map((j) => j.then(() => null, (e: unknown) => e));
      for (const e of await Promise.all(early)) expect(e).toBeInstanceOf(HasherUnavailableError);
      await vi.waitFor(() => expect(readFileSync(log, 'utf8').length).toBe(3));
      // Once given up on, no more spawns, and hash() fails immediately with a clear error.
      await new Promise((r) => setTimeout(r, 300));
      expect(readFileSync(log, 'utf8').length).toBe(3);
      await expect(p.hash(...args)).rejects.toThrow('hashing workers failed to start');
      await expect(p.hash(...args)).rejects.toBeInstanceOf(HasherUnavailableError);
    } finally {
      delete process.env.ORBIT_TEST_SPAWN_LOG;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('close() terminates the workers and later hash calls reject', async () => {
    const p = pool({ workers: 2, queueMax: 2 });
    await p.hash(randomBytes(32), randomBytes(16), 1, 8 * MIB);
    await p.close();
    await expect(p.hash(randomBytes(32), randomBytes(16), 1, 8 * MIB)).rejects.toThrow();
  });
});
