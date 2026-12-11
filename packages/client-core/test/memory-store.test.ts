import { describe, expect, it } from 'vitest';
import { MemoryStore, type StoreOp } from '../src/index';

describe('MemoryStore', () => {
  it('returns undefined for a missing key', async () => {
    expect(await new MemoryStore().get('nope')).toBeUndefined();
  });

  it('lists by prefix in ascending key order', async () => {
    const s = new MemoryStore();
    await s.batch([
      { type: 'put', key: 'a/c', value: '3' },
      { type: 'put', key: 'a', value: '0' },
      { type: 'put', key: 'ab/x', value: 'x' },
      { type: 'put', key: 'a/a', value: '1' },
      { type: 'put', key: 'a/b', value: '2' },
    ]);
    expect(await s.list('a/')).toEqual([
      { key: 'a/a', value: '1' },
      { key: 'a/b', value: '2' },
      { key: 'a/c', value: '3' },
    ]);
  });

  it('applies put then del of the same key in order', async () => {
    const s = new MemoryStore();
    await s.batch([
      { type: 'put', key: 'k', value: 'v' },
      { type: 'del', key: 'k' },
    ]);
    expect(await s.get('k')).toBeUndefined();
    await s.batch([
      { type: 'del', key: 'k' },
      { type: 'put', key: 'k', value: 'w' },
    ]);
    expect(await s.get('k')).toBe('w');
  });

  it('rejects a malformed batch and applies nothing', async () => {
    const s = new MemoryStore();
    await s.batch([{ type: 'put', key: 'keep', value: '1' }]);
    const bad = [
      { type: 'put', key: 'new', value: '2' },
      { type: 'del', key: 'keep' },
      { type: 'put', key: 'k' },
    ] as unknown as StoreOp[];
    await expect(s.batch(bad)).rejects.toThrow();
    expect(await s.get('new')).toBeUndefined();
    expect(await s.get('keep')).toBe('1');
  });

  it('rejects an unknown op type', async () => {
    const s = new MemoryStore();
    await expect(s.batch([{ type: 'nope', key: 'k' }] as unknown as StoreOp[])).rejects.toThrow();
  });

  it('resolves an empty batch', async () => {
    await expect(new MemoryStore().batch([])).resolves.toBeUndefined();
  });
});
