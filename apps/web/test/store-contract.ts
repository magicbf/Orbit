import type { Store, StoreOp } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';

/** UTF-16 code-unit order: the order `MemoryStore` sorts in and IndexedDB compares string keys in. */
function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The `Store` contract of `@orbit/client-core` (`get`, `list(prefix)` ascending, atomic `batch`), registered as one
 * suite per implementation, so every adapter is held to the same behaviour as `MemoryStore`.
 */
export function runStoreContract(name: string, make: () => Promise<Store>): void {
  describe(`Store contract: ${name}`, () => {
    it('get of a missing key is undefined', async () => {
      const store = await make();
      expect(await store.get('nothing/here')).toBeUndefined();
    });

    it('put then get', async () => {
      const store = await make();
      await store.batch([{ type: 'put', key: 'a', value: '{"x":1}' }]);
      expect(await store.get('a')).toBe('{"x":1}');
      await store.batch([{ type: 'put', key: 'a', value: 'second' }]);
      expect(await store.get('a')).toBe('second');
    });

    it('list returns only the prefix in ascending order', async () => {
      const store = await make();
      const inside = [
        'p/', // equal to the prefix
        'p/b',
        'p/a',
        'p/a/1',
        'p/Z',
        'p/é',
        'p/日本',
        'p/\u{1F600}', // a surrogate pair: sorts by its code units (0xD83D...), below U+E000..U+FFFF
        'p/\uE000',
        'p/\uFFFF', // the upper bound of the key range itself
        'p/\uFFFF\uFFFFz', // beyond it, still inside the prefix
      ];
      const outside = ['p', 'p.', 'p0', 'o/a', 'q/a', 'P/a', '', 'pp/'];
      await store.batch([...inside, ...outside].map((key, i): StoreOp => ({ type: 'put', key, value: `v${i}:${key}` })));

      const listed = await store.list('p/');
      const expected = [...inside].sort(codeUnitOrder);
      expect(listed.map((e) => e.key)).toEqual(expected);
      for (const e of listed) expect(e.value).toMatch(new RegExp(`^v\\d+:`));
      for (const e of listed) expect(e.value.slice(e.value.indexOf(':') + 1)).toBe(e.key);

      expect((await store.list('p/a')).map((e) => e.key)).toEqual(['p/a', 'p/a/1']);
      expect(await store.list('none/')).toEqual([]);
    });

    it("list('') returns everything", async () => {
      const store = await make();
      const keys = ['b', 'a', '', 'é', '\uFFFF', '\uFFFF\uFFFF', 'a/b'];
      await store.batch(keys.map((key): StoreOp => ({ type: 'put', key, value: `=${key}` })));
      const listed = await store.list('');
      expect(listed.map((e) => e.key)).toEqual([...keys].sort(codeUnitOrder));
      expect(listed.map((e) => e.value)).toEqual([...keys].sort(codeUnitOrder).map((k) => `=${k}`));
    });

    it('batch applies puts and dels together', async () => {
      const store = await make();
      await store.batch([
        { type: 'put', key: 'k/1', value: 'one' },
        { type: 'put', key: 'k/2', value: 'two' },
      ]);
      await store.batch([
        { type: 'del', key: 'k/1' },
        { type: 'put', key: 'k/3', value: 'three' },
        { type: 'put', key: 'k/2', value: 'two!' },
        { type: 'del', key: 'k/missing' },
      ]);
      expect(await store.list('k/')).toEqual([
        { key: 'k/2', value: 'two!' },
        { key: 'k/3', value: 'three' },
      ]);
      // Ops apply in order: a put after a del of the same key wins, and the reverse.
      await store.batch([
        { type: 'del', key: 'k/4' },
        { type: 'put', key: 'k/4', value: 'four' },
        { type: 'put', key: 'k/3', value: 'gone soon' },
        { type: 'del', key: 'k/3' },
      ]);
      expect(await store.get('k/4')).toBe('four');
      expect(await store.get('k/3')).toBeUndefined();
    });

    it('a batch with a failing op leaves nothing', async () => {
      const store = await make();
      await store.batch([{ type: 'put', key: 'keep', value: 'kept' }]);
      const bad = { type: 'put', key: 42, value: 'x' } as unknown as StoreOp;
      await expect(
        store.batch([{ type: 'put', key: 'new', value: 'n' }, { type: 'del', key: 'keep' }, bad]),
      ).rejects.toThrow();
      expect(await store.get('new')).toBeUndefined();
      expect(await store.get('keep')).toBe('kept');
      expect(await store.list('')).toEqual([{ key: 'keep', value: 'kept' }]);
    });

    it('concurrent batches are each atomic', async () => {
      const store = await make();
      const keys = ['c/1', 'c/2', 'c/3', 'c/4', 'c/5'];
      const writers = Array.from({ length: 8 }, (_, w) =>
        store.batch(keys.map((key): StoreOp => ({ type: 'put', key, value: `writer-${w}` }))),
      );
      // Readers running alongside see each batch whole or not at all.
      const readers = Array.from({ length: 8 }, async () => {
        const seen = await store.list('c/');
        expect(seen.length === 0 || seen.length === keys.length).toBe(true);
        expect(new Set(seen.map((e) => e.value)).size).toBeLessThanOrEqual(1);
      });
      await Promise.all([...writers, ...readers]);
      const final = await store.list('c/');
      expect(final.map((e) => e.key)).toEqual(keys);
      expect(new Set(final.map((e) => e.value)).size).toBe(1);
    });

    it('values with unicode, quotes and 100 KB round-trip', async () => {
      const store = await make();
      const unicode = 'héllo 日本語 \u{1F680} \u0000 \uFFFD \uFFFF'; // NUL, the replacement character and a noncharacter
      const quotes = `"double" 'single' \`back\` \\ {"json":"in \\"json\\""}`;
      const big = 'x'.repeat(76 * 1024) + '\u{1F30C}'.repeat(12 * 1024); // 100 Ki UTF-16 code units
      expect(big.length).toBe(100 * 1024);
      await store.batch([
        { type: 'put', key: 'u', value: unicode },
        { type: 'put', key: 'q', value: quotes },
        { type: 'put', key: 'big', value: big },
        { type: 'put', key: 'empty', value: '' },
      ]);
      expect(await store.get('u')).toBe(unicode);
      expect(await store.get('q')).toBe(quotes);
      expect(await store.get('big')).toBe(big);
      expect(await store.get('empty')).toBe('');
    });
  });
}
