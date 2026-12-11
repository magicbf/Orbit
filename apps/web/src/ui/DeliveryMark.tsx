import type { JSX } from 'react';
import { IconAlert, IconCheck, IconClock } from './icons';

export type Delivery = 'queued' | 'sent' | 'failed';

/**
 * The delivery state of an own message: a clock while it waits, one tick once the server has it, a red mark when it
 * failed. Decorative: the bubble's accessible name says the state in words.
 */
export function DeliveryMark({ status }: { status: Delivery }): JSX.Element {
  return (
    <span className={`mark mark--${status}`} data-mark={status} aria-hidden="true">
      {status === 'queued' ? <IconClock size={14} /> : status === 'sent' ? <IconCheck size={14} /> : <IconAlert size={14} />}
    </span>
  );
}
