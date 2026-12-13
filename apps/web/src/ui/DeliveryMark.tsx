import type { JSX } from 'react';
import { IconAlert, IconCheck, IconClock } from './icons';

export type Delivery = 'queued' | 'sent' | 'read' | 'failed';

/**
 * The delivery state of an own message: a clock while it waits, one tick once the server has it, two ticks once the
 * contact read it, a red mark when it failed. Decorative except "Read", which carries its own label.
 */
export function DeliveryMark({ status }: { status: Delivery }): JSX.Element {
  if (status === 'read') {
    return (
      <span className="mark mark--read" data-mark="read" role="img" aria-label="Read">
        <IconCheck size={14} />
        <IconCheck size={14} />
      </span>
    );
  }
  return (
    <span className={`mark mark--${status}`} data-mark={status} aria-hidden="true">
      {status === 'queued' ? <IconClock size={14} /> : status === 'sent' ? <IconCheck size={14} /> : <IconAlert size={14} />}
    </span>
  );
}
