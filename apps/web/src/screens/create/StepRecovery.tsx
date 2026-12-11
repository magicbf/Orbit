import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { Button } from '../../ui/Button';

export const RECOVERY_FILE_NAME = 'orbit-recovery-code.txt';

/** How long the download's object URL lives: long enough for the browser to start the download. */
const REVOKE_AFTER_MS = 1000;

const FINISH_FAILED_TEXT = 'Your account is ready, but Orbit could not open it. Reload the page to continue.';
const COPY_FAILED_TEXT = 'Could not copy. Use Download, or write the code down.';

function fileText(username: string | null, code: string): string {
  const who = username === null ? '' : ` for ${username}`;
  return [
    `Orbit recovery code${who}`,
    '',
    code,
    '',
    'Keep this file somewhere safe and private. Orbit showed this code only once and cannot show it again.',
    '',
  ].join('\n');
}

/** Saves `text` as a file: a Blob URL on a temporary link, revoked shortly after the download started. */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}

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
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);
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

  const onCopy = async (): Promise<void> => {
    if (recoveryCode === null) return;
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('no clipboard');
      await navigator.clipboard.writeText(recoveryCode);
      if (mounted.current) setCopy('copied');
    } catch {
      if (mounted.current) setCopy('failed');
    }
  };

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
            again. Account recovery does not exist in the beta yet, so keep this browser&apos;s data safe.
          </p>
        </>
      ) : (
        <>
          <h1 id={titleId} tabIndex={-1}>
            Save your recovery code
          </h1>
          <p className="create__lead">
            This code is your way back into the account if you lose your password, your authenticator or this browser,
            once account recovery arrives. Nobody can recover it for you. <strong>It&apos;s shown only once.</strong>
          </p>
          <div className="create__recovery" role="group" aria-label="Recovery code" id={codeId}>
            {recoveryCode.split('-').map((group, i) => (
              <span key={i} className="create__recovery-group">
                {group}
              </span>
            ))}
          </div>
          <div className="create__recovery-actions">
            <Button variant="ghost" onClick={() => void onCopy()}>
              Copy
            </Button>
            <Button variant="ghost" onClick={() => download(RECOVERY_FILE_NAME, fileText(username, recoveryCode))}>
              Download
            </Button>
          </div>
          {copy === 'copied' ? (
            <p className="create__copied" role="status">
              Copied to the clipboard.
            </p>
          ) : copy === 'failed' ? (
            <p className="create__error" role="alert">
              {COPY_FAILED_TEXT}
            </p>
          ) : null}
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
