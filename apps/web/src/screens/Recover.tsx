import { normalizeUsername } from '@orbit/protocol';
import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAppActions } from '../app/AppProviders';
import { describeError } from '../app/errors';
import { useSession } from '../app/hooks';
import { requestPersistence } from '../app/persist';
import { useLeaveGuard } from '../app/useLeaveGuard';
import { Button } from '../ui/Button';
import { CodeBoxes } from '../ui/CodeBoxes';
import { EraseDialog } from '../ui/EraseDialog';
import { TextField } from '../ui/TextField';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';
import { ScanAndKey } from './create/StepAuthenticator';
import { PASSWORD_ERROR, PASSWORD_HINT, PASSWORD_MIN, REPEAT_ERROR } from './create/StepAccount';
import { StepList } from './create/StepList';
import { IDENTITY_TEXT } from './SignInForm';

const STEPS = ['Recovery code', 'Authenticator', 'Done'] as const;
const USERNAME_ERROR = 'Usernames are 3 to 32 letters, digits or underscores.';
const SIGNED_OUT_WARNING = 'Every other device signed in to this account will be signed out.';
/** After `recoverFinish` failed for a reason that ends the begun recovery (client-core): the next attempt starts again. */
const RESTART_TEXT = 'The reset did not go through, so it was stopped. Your recovery code still works. Enter it again to start over.';
const LOAD_FAILED_TEXT = 'You are signed in, but Orbit could not load your account. Try again.';

/** The TOTP secret is held only while step 2 shows it; each step change replaces the object. */
type Step =
  | { kind: 'begin'; notice: string | null }
  | { kind: 'authenticator'; totp: { secret: string; otpauthUri: string } }
  | { kind: 'done' };

function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || (err as { name?: unknown }).name !== 'OrbitError') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/** Step 1: username and recovery code (uncontrolled, read at submit), then `recoverBegin`. */
function StepBegin({
  notice,
  onBegun,
  onErase,
}: {
  notice: string | null;
  onBegun(totp: { secret: string; otpauthUri: string }): void;
  onErase(): void;
}): JSX.Element {
  const session = useSession();
  const titleId = `${useId()}-title`;
  const [username, setUsername] = useState('');
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [failure, setFailure] = useState<{
    text: string;
    erase: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (submitting.current) return;
    const name = normalizeUsername(username.trim());
    const recoveryCode = codeRef.current?.value ?? '';
    setFailure(null);
    setUsernameError(name === null ? USERNAME_ERROR : null);
    if (name === null) return usernameRef.current?.focus();
    if (recoveryCode.trim() === '') return codeRef.current?.focus();
    submitting.current = true;
    setBusy(true);
    try {
      const { totp } = await session.client.account.recoverBegin({
        username: name,
        recoveryCode,
      });
      submitting.current = false;
      if (codeRef.current !== null) codeRef.current.value = '';
      if (mounted.current) onBegun(totp);
    } catch (err) {
      submitting.current = false;
      if (!mounted.current) return;
      setBusy(false);
      setFailure({
        text: errorCode(err) === 'identity_required' ? IDENTITY_TEXT : describeError(err),
        erase: errorCode(err) === 'identity_required',
      });
      // The field stays as typed, to correct it; focus returns to it once it is writable again.
      window.setTimeout(() => codeRef.current?.focus(), 0);
    }
  };

  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Recover your account
      </h1>
      <p className="create__lead">
        Lost your password or your authenticator? Type your username and the recovery code you saved when you created the account. You will
        set a new password and a new authenticator.
      </p>
      {notice === null ? null : (
        <p className="create__notice" role="status">
          {notice}
        </p>
      )}
      <form className="create__form" noValidate onSubmit={(e) => void onSubmit(e)}>
        <TextField
          ref={usernameRef}
          label="Username"
          name="username"
          type="text"
          value={username}
          error={usernameError}
          readOnly={busy}
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          onChange={(e) => {
            setUsername(e.target.value);
            setUsernameError(null);
          }}
          onBlur={() => setUsername((u) => u.trim().toLowerCase())}
        />
        <TextField
          ref={codeRef}
          label="Recovery code"
          name="recovery-code"
          type="text"
          readOnly={busy}
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
        />
        {failure === null ? null : (
          <div className="create__error" role="alert">
            <p>{failure.text}</p>
            {failure.erase ? (
              <button type="button" className="link-button" onClick={onErase}>
                Erase this browser
              </button>
            ) : null}
          </div>
        )}
        <Button type="submit" variant="primary" block busy={busy}>
          {busy ? 'Checking…' : 'Continue'}
        </Button>
      </form>
      <p className="create__links">
        <Link to="/">Back to sign in</Link>
      </p>
    </section>
  );
}

/**
 * Step 2: the new authenticator (QR and key), a new password twice, the 6-digit code, then `recoverFinish`. The
 * passwords stay in their inputs and are read at submit. A wrong code keeps the begun recovery (the code is cleared to
 * retype); any other failure ends it in client-core, so the user goes back to step 1 (`onRestart`).
 */
function StepNewAuthenticator({
  totp,
  onDone,
  onRestart,
}: {
  totp: { secret: string; otpauthUri: string };
  onDone(): void;
  onRestart(): void;
}): JSX.Element {
  const session = useSession();
  const titleId = `${useId()}-title`;
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState<{
    password: string | null;
    repeat: string | null;
  }>({ password: null, repeat: null });
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [refocus, setRefocus] = useState(false);
  useEffect(() => {
    if (!refocus) return;
    codeRef.current?.querySelector('input')?.focus();
    setRefocus(false);
  }, [refocus]);

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (submitting.current || code.length !== 6) return;
    const password = passwordRef.current?.value ?? '';
    const repeat = repeatRef.current?.value ?? '';
    const next = {
      password: [...password].length < PASSWORD_MIN ? PASSWORD_ERROR : null,
      repeat: repeat !== password ? REPEAT_ERROR : null,
    };
    setErrors(next);
    setFailure(null);
    if (next.password !== null) return passwordRef.current?.focus();
    if (next.repeat !== null) return repeatRef.current?.focus();

    submitting.current = true;
    setBusy(true);
    try {
      await session.client.account.recoverFinish({ password, code });
    } catch (err) {
      submitting.current = false;
      if (!mounted.current) return;
      if (errorCode(err) === 'invalid_credentials') {
        // Only a refused code: the recovery is kept, retype it.
        setBusy(false);
        setFailure(describeError(err));
        setCode('');
        setRefocus(true);
      } else {
        onRestart();
      }
      return;
    }
    submitting.current = false;
    if (passwordRef.current !== null) passwordRef.current.value = '';
    if (repeatRef.current !== null) repeatRef.current.value = '';
    if (mounted.current) onDone();
  };

  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Set up a new authenticator and password
      </h1>
      <ScanAndKey totp={totp} />
      <form className="create__form" noValidate onSubmit={(e) => void onSubmit(e)}>
        <TextField
          ref={passwordRef}
          label="New password"
          name="new-password"
          type="password"
          hint={PASSWORD_HINT}
          error={errors.password}
          readOnly={busy}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          onChange={() => setErrors((x) => ({ ...x, password: null }))}
        />
        <TextField
          ref={repeatRef}
          label="Repeat new password"
          name="repeat-password"
          type="password"
          error={errors.repeat}
          readOnly={busy}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          onChange={() => setErrors((x) => ({ ...x, repeat: null }))}
        />
        <div className="create__code" ref={codeRef}>
          <CodeBoxes label="Authenticator code" value={code} onChange={setCode} disabled={busy} />
        </div>

        {failure === null ? null : (
          <p className="create__error" role="alert">
            {failure}
          </p>
        )}

        <p className="create__notice" role="note">
          {SIGNED_OUT_WARNING}
        </p>
        <Button type="submit" variant="primary" block busy={busy} disabled={code.length !== 6}>
          {busy ? 'Resetting…' : 'Reset and sign in'}
        </Button>
      </form>
    </section>
  );
}

/** Step 3: the account is reset and this browser is signed in; "Open Orbit" lets the session read the account and opens `/`. */
function StepDone({ onOpen }: { onOpen(): Promise<void> }): JSX.Element {
  const titleId = `${useId()}-title`;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const open = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await onOpen();
    } catch {
      if (mounted.current) setFailure(LOAD_FAILED_TEXT);
    }
    if (mounted.current) setBusy(false);
  };
  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Your account is back
      </h1>
      <p className="create__notice" role="note">
        Your recovery code still works. Make a new one in Settings.
      </p>
      {failure === null ? null : (
        <p className="create__error" role="alert">
          {failure}
        </p>
      )}
      <Button variant="primary" block busy={busy} onClick={() => void open()}>
        Open Orbit
      </Button>
    </section>
  );
}

/**
 * Recover an account (spec §5.3 R2), route `/recover`, for someone who lost the password or the authenticator:
 * Recovery code (`recoverBegin`), Authenticator (new key, new password and code, `recoverFinish`; the other devices are
 * signed out), Done (`session.boot()` and `/`). The TOTP secret is held only in the step that shows it, and leaving
 * that step by Back or a reload is held by the same guard as sign-up.
 */
export function Recover(): JSX.Element {
  const session = useSession();
  const { erase } = useAppActions();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>({ kind: 'begin', notice: null });
  const [erasing, setErasing] = useState(false);
  const [backNotice, setBackNotice] = useState(false);
  const layoutRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const shownKind = useRef(step.kind);
  useEffect(() => {
    if (shownKind.current === step.kind) return;
    shownKind.current = step.kind;
    setBackNotice(false);
    layoutRef.current?.querySelector<HTMLElement>('h1')?.focus();
  }, [step.kind]);

  useLeaveGuard(step.kind === 'authenticator', () => setBackNotice(true));

  const onDone = (): void => {
    // The account exists on this browser again: ask it to keep its data (best effort, no UI).
    void requestPersistence();
    setStep({ kind: 'done' });
  };

  const onOpen = async (): Promise<void> => {
    // The session enters `signed_in` only by reading the status again: it loads the chats and starts the client.
    await session.boot();
    if (mounted.current) navigate('/', { replace: true });
  };

  let body: JSX.Element;
  if (step.kind === 'begin') {
    body = <StepBegin notice={step.notice} onBegun={(totp) => setStep({ kind: 'authenticator', totp })} onErase={() => setErasing(true)} />;
  } else if (step.kind === 'authenticator') {
    body = <StepNewAuthenticator totp={step.totp} onDone={onDone} onRestart={() => setStep({ kind: 'begin', notice: RESTART_TEXT })} />;
  } else {
    body = <StepDone onOpen={onOpen} />;
  }

  return (
    <main className="create orbit-sky">
      <Stars />
      <div className="create__layout" ref={layoutRef}>
        <header className="create__header">
          <div className="create__brand">
            <Logo variant="mark" size={36} label="" />
            <span className="create__name">Orbit</span>
          </div>
          <StepList steps={STEPS} label="Recovery steps" current={step.kind === 'begin' ? 0 : step.kind === 'authenticator' ? 1 : 2} />
        </header>
        {backNotice ? (
          <p className="create__notice" role="status">
            Going back would lose your authenticator key: it cannot be shown again. Finish this step first.
          </p>
        ) : null}
        {body}
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </main>
  );
}
