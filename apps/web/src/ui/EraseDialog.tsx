import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { EraseBlockedError } from '../app/erase';

/** The word the user types to confirm (spec §4.4: the username may be unknown or unreadable where erase is offered). */
const CONFIRM_WORD = 'erase';

export interface EraseDialogProps {
  open: boolean;
  onCancel(): void;
  /** Erases; normally the page reloads. A rejection is shown and the dialog stays open. */
  onErase(): Promise<void>;
}

const FOCUSABLE = 'input:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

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
  const inputId = `${id}-word`;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirmed = word.trim() === CONFIRM_WORD;

  // Focus in on open; back to the element that had it on close.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      if (previous?.isConnected === true) previous.focus();
    };
  }, []);

  // On the document, not the dialog: Escape and Tab still work when focus fell to the body (a button just disabled).
  const cancelRef = useRef(onCancel);
  useEffect(() => {
    cancelRef.current = onCancel;
  });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const dialog = dialogRef.current;
      if (dialog === null) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        // As the Cancel button: not while erasing.
        if (!busyRef.current) cancelRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      const inside = active !== null && dialog.contains(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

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
          account cannot be signed into again until account recovery exists, so do this only if you are done with it.
        </p>
        <form
          className="dialog__form"
          onSubmit={(e) => {
            e.preventDefault();
            erase();
          }}
        >
          <label htmlFor={inputId} className="field__label">
            Type erase to confirm
          </label>
          <input
            ref={inputRef}
            id={inputId}
            className="field__input"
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
            <button type="button" className="button" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="button button--danger" disabled={!confirmed || busy} aria-busy={busy}>
              Erase this browser
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
