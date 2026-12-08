/** Deterministic clock for tests. Starts at a fixed instant and moves only when told to. */
export class FakeClock {
  private t = 1_800_000_000_000;

  now(): number {
    return this.t;
  }

  advance(ms: number): void {
    this.t += ms;
  }
}
