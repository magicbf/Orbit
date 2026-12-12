import { useEffect, useState, type JSX } from 'react';
import { describeError } from '../app/errors';
import { notifyVerificationChanged, useIdentity, useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { QrCode } from '../ui/qr/QrCode';
import { Sheet } from '../ui/Sheet';

export interface SafetyCodeSheetProps {
  username: string;
  open: boolean;
  onClose(): void;
}

interface Code {
  groups: string[];
  qr: Uint8Array;
  /** The pinned key the code was computed for (public): verifying marks that key, and nothing else. */
  identityKey: string;
}

/**
 * The safety code with a contact: 60 digits in a 4 x 3 grid and a QR of it, to compare in person or on a call, and the
 * button that marks the contact verified (or not). The code is fetched when the sheet opens and lives in this
 * component's state only: it is never passed up, logged, stored or put in a URL, and is gone when the sheet closes.
 */
export function SafetyCodeSheet({ username, open, onClose }: SafetyCodeSheetProps): JSX.Element | null {
  return (
    <Sheet open={open} onClose={onClose} title={`Safety code with ${username}`}>
      <Body username={username} />
    </Sheet>
  );
}

function Body({ username }: { username: string }): JSX.Element {
  const session = useSession();
  const { status, refresh } = useIdentity(username);
  const [code, setCode] = useState<Code | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    session.client.contacts.safetyCode(username).then(
      (c) => {
        if (alive) setCode({ groups: c.formatted.split(' '), qr: c.qr, identityKey: c.identityKey });
      },
      (e: unknown) => {
        if (alive) setError(describeError(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [session, username]);

  const verified = status?.verified === true;
  const toggle = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      if (verified) await session.client.contacts.unverify(username);
      else if (code !== null) await session.client.contacts.verify(username, { expectedKey: code.identityKey });
      await refresh();
      notifyVerificationChanged(username);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="safety">
      {error === null ? null : (
        <p className="safety__error" role="alert">
          {error}
        </p>
      )}
      {code === null ? (
        error === null ? (
          <p className="sheet__desc">Loading</p>
        ) : null
      ) : (
        <>
          <ol className="safety__grid" aria-label={code.groups.join(' ')}>
            {code.groups.map((g, i) => (
              <li key={i} className="safety__group" aria-hidden="true">
                {g}
              </li>
            ))}
          </ol>
          <QrCode text={code.qr} label="QR code of the safety code" size={192} />
        </>
      )}
      <p>
        Compare these numbers with {username}, in person or on a call. If they match, your chat is end-to-end encrypted with the right
        person.
      </p>
      {status === null || code === null ? null : (
        <Button variant={verified ? 'secondary' : 'primary'} busy={busy} onClick={() => void toggle()}>
          {verified ? 'Mark as not verified' : 'I compared the numbers'}
        </Button>
      )}
    </div>
  );
}
