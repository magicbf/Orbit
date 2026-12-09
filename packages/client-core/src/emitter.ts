export class Emitter<E extends object> {
  private readonly handlers = new Map<keyof E, ((e: never) => void)[]>();

  on<K extends keyof E>(name: K, fn: (e: E[K]) => void): () => void {
    const list = this.handlers.get(name) ?? [];
    this.handlers.set(name, [...list, fn as (e: never) => void]);
    return () => {
      const cur = this.handlers.get(name);
      if (cur) {
        this.handlers.set(
          name,
          cur.filter((h) => h !== (fn as (e: never) => void)),
        );
      }
    };
  }

  emit<K extends keyof E>(name: K, e: E[K]): void {
    // Copy-on-write lists: unsubscribing during emit does not disturb this iteration.
    const list = this.handlers.get(name);
    if (!list) return;
    for (const fn of list) {
      try {
        (fn as (e: E[K]) => void)(e);
      } catch {
        // A faulty handler must not affect the others or the emitter's caller.
      }
    }
  }
}
