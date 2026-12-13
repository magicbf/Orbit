import { useEffect, useState, type JSX } from 'react';
import { describeError } from '../app/errors';
import { useIdentity, useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { Fingerprint } from '../ui/Fingerprint';
import { Sheet } from '../ui/Sheet';

export interface KeyChangedSheetProps {
  username: string;
  open: boolean;
  onClose(): void;
  /** Called after an accept or reject went through (the status is re-read by then). */
  onDecided?(decision: 'accept' | 'reject'): void;
}

type Step = { kind: 'review' } | { kind: 'confirm'; decision: 'accept' | 'reject'; offered: string };

/**
 * The decision for a contact whose key changed: the pinned and the offered fingerprint one above the other, and
 * Accept new key or Reject, each with a confirm step. Accept names the offered key it showed (`expectedKey`), so a
 * key that replaced it meanwhile is never pinned: the sheet then updates and says so.
 */
export function KeyChangedSheet({ username, open, onClose, onDecided }: KeyChangedSheetProps): JSX.Element | null {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Key changed"
      description="Compare this with your contact through another channel before accepting."
    >
      <Decision username={username} onClose={onClose} {...(onDecided === undefined ? {} : { onDecided })} />
    </Sheet>
  );
}

function Decision({ username, onClose, onDecided }: { username: string; onClose(): void; onDecided?(d: 'accept' | 'reject'): void }): JSX.Element {
  const session = useSession();
  const { status, refresh } = useIdentity(username);
  const [step, setStep] = useState<Step>({ kind: 'review' });
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const offered = status?.state === 'changed' ? (status.newIdentityKey ?? null) : null;

  // The offered key was replaced (or withdrawn) while a confirm was showing: back to the review with the new key.
  const confirmed = step.kind === 'confirm' ? step.offered : null;
  useEffect(() => {
    if (confirmed !== null && offered !== confirmed) {
      setStep({ kind: 'review' });
      if (offered !== null) setNotice('The key changed again. Review the new fingerprint before you decide.');
    }
  }, [confirmed, offered]);

  const run = async (decision: 'accept' | 'reject', key: string): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      if (decision === 'accept') await session.client.identity.accept(username, { expectedKey: key });
      else await session.client.identity.reject(username);
      await refresh();
      setStep({ kind: 'review' });
      onDecided?.(decision);
      onClose();
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      await refresh();
      setStep({ kind: 'review' });
      setNotice(
        decision === 'accept' && code === 'invalid_state'
          ? 'The key changed again, so nothing was pinned. Compare the new fingerprint before you decide.'
          : describeError(e),
      );
    } finally {
      setBusy(false);
    }
  };

  if (status === null) return <p className="sheet__desc">Loading</p>;
  if (status.state !== 'changed' || status.identityKey === undefined || offered === null) {
    return (
      <>
        {notice === null ? null : <p role="alert">{notice}</p>}
        <p>This contact’s key is not waiting for a decision.</p>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </>
    );
  }

  return (
    <>
      {notice === null ? null : (
        <p className="key-sheet__notice" role="alert">
          {notice}
        </p>
      )}
      {status.wasVerified ? <p className="key-sheet__verified">You verified {username} before. Compare the new safety code after accepting.</p> : null}
      <Fingerprint label="Pinned key" identityKey={status.identityKey} />
      <Fingerprint label="New key" identityKey={offered} />
      {step.kind === 'review' ? (
        <div className="key-sheet__actions">
          <Button variant="primary" onClick={() => setStep({ kind: 'confirm', decision: 'accept', offered })}>
            Accept new key
          </Button>
          <Button variant="secondary" onClick={() => setStep({ kind: 'confirm', decision: 'reject', offered })}>
            Reject
          </Button>
        </div>
      ) : (
        <div className="key-sheet__confirm" role="group" aria-label="Confirm">
          <p>
            {step.decision === 'accept'
              ? `Pin the new key for ${username}? Held messages are delivered and new ones go to this key.`
              : `Reject the new key for ${username}? Held messages are dropped and unsent ones fail.`}
          </p>
          <div className="key-sheet__actions">
            <Button
              variant={step.decision === 'accept' ? 'primary' : 'danger'}
              busy={busy}
              onClick={() => void run(step.decision, step.offered)}
            >
              {step.decision === 'accept' ? 'Yes, accept' : 'Yes, reject'}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setStep({ kind: 'review' })}>
              Back
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
