import { MemoryStore } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';

describe('LastReadStore', () => {
  it('the LastReadStore over a Store uses keys web/lastread/<username>', async () => {
    const store = new MemoryStore();
    const lastRead = createLastReadStore(store);
    expect(await lastRead.get('bob')).toBeUndefined();
    await lastRead.set('bob', '000001796904000000-m1');
    await lastRead.set('carol', '000001796904000005-m9');
    expect(await lastRead.get('bob')).toBe('000001796904000000-m1');
    expect(await lastRead.get('carol')).toBe('000001796904000005-m9');
    expect((await store.list('web/lastread/')).map((e) => e.key)).toEqual(['web/lastread/bob', 'web/lastread/carol']);
    // Values are JSON strings, like every other value in the store.
    expect(await store.get('web/lastread/bob')).toBe(JSON.stringify('000001796904000000-m1'));
    // Nothing else is written.
    expect((await store.list('')).length).toBe(2);
  });

  it('a damaged value reads as never read', async () => {
    const store = new MemoryStore();
    await store.batch([
      { type: 'put', key: 'web/lastread/bob', value: '{not json' },
      { type: 'put', key: 'web/lastread/carol', value: '42' },
    ]);
    const lastRead = createLastReadStore(store);
    expect(await lastRead.get('bob')).toBeUndefined();
    expect(await lastRead.get('carol')).toBeUndefined();
  });
});
