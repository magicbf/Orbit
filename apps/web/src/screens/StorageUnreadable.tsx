import { useState, type JSX } from 'react';
import type { StorageUnreadableReason } from '../storage/errors';
import { EraseDialog } from '../ui/EraseDialog';
import { StateScreen } from './StateScreen';

const WHY: Record<StorageUnreadableReason, string> = {
  missing_key:
    "The encryption key that protects Orbit's data in this browser is missing, so the data can't be read. This can happen when site data was only partly cleared.",
  decrypt_failed: "Some of Orbit's data in this browser could not be decrypted. It may have been damaged or changed outside Orbit.",
  unavailable: "This browser isn't letting Orbit use its storage. Private browsing or a site-data setting can cause this.",
};

/**
 * The stored data cannot be read (spec §4.3): the app says what happened and offers to erase this browser and nothing
 * else (never a fresh account over unreadable data). Storage that is merely unavailable can also be tried again.
 */
export function StorageUnreadable({
  reason,
  onErase,
  onRetry,
}: {
  reason: StorageUnreadableReason;
  onErase: () => Promise<void>;
  onRetry?: () => void;
}): JSX.Element {
  const [erasing, setErasing] = useState(false);
  return (
    <StateScreen title="Orbit can't read its data in this browser">
      <p>{WHY[reason]}</p>
      <p>Orbit won't start over on top of data it can't read. To use Orbit in this browser again, erase it.</p>
      <div className="state-screen__actions">
        {reason === 'unavailable' && onRetry !== undefined ? (
          <button type="button" className="button" onClick={onRetry}>
            Try again
          </button>
        ) : null}
        <button type="button" className="button button--danger" onClick={() => setErasing(true)}>
          Erase this browser…
        </button>
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={onErase} />
    </StateScreen>
  );
}
