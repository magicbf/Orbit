import type { JSX } from 'react';
import { Link } from 'react-router';
import { buttonClass } from '../ui/Button';
import { StateScreen } from './StateScreen';

export function NotFound(): JSX.Element {
  return (
    <StateScreen title="Page not found">
      <p>There's nothing at this address.</p>
      <div className="state-screen__actions">
        <Link to="/" className={buttonClass({ variant: 'primary' })}>
          Back to Orbit
        </Link>
      </div>
    </StateScreen>
  );
}
