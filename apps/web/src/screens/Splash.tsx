import type { JSX } from 'react';
import { Logo } from '../ui/brand/Logo';

/** Shown while the app boots: the mark, gently pulsing when motion is allowed. */
export function Splash(): JSX.Element {
  return (
    <main className="splash safe-all">
      <div className="splash__mark">
        <Logo variant="mark" size={112} label="" />
      </div>
      <p className="sr-only" role="status">
        Opening Orbit…
      </p>
    </main>
  );
}
