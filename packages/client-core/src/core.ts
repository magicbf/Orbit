import type { Api } from './api';
import type { Emitter } from './emitter';
import type { SerialQueue } from './serial-queue';
import type { ClientEvents, Clock, Store } from './types';

/** What every internal module of the client receives. */
export interface Core {
  store: Store;
  api: Api;
  clock: Clock;
  events: Emitter<ClientEvents>;
  queue: SerialQueue;
}
