import type { Api } from './api';
import type { Emitter } from './emitter';
import type { PhotoDownloads } from './photos';
import type { SerialQueue } from './serial-queue';
import type { ClientEvents, Clock, Store, Transport } from './types';

/** What every internal module of the client receives. */
export interface Core {
  store: Store;
  /** The raw transport, for the WebSocket; HTTP calls go through `api`. */
  transport: Transport;
  api: Api;
  clock: Clock;
  events: Emitter<ClientEvents>;
  queue: SerialQueue;
  /** Background downloads of incoming photos. */
  photos: PhotoDownloads;
  /** Set by the client: the backup became dirty; it schedules the debounced upload while running. */
  backupChanged?: () => void;
  /** Whether the debounce timer of the backup upload is pending (tests count clock timers). */
  backupTimerArmed?: () => boolean;
}
