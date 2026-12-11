import type { JSX } from 'react';
import { fingerprint } from '../app/fingerprint';

/**
 * A key's fingerprint (five groups of eight hex characters) under a label. Only the fingerprint is ever shown, never
 * the key itself. The groups are one text run with single spaces, so a screen reader reads them group by group.
 */
export function Fingerprint({ label, identityKey }: { label: string; identityKey: string }): JSX.Element {
  return (
    <div className="fp">
      <p className="fp__label">{label}</p>
      <code className="fp__value">{fingerprint(identityKey)}</code>
    </div>
  );
}
