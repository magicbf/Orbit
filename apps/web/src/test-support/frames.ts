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
