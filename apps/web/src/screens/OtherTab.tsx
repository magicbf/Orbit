import type { JSX } from 'react';
import { Button } from '../ui/Button';
import { StateScreen } from './StateScreen';

/** Another tab drives the account (spec §4.2), or the server reported this device connected elsewhere. */
export function OtherTab({ onUseHere }: { onUseHere: () => void }): JSX.Element {
  return (
    <StateScreen title="Orbit is open in another tab">
      <p>
        Orbit runs in one tab at a time, so your messages stay in order. This tab takes over by itself when the other one
        closes.
      </p>
      <div className="state-screen__actions">
        <Button variant="primary" onClick={onUseHere}>
          Use Orbit here
        </Button>
      </div>
      <p className="state-screen__note">The other tab stops and shows this message instead.</p>
    </StateScreen>
  );
}
