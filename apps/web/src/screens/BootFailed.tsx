import type { JSX } from 'react';
import { Button } from '../ui/Button';
import { StateScreen } from './StateScreen';

/** Orbit could not start; no client was started. `unsupported`: the browser lacks Web Locks (no retry helps). */
export function BootFailed({ reason, onRetry }: { reason: 'unsupported' | 'error'; onRetry: () => void }): JSX.Element {
  if (reason === 'unsupported') {
    return (
      <StateScreen title="This browser can't run Orbit">
        <p>
          Orbit needs Web Locks to make sure only one tab uses your account at a time, and this browser doesn't offer
          them. Use a current version of Chrome, Edge, Firefox or Safari.
        </p>
      </StateScreen>
    );
  }
  return (
    <StateScreen title="Orbit couldn't start">
      <p>Something went wrong while opening Orbit's storage in this browser. Nothing was changed.</p>
      <div className="state-screen__actions">
        <Button variant="primary" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </StateScreen>
  );
}
