import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import type { OrbitClient } from '@orbit/client-core';
import { describeError } from '../app/errors';
import { useSession, useSessionState } from '../app/hooks';
import { Button } from '../ui/Button';
import { TextField } from '../ui/TextField';
import { RecoveryCodeBlock } from './create/RecoveryCodeBlock';

type Backup = Awaited<ReturnType<OrbitClient['account']['checkBackup']>>;
type Load = { kind: 'loading' } | { kind: 'failed'; text: string } | { kind: 'ready'; backup: Backup };
type Panel = 'none' | 'enter' | 'new';

const REASONS: Record<'no_key' | 'key_outdated', string> = {
  no_key: "This browser doesn't have the backup key.",
  key_outdated: 'The recovery code changed on another device.',
};

/**
 * Settings: whether this browser keeps the account's contact backup up to date (client-core `checkBackup`, which asks the
 * server whether the stored key still opens the backup, so a code changed on another device shows at once), with
 * "Enter your recovery code" (turns it on again) and "Make a new recovery code" (password, then the code once). The
 * codes and the password are read from uncontrolled fields at submit and never kept.
 */
export function BackupSection(): JSX.Element {
  const { client } = useSession();
  const titleId = useId();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [panel, setPanel] = useState<Panel>('none');
  const alive = useRef(true);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const backup = await client.account.checkBackup();
      if (alive.current) setLoad({ kind: 'ready', backup });
    } catch (e) {
      if (alive.current) setLoad({ kind: 'failed', text: describeError(e) });
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const done = (): void => {
    setPanel('none');
    void refresh();
  };

  return (
    <section className="settings__group" aria-labelledby={titleId}>
      <h2 id={titleId}>Contact backup</h2>
      {load.kind === 'loading' ? (
        <p className="page__status" role="status">
          Checking the backup…
        </p>
      ) : load.kind === 'failed' ? (
        <div className="page__problem">
          <p role="alert">{load.text}</p>
          <Button onClick={() => void refresh()}>Try again</Button>
        </div>
      ) : (
        <>
          <p className="settings__row">
            <span className="settings__label">Contact backup: {load.backup.state}</span>
          </p>
          {load.backup.state === 'off' ? <p className="settings__hint settings__hint--warn">{REASONS[load.backup.reason]}</p> : null}
          {panel === 'none' ? (
            <div className="settings__actions">
              <Button onClick={() => setPanel('enter')}>Enter your recovery code</Button>
              <Button onClick={() => setPanel('new')}>Make a new recovery code</Button>
            </div>
          ) : panel === 'enter' ? (
            <EnterCode onCancel={() => setPanel('none')} onDone={done} />
          ) : (
            <NewCode onClose={done} onCancel={() => setPanel('none')} outdated={load.backup.state === 'off' && load.backup.reason === 'key_outdated'} />
          )}
        </>
      )}
    </section>
  );
}

function EnterCode({ onCancel, onDone }: { onCancel(): void; onDone(): void }): JSX.Element {
  const { client } = useSession();
  const codeRef = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    alive.current = true;
    codeRef.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  const submit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const field = codeRef.current;
    const recoveryCode = field?.value ?? '';
    if (working.current || recoveryCode.trim() === '') return;
    working.current = true;
    setBusy(true);
    setError(null);
    client.account.enableBackup({ recoveryCode }).then(
      () => {
        working.current = false;
        if (field !== null) field.value = '';
        if (alive.current) onDone();
      },
      (err: unknown) => {
        working.current = false;
        if (!alive.current) return;
        setBusy(false);
        setError(describeError(err));
        field?.focus();
      },
    );
  };

  return (
    <form className="settings__form" onSubmit={submit}>
      <TextField
        ref={codeRef}
        label="Recovery code"
        name="recovery-code"
        type="text"
        autoComplete="off"
        autoCapitalize="characters"
        autoCorrect="off"
        spellCheck={false}
        readOnly={busy}
        error={error}
      />
      <div className="settings__actions">
        <Button type="submit" variant="primary" busy={busy}>
          Turn on backup
        </Button>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** Password first; then the new code, once, with the "stored" check. The code goes when this unmounts. */
function NewCode({ onClose, onCancel, outdated }: { onClose(): void; onCancel(): void; outdated: boolean }): JSX.Element {
  const { client } = useSession();
  const { username } = useSessionState();
  const passwordRef = useRef<HTMLInputElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [stored, setStored] = useState(false);
  useEffect(() => {
    alive.current = true;
    passwordRef.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  const submit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const field = passwordRef.current;
    const password = field?.value ?? '';
    if (working.current || password === '') return;
    working.current = true;
    setBusy(true);
    setError(null);
    client.account.newRecoveryCode({ password }).then(
      (r) => {
        working.current = false;
        if (field !== null) field.value = '';
        if (!alive.current) return;
        setBusy(false);
        setCode(r.recoveryCode);
      },
      (err: unknown) => {
        working.current = false;
        if (!alive.current) return;
        setBusy(false);
        setError(describeError(err));
        field?.focus();
      },
    );
  };

  if (code !== null) {
    return (
      <div className="settings__form">
        <p className="settings__hint">
          This is your new recovery code. It restores your account and your contacts, and the old code no longer works.{' '}
          <strong>It&apos;s shown only once.</strong>
        </p>
        <RecoveryCodeBlock code={code} username={username ?? null} />
        <label className="create__check">
          <input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} />
          <span>I&apos;ve stored my recovery code somewhere safe</span>
        </label>
        <Button variant="primary" disabled={!stored} onClick={onClose}>
          Done
        </Button>
      </div>
    );
  }

  return (
    <form className="settings__form" onSubmit={submit}>
      {outdated ? (
        <p className="settings__hint settings__hint--warn">
          Contacts saved only in the old backup won&apos;t be kept. Enter your current recovery code first to keep them.
        </p>
      ) : null}
      <TextField
        ref={passwordRef}
        label="Your password"
        name="password"
        type="password"
        autoComplete="current-password"
        readOnly={busy}
        error={error}
      />
      <div className="settings__actions">
        <Button type="submit" variant="primary" busy={busy}>
          Make a new recovery code
        </Button>
        <Button onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
