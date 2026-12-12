import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { EraseBlockedError, ServerUnreachableError } from '../app/erase';
import { Button } from './Button';
import { TextField } from './TextField';
import { useFocusTrap } from './useFocusTrap';

/** The word the user types to confirm (spec §4.4: the username may be unknown or unreadable where erase is offered). */
const CONFIRM_WORD = 'erase';

const OFFLINE_TEXT =
  "Orbit couldn't reach the server. This browser will stay in your device list until you remove it from another device.";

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
  // Set once the sign-out could not reach the server: the dialog then asks "Erase anyway" or "Cancel".
  const [offline, setOffline] = useState<ServerUnreachableError | null>(null);
  const offlineRef = useRef<ServerUnreachableError | null>(null);
  // The word field is gone once the warning shows: put focus on the first button so it stays in the dialog.
  useEffect(() => {
    if (offline !== null) dialogRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [offline]);
  const confirmed = word.trim() === CONFIRM_WORD;

  // Focus in on open, Tab wraps, back to the opener on close; Escape cancels as the Cancel button, not while erasing.
  useFocusTrap(dialogRef, {
    initialFocus: inputRef,
    onEscape: () => {
      if (!busyRef.current) cancel();
    },
  });

  const fail = (err: unknown): void => {
    busyRef.current = false;
    setBusy(false);
    setError(err instanceof EraseBlockedError ? err.message : 'This browser could not be erased. Try again.');
    inputRef.current?.focus();
  };

  const cancel = (): void => {
    const warning = offlineRef.current;
    if (warning === null) {
      onCancel();
      return;
    }
    // Keep the data: the app goes back to the sign-in screen (this dialog goes with the page it was opened on).
    busyRef.current = true;
    setBusy(true);
    warning.cancel().then(onCancel, onCancel);
  };

  const eraseAnyway = (): void => {
    const warning = offlineRef.current;
    if (warning === null || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    warning.proceed().then(
      () => {},
      (err: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setError(err instanceof EraseBlockedError ? err.message : 'This browser could not be erased. Try again.');
      },
    );
  };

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
        if (err instanceof ServerUnreachableError) {
          offlineRef.current = err;
          busyRef.current = false;
          setOffline(err);
          setBusy(false);
          return;
        }
        fail(err);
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
        {offline === null ? (
          <>
            <p id={descId}>
              This removes your account&apos;s keys, contacts and messages from this browser and signs this device out.
              Your recovery code can restore the account and your contacts, but not your messages, so do this only if you
              are done with it. If this device cannot reach the server while erasing, it may stay listed as a device on
              your account until you remove it from another device.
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
                <Button onClick={cancel} disabled={busy}>
                  Cancel
                </Button>
                <Button type="submit" variant="danger" disabled={!confirmed || busy} busy={busy}>
                  Erase this browser
                </Button>
              </div>
            </form>
          </>
        ) : (
          <>
            <p id={descId}>{OFFLINE_TEXT}</p>
            {error === null ? null : (
              <p className="dialog__error" role="alert">
                {error}
              </p>
            )}
            <div className="dialog__actions">
              <Button onClick={cancel} disabled={busy}>
                Cancel
              </Button>
              <Button variant="danger" busy={busy} disabled={busy} onClick={eraseAnyway}>
                Erase anyway
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
