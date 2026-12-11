import { useId, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { EraseBlockedError } from '../app/erase';
import { Button } from './Button';
import { TextField } from './TextField';
import { useFocusTrap } from './useFocusTrap';

/** The word the user types to confirm (spec §4.4: the username may be unknown or unreadable where erase is offered). */
const CONFIRM_WORD = 'erase';

export interface EraseDialogProps {
  open: boolean;
  onCancel(): void;
  /** Erases; normally the page reloads. A rejection is shown and the dialog stays open. */
  onErase(): Promise<void>;
}

/**
 * "Erase this browser?" (spec §4.4), the same warning on every screen that offers it: a modal dialog that confirms
 * only once the word `erase` is typed. Focus moves into it, stays in it (Tab wraps), Escape and Cancel close it, and
 * focus returns to where it was.
 */
export function EraseDialog({ open, onCancel, onErase }: EraseDialogProps): JSX.Element | null {
  if (!open) return null;
  return createPortal(<EraseDialogBody onCancel={onCancel} onErase={onErase} />, document.body);
}

function EraseDialogBody({ onCancel, onErase }: Omit<EraseDialogProps, 'open'>): JSX.Element {
  const id = useId();
  const titleId = `${id}-title`;
  const descId = `${id}-desc`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = word.trim() === CONFIRM_WORD;

  // Focus in on open, Tab wraps, back to the opener on close; Escape cancels as the Cancel button, not while erasing.
  useFocusTrap(dialogRef, {
    initialFocus: inputRef,
    onEscape: () => {
      if (!busyRef.current) onCancel();
    },
  });

  const erase = (): void => {
    if (!confirmed || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    onErase().then(
      () => {
        // The page normally reloads; if it does not, the dialog stays busy until it is closed.
      },
      (err: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setError(err instanceof EraseBlockedError ? err.message : 'This browser could not be erased. Try again.');
        inputRef.current?.focus();
      },
    );
  };

  return (
    <div className="dialog-backdrop">
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
      >
        <h2 id={titleId}>Erase this browser?</h2>
        <p id={descId}>
          This removes your account&apos;s keys, contacts and messages from this browser and signs this device out. The
          account cannot be signed into again until account recovery exists, so do this only if you are done with it. If this device cannot reach the server while erasing, it may stay listed as a
          device on your account until you remove it from another device.
        </p>
        <form
          className="dialog__form"
          onSubmit={(e) => {
            e.preventDefault();
            erase();
          }}
        >
          <TextField
            ref={inputRef}
            label="Type erase to confirm"
            type="text"
            value={word}
            onChange={(e) => setWord(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {error === null ? null : (
            <p className="dialog__error" role="alert">
              {error}
            </p>
          )}
          <div className="dialog__actions">
            <Button onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={!confirmed || busy} busy={busy}>
              Erase this browser
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}
