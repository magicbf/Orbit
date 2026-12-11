import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../src/index';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('SerialQueue', () => {
  it('never overlaps jobs and returns results in call order', async () => {
    const q = new SerialQueue();
    let active = 0;
    let max = 0;
    const order: number[] = [];
    const ps = Array.from({ length: 50 }, (_, i) =>
      q.run(async () => {
        active += 1;
        max = Math.max(max, active);
        await tick();
        active -= 1;
        order.push(i);
        return i;
      }),
    );
    const results = await Promise.all(ps);
    expect(max).toBe(1);
    expect(results).toEqual(Array.from({ length: 50 }, (_, i) => i));
    expect(order).toEqual(results);
  });

  it('a rejecting job rejects its own promise only', async () => {
    const q = new SerialQueue();
    const bad = q.run(async () => {
      throw new Error('x');
    });
    const good = q.run(async () => 'ok');
    await expect(bad).rejects.toThrow('x');
    await expect(good).resolves.toBe('ok');
  });

  it('a synchronously throwing job rejects its own promise only', async () => {
    const q = new SerialQueue();
    const bad = q.run(() => {
      throw new Error('sync');
    });
    const good = q.run(async () => 1);
    await expect(bad).rejects.toThrow('sync');
    await expect(good).resolves.toBe(1);
  });

  it('idle resolves after the last job', async () => {
    const q = new SerialQueue();
    let done = 0;
    for (let i = 0; i < 5; i++) {
      void q
        .run(async () => {
          await tick();
          done += 1;
        })
        .catch(() => undefined);
    }
    await q.idle();
    expect(done).toBe(5);
  });

  it('idle resolves on an empty queue and after a rejected job', async () => {
    const q = new SerialQueue();
    await q.idle();
    const p = q.run(async () => {
      throw new Error('x');
    });
    p.catch(() => undefined);
    await expect(q.idle()).resolves.toBeUndefined();
  });
});
