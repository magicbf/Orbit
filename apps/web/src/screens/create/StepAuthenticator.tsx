import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import { describeError } from '../../app/errors';
import { useSession } from '../../app/hooks';
import { Button } from '../../ui/Button';
import { CodeBoxes } from '../../ui/CodeBoxes';
import { QrCode } from '../../ui/qr/QrCode';
import { TextField } from '../../ui/TextField';

export const QR_LABEL = 'QR code for your authenticator app';

/** The manual key in groups of four ("JBSW Y3DP …"), as authenticator apps show and accept it. */
export function groupKey(secret: string): string {
  return (secret.replace(/\s+/g, '').match(/.{1,4}/g) ?? []).join(' ');
}

function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || (err as { name?: unknown }).name !== 'OrbitError') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** The lead, the QR code and the manual key of a new authenticator (sign-up step 2, and recovery). */
export function ScanAndKey({ totp }: { totp: { secret: string; otpauthUri: string } }): JSX.Element {
  return (
    <>
      <p className="create__lead">
        Scan this code with Google Authenticator or any authenticator app, then enter the 6-digit code it shows.
      </p>
      <div className="create__qr">
        <QrCode text={totp.otpauthUri} label={QR_LABEL} size={208} />
      </div>
      <p className="create__key">
        <span>Can&apos;t scan? Enter this key:</span> <code className="create__key-value">{groupKey(totp.secret)}</code>
      </p>
    </>
  );
}

export interface StepAuthenticatorProps {
  /**
   * The authenticator secret from `signUpBegin`, shown as a QR code and as the manual key. `null` when a pending
   * sign-up is resumed after a reload: the secret is not stored anywhere, so it cannot be shown again.
   */
  totp: { secret: string; otpauthUri: string } | null;
  /** The password typed in step 1; `null` (a resumed sign-up) asks for it here. Read only when confirming. */
  password(): string | null;
  /** `signUpConfirm` went through. */
  onConfirmed(): void;
  /** A resumed sign-up that cannot be finished (no authenticator, or expired): erase this browser and start again. */
  onStartOver?(): void;
  /** A resumed sign-up that may have finished on the server already: sign in instead. */
  onSignIn?(): void;
  /**
   * A resumed confirm was refused with `invalid_state` (no pending record any more): resolves `true` when the account
   * turned out to be complete and the screen moved on, `false` to show the refusal.
   */
  onStale?(): Promise<boolean>;
}

/**
 * Step 2: scan the QR code (or type the key), enter the 6-digit code, `signUpConfirm({ password, code })`. A wrong
 * code keeps the step and clears the code (a resumed sign-up clears the password too).
 */
export function StepAuthenticator({ totp, password, onConfirmed, onStartOver, onSignIn, onStale }: StepAuthenticatorProps): JSX.Element {
  const session = useSession();
  const titleId = `${useId()}-title`;
  const resumed = totp === null;
  const [code, setCode] = useState('');
  const [passwordFilled, setPasswordFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Focus moves after the render that enables the fields again (a disabled box cannot take focus).
  const [refocus, setRefocus] = useState<'code' | 'password' | null>(null);
  useEffect(() => {
    if (refocus === null) return;
    if (refocus === 'password') passwordRef.current?.focus();
    else codeRef.current?.querySelector('input')?.focus();
    setRefocus(null);
  }, [refocus]);

  const canSubmit = code.length === 6 && (!resumed || passwordFilled);

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (submitting.current || !canSubmit) return;
    const pw = resumed ? (passwordRef.current?.value ?? '') : password();
    if (pw === null || pw === '') return;
    submitting.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await session.client.account.signUpConfirm({ password: pw, code });
    } catch (err) {
      if (resumed && errorCode(err) === 'invalid_state' && onStale !== undefined) {
        let moved = false;
        try {
          moved = await onStale();
        } catch {
          moved = false;
        }
        if (moved) {
          submitting.current = false;
          return;
        }
      }
      submitting.current = false;
      if (!mounted.current) return;
      setBusy(false);
      setFailure(describeError(err));
      // Nothing was checked when the server could not be reached: keep what was typed.
      if (errorCode(err) !== 'network') {
        setCode('');
        if (resumed && passwordRef.current !== null) {
          passwordRef.current.value = '';
          setPasswordFilled(false);
          setRefocus('password');
        } else {
          setRefocus('code');
        }
      }
      return;
    }
    submitting.current = false;
    if (passwordRef.current !== null) passwordRef.current.value = '';
    if (mounted.current) onConfirmed();
  };

  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Set up two-step login
      </h1>
      {resumed ? (
        <>
          <p className="create__notice">
            This page was reloaded during sign-up. The QR code and key cannot be shown again, so use the authenticator you already set up,
            and enter your password once more.
          </p>
          {onSignIn === undefined ? null : (
            <button type="button" className="link-button create__start-over" onClick={onSignIn}>
              Already finished signing up? Sign in
            </button>
          )}
          {onStartOver === undefined ? null : (
            <button type="button" className="link-button create__start-over" onClick={onStartOver}>
              No authenticator set up, or began more than an hour ago? Erase this browser and start over
            </button>
          )}
        </>
      ) : (
        <ScanAndKey totp={totp} />
      )}

      <form className="create__form" noValidate onSubmit={(e) => void onSubmit(e)}>
        {resumed ? (
          <TextField
            ref={passwordRef}
            label="Password"
            name="password"
            type="password"
            readOnly={busy}
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            onChange={(e) => setPasswordFilled(e.target.value !== '')}
          />
        ) : null}
        <div className="create__code" ref={codeRef}>
          <CodeBoxes label="Authenticator code" value={code} onChange={setCode} disabled={busy} />
        </div>

        {failure === null ? null : (
          <p className="create__error" role="alert">
            {failure}
          </p>
        )}

        <Button type="submit" variant="primary" block busy={busy} disabled={!canSubmit}>
          {busy ? 'Verifying…' : 'Verify and continue'}
        </Button>
      </form>
    </section>
  );
}
