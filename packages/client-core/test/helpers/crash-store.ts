import { MemoryStore } from '../../src/memory-store';
import type { Store, StoreOp } from '../../src/types';

interface Rule {
  match: (ops: StoreOp[]) => boolean;
  after: boolean;
  remaining: number;
}

/** A store that can be told to fail a batch, before or after writing it, to simulate a crash. */
export class CrashStore implements Store {
  /** Every batch that was attempted, in order (including failed ones). */
  readonly batches: StoreOp[][] = [];
  private readonly rules: Rule[] = [];

  constructor(private readonly inner: Store = new MemoryStore()) {}

  get(key: string): Promise<string | undefined> {
    return this.inner.get(key);
  }

  list(prefix: string): Promise<{ key: string; value: string }[]> {
    return this.inner.list(prefix);
  }

  /** The next `times` (default 1) matching batches reject with `Error('crash')` and write nothing. */
  failBatch(match: (ops: StoreOp[]) => boolean, times = 1): void {
    this.rules.push({ match, after: false, remaining: times });
  }

  /** The next matching batch is written, then rejects with `Error('crash')`. */
  failAfterBatch(match: (ops: StoreOp[]) => boolean): void {
    this.rules.push({ match, after: true, remaining: 1 });
  }

  async batch(ops: StoreOp[]): Promise<void> {
    this.batches.push(ops);
    const rule = this.rules.find((r) => r.remaining > 0 && r.match(ops));
    if (rule !== undefined) rule.remaining -= 1;
    if (rule !== undefined && !rule.after) throw new Error('crash');
    await this.inner.batch(ops);
    if (rule !== undefined) throw new Error('crash');
  }

  /** Writes one record straight to the inner store: not a batch of the log and never a crash point. */
  seed(key: string, value: string): Promise<void> {
    return this.inner.batch([{ type: 'put', key, value }]);
  }

  /** The whole content, key to value. */
  async snapshot(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const { key, value } of await this.inner.list('')) out[key] = value;
    return out;
  }
}
