import type { Clock } from '../../src/types';

interface Timer {
  at: number;
  seq: number;
  fn: () => void;
}

/** A clock that moves only when `advance` is called. */
export class FakeClock implements Clock {
  private t: number;
  private seq = 0;
  private readonly timers = new Set<Timer>();

  constructor(start = 1_800_000_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): () => void {
    const timer: Timer = { at: this.t + Math.max(0, ms), seq: this.seq++, fn };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  }

  /**
   * Moves time forward by `ms`, firing every due timer in order (timers scheduled by a firing
   * timer included, when they fall inside the window). `now()` reads the timer's own time while
   * it fires. After each timer the real event loop gets a macrotask turn, so promise chains and
   * I/O started by the callback settle before the next one fires.
   */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      let next: Timer | undefined;
      for (const timer of this.timers) {
        if (timer.at > target) continue;
        if (next === undefined || timer.at < next.at || (timer.at === next.at && timer.seq < next.seq)) {
          next = timer;
        }
      }
      if (next === undefined) break;
      this.timers.delete(next);
      this.t = Math.max(this.t, next.at);
      next.fn();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    this.t = target;
  }

  pendingTimers(): number {
    return this.timers.size;
  }
}
