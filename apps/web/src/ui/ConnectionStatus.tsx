import { OrbitError } from '@orbit/client-core';
import type { JSX } from 'react';
import { describeError } from '../app/errors';
import { useSessionState } from '../app/hooks';
import { Pill } from './Pill';

/**
 * The connection pill ("Connecting…", "Offline, will retry"; nothing while online) and the reason a refused start gave,
 * under it. The region exists always, so a change is announced. Used by the chat list and the conversation header.
 */
export function ConnectionStatus({ className }: { className?: string }): JSX.Element {
  const { connection, startError } = useSessionState();
  const text = connection === 'connecting' && startError === undefined ? 'Connecting…' : 'Offline, will retry';
  const show = connection !== 'online' || startError !== undefined;
  return (
    <div className={className === undefined ? 'conn-status' : `conn-status ${className}`} role="status">
      {show ? (
        <>
          <Pill>{text}</Pill>
          {startError === undefined ? null : <p className="conn-status__note">{describeError(new OrbitError(startError))}</p>}
        </>
      ) : null}
    </div>
  );
}
