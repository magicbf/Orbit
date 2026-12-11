import type { Store, StoreOp } from './types';

export class MemoryStore implements Store {
  private readonly map = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.map.get(key);
  }

  async list(prefix: string): Promise<{ key: string; value: string }[]> {
    const out: { key: string; value: string }[] = [];
    for (const [key, value] of this.map) if (key.startsWith(prefix)) out.push({ key, value });
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  async batch(ops: StoreOp[]): Promise<void> {
    for (const op of ops) {
      const o = op as { type?: unknown; key?: unknown; value?: unknown };
      if (typeof o.key !== 'string') throw new TypeError('invalid store op');
      if (o.type === 'put') {
        if (typeof o.value !== 'string') throw new TypeError('invalid store op');
      } else if (o.type !== 'del') {
        throw new TypeError('invalid store op');
      }
    }
    for (const op of ops) {
      if (op.type === 'put') this.map.set(op.key, op.value);
      else this.map.delete(op.key);
    }
  }
}
