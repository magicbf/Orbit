import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { Button } from '../../ui/Button';
import { RecoveryCodeBlock } from './RecoveryCodeBlock';

const FINISH_FAILED_TEXT = 'Your account is ready, but Orbit could not open it. Reload the page to continue.';

export interface StepRecoveryProps {
  /** From `signUpBegin`; `null` when a resumed sign-up finished (the code was not kept and cannot be shown). */
  recoveryCode: string | null;
  /** For the downloaded file's first line. */
  username: string | null;
  /** Enters the signed-in app (`session.boot()`, then `/`). A rejection keeps this step with a message. */
  onFinish(): Promise<void>;
}

/**
 * Step 3: the recovery code, shown once, with Copy, Download and the required "I've stored it" checkbox before
 * "Finish and open Orbit". The code lives in the parent's state for this step only and goes when this step unmounts.
 */
export function StepRecovery({ recoveryCode, username, onFinish }: StepRecoveryProps): JSX.Element {
  const id = useId();
  const titleId = `${id}-title`;
  const codeId = `${id}-code`;
  const [stored, setStored] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const finishing = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const finish = async (): Promise<void> => {
    if (finishing.current) return;
    finishing.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await onFinish();
    } catch {
      if (mounted.current) setFailure(FINISH_FAILED_TEXT);
    }
    finishing.current = false;
    if (mounted.current) setBusy(false);
  };

  const canFinish = recoveryCode === null || stored;

  return (
    <section className="create__card" aria-labelledby={titleId}>
      {recoveryCode === null ? (
        <>
          <h1 id={titleId} tabIndex={-1}>
            Your account is ready
          </h1>
          <p className="create__notice">
            The recovery code of this account was made when sign-up began, and after the reload it cannot be shown
            again. You can make a new one in Settings.
          </p>
        </>
      ) : (
        <>
          <h1 id={titleId} tabIndex={-1}>
            Save your recovery code
          </h1>
          <p className="create__lead">
            This code restores your account and your contacts if you lose your password, your authenticator or this
            browser. Nobody can recover it for you. <strong>It&apos;s shown only once.</strong>
          </p>
          <RecoveryCodeBlock code={recoveryCode} username={username} id={codeId} />
          <label className="create__check">
            <input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} disabled={busy} />
            <span>I&apos;ve stored my recovery code somewhere safe</span>
          </label>
        </>
      )}

      {failure === null ? null : (
        <p className="create__error" role="alert">
          {failure}
        </p>
      )}

      <Button variant="primary" block busy={busy} disabled={!canFinish} onClick={() => void finish()}>
        {busy ? 'Opening Orbit…' : 'Finish and open Orbit'}
      </Button>
    </section>
  );
}
