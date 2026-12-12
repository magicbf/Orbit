import { useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../../ui/Button';

export const RECOVERY_FILE_NAME = 'orbit-recovery-code.txt';

/** How long the download's object URL lives: long enough for the browser to start the download. */
const REVOKE_AFTER_MS = 1000;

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

export interface RecoveryCodeBlockProps {
  /** The grouped code, `ORBT-XXXX-XXXX-XXXX-XXXX-XXXX`. Held only by the component that shows it. */
  code: string;
  /** For the downloaded file's first line. */
  username: string | null;
  /** The id of the code group, for `aria-describedby` from the caller. */
  id?: string;
}

/** A recovery code in groups, with Copy and Download. Shown wherever a new code is made; nothing is kept here. */
export function RecoveryCodeBlock({ code, username, id }: RecoveryCodeBlockProps): JSX.Element {
  const [copy, setCopy] = useState<'copied' | 'failed' | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onCopy = async (): Promise<void> => {
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('no clipboard');
      await navigator.clipboard.writeText(code);
      if (mounted.current) setCopy('copied');
    } catch {
      if (mounted.current) setCopy('failed');
    }
  };

  return (
    <>
      <div className="create__recovery" role="group" aria-label="Recovery code" id={id}>
        {code.split('-').map((group, i) => (
          <span key={i} className="create__recovery-group">
            {group}
          </span>
        ))}
      </div>
      <div className="create__recovery-actions">
        <Button variant="ghost" onClick={() => void onCopy()}>
          Copy
        </Button>
        <Button variant="ghost" onClick={() => download(RECOVERY_FILE_NAME, fileText(username, code))}>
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
    </>
  );
}
