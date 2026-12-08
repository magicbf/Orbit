import { Worker } from 'node:worker_threads';
import { argon2id, type Bytes } from '@orbit/crypto';

const HASH_LEN = 32;

export interface PasswordHasher {
  /** Argon2id (v1.3) with a 32-byte output. */
  hash(secret: Bytes, salt16: Bytes, opsLimit: number, memLimitBytes: number): Promise<Bytes>;
}

export class BusyError extends Error {
  constructor() {
    super('hasher busy');
    this.name = 'BusyError';
  }
}

/**
 * No worker can run the job: every hashing worker failed to start and the pool has given up on
 * them, or the worker running the job crashed or exited. Answered as `503 busy`; the raw worker
 * error is not carried along.
 */
export class HasherUnavailableError extends Error {
  constructor(message = 'hashing workers failed to start') {
    super(message);
    this.name = 'HasherUnavailableError';
  }
}

/** Hashes on the calling thread. For tests only: Argon2id blocks the event loop. */
export function createInlineHasher(): PasswordHasher {
  return {
    hash: (secret, salt16, opsLimit, memLimitBytes) => {
      try {
        return Promise.resolve(argon2id(secret, salt16, opsLimit, memLimitBytes, HASH_LEN));
      } catch (e) {
        return Promise.reject(e);
      }
    },
  };
}

function copy(b: Bytes): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(b.length);
  out.set(b);
  return out;
}

interface Job {
  id: number;
  secret: Uint8Array<ArrayBuffer>;
  salt: Uint8Array<ArrayBuffer>;
  opsLimit: number;
  memLimitBytes: number;
  resolve(out: Bytes): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker;
  job: Job | null;
  /** Deaths in a row without the worker ever answering. */
  failures: number;
  /** Given up on: the worker keeps dying before it can answer. */
  dead: boolean;
}

/** A slot is given up on after this many consecutive deaths without a reply. */
const MAX_START_FAILURES = 3;

export interface PoolHasher extends PasswordHasher {
  close(): Promise<void>;
  /** Terminates every worker abruptly, as a crash would. For tests only. */
  killWorkersForTest(): void;
}

export function createPoolHasher(opts: {
  workers: number;
  queueMax: number;
  /** Worker entry override, only for tests that need a worker that cannot start. */
  workerUrl?: URL;
}): PoolHasher {
  const workerUrl = opts.workerUrl ?? new URL('./hasher-worker.mjs', import.meta.url);
  const startFailure = (): Error => new HasherUnavailableError();
  const queue: Job[] = [];
  let closed = false;
  let nextId = 0;

  const spawn = (): Slot => {
    const slot: Slot = { worker: new Worker(workerUrl), job: null, failures: 0, dead: false };
    attach(slot);
    return slot;
  };

  const attach = (slot: Slot): void => {
    const worker = slot.worker;
    worker.on('message', (msg: { id: number; out?: Uint8Array; error?: string }) => {
      if (slot.worker !== worker) return;
      slot.failures = 0;
      const job = slot.job;
      if (job === null || job.id !== msg.id) return;
      slot.job = null;
      if (msg.out !== undefined) job.resolve(new Uint8Array(msg.out));
      else job.reject(new Error(msg.error ?? 'hash failed'));
      pump();
    });
    const died = (): void => {
      if (slot.worker !== worker || closed) return;
      const job = slot.job;
      slot.job = null;
      slot.failures += 1;
      if (slot.failures >= MAX_START_FAILURES) {
        slot.dead = true;
        job?.reject(startFailure());
        if (slots.every((s) => s.dead)) rejectQueued();
        return;
      }
      job?.reject(new HasherUnavailableError('hash worker stopped'));
      slot.worker = new Worker(workerUrl);
      attach(slot);
      pump();
    };
    worker.on('error', died);
    worker.on('exit', died);
  };

  const slots: Slot[] = Array.from({ length: opts.workers }, spawn);

  const rejectQueued = (): void => {
    for (const job of queue.splice(0)) job.reject(startFailure());
  };

  const dispatch = (slot: Slot, job: Job): void => {
    slot.job = job;
    slot.worker.postMessage(
      {
        id: job.id,
        secret: job.secret,
        salt: job.salt,
        opsLimit: job.opsLimit,
        memLimitBytes: job.memLimitBytes,
      },
      [job.secret.buffer, job.salt.buffer],
    );
  };

  const pump = (): void => {
    for (const slot of slots) {
      if (closed) return;
      if (slot.dead || slot.job !== null) continue;
      const job = queue.shift();
      if (job === undefined) return;
      dispatch(slot, job);
    }
  };

  return {
    hash(secret, salt16, opsLimit, memLimitBytes) {
      if (closed) return Promise.reject(new Error('hasher closed'));
      if (slots.every((s) => s.dead)) return Promise.reject(startFailure());
      return new Promise<Bytes>((resolve, reject) => {
        const idle = slots.find((s) => !s.dead && s.job === null);
        if (idle === undefined && queue.length >= opts.queueMax) {
          reject(new BusyError());
          return;
        }
        // Copies: the buffers are transferred to the worker, the caller's stay intact.
        const job: Job = {
          id: nextId++,
          secret: copy(secret),
          salt: copy(salt16),
          opsLimit,
          memLimitBytes,
          resolve,
          reject,
        };
        if (idle !== undefined) dispatch(idle, job);
        else queue.push(job);
      });
    },

    async close() {
      if (closed) return;
      closed = true;
      const err = new Error('hasher closed');
      for (const job of queue.splice(0)) job.reject(err);
      for (const slot of slots) {
        slot.job?.reject(err);
        slot.job = null;
      }
      await Promise.all(slots.map((s) => s.worker.terminate()));
    },

    killWorkersForTest() {
      for (const slot of slots) void slot.worker.terminate();
    },
  };
}
