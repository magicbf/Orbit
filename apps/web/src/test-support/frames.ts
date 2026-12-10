/** A hand-driven animation-frame scheduler for tests: `run()` plays the frame, `pending` counts the queued callbacks. */
export interface ManualFrames {
  schedule(fn: () => void): void;
  run(): void;
  readonly pending: number;
}

export function manualFrames(): ManualFrames {
  let queue: (() => void)[] = [];
  return {
    schedule(fn) {
      queue.push(fn);
    },
    run() {
      const due = queue;
      queue = [];
      for (const fn of due) fn();
    },
    get pending() {
      return queue.length;
    },
  };
}

/** A hand-driven timer for tests: `setTimer` records the delay, `run()` fires every pending timer once. */
export interface ManualTimers {
  setTimer(fn: () => void, ms: number): () => void;
  run(): void;
  /** Every delay asked for, in order. */
  readonly delays: number[];
  readonly pending: number;
}

export function manualTimers(): ManualTimers {
  let queue: { fn: () => void }[] = [];
  const delays: number[] = [];
  return {
    setTimer(fn, ms) {
      const entry = { fn };
      queue.push(entry);
      delays.push(ms);
      return () => {
        queue = queue.filter((e) => e !== entry);
      };
    },
    run() {
      const due = queue;
      queue = [];
      for (const e of due) e.fn();
    },
    delays,
    get pending() {
      return queue.length;
    },
  };
}
