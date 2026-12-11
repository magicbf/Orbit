import { normalizeUsername } from '@orbit/protocol';
import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import { describeError } from '../../app/errors';
import { useSession } from '../../app/hooks';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/TextField';

/** Guidance only (ruling R10): neither client-core nor the server enforces a minimum; Argon2id is the defence. */
export const PASSWORD_MIN = 10;

const USERNAME_HINT = '3 to 32 letters, digits or underscores.';
const USERNAME_ERROR = 'Usernames are 3 to 32 letters, digits or underscores.';
export const PASSWORD_HINT = `At least ${PASSWORD_MIN} characters. A few unrelated words make a strong one.`;
export const PASSWORD_ERROR = `Use at least ${PASSWORD_MIN} characters.`;
export const REPEAT_ERROR = 'The passwords do not match.';

export interface Begun {
  username: string;
  password: string;
  recoveryCode: string;
  totp: { secret: string; otpauthUri: string };
}

interface Errors {
  username: string | null;
  password: string | null;
  repeat: string | null;
}

const NO_ERRORS: Errors = { username: null, password: null, repeat: null };

function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null || (err as { name?: unknown }).name !== 'OrbitError') return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

/**
 * Step 1: username, password, repeat; checked here first (the username by the server's own rule, ruling R11), then
 * `signUpBegin`. The passwords stay in their inputs (uncontrolled, read at submit) and leave this step only in the
 * `onBegun` hand-off; the recovery code and TOTP secret returned go straight to the parent.
 */
export function StepAccount({ onBegun }: { onBegun(b: Begun): void }): JSX.Element {
  const session = useSession();
  const titleId = `${useId()}-title`;
  const betaId = `${useId()}-beta`;
  const [username, setUsername] = useState('');
  const [errors, setErrors] = useState<Errors>(NO_ERRORS);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const repeatRef = useRef<HTMLInputElement>(null);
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
    const password = passwordRef.current?.value ?? '';
    const repeat = repeatRef.current?.value ?? '';
    const next: Errors = {
      username: name === null ? USERNAME_ERROR : null,
      // Code points, so an emoji counts once.
      password: [...password].length < PASSWORD_MIN ? PASSWORD_ERROR : null,
      repeat: repeat !== password ? REPEAT_ERROR : null,
    };
    setErrors(next);
    setFailure(null);
    if (next.username !== null) return usernameRef.current?.focus();
    if (next.password !== null) return passwordRef.current?.focus();
    if (next.repeat !== null) return repeatRef.current?.focus();
    if (name === null) return;

    submitting.current = true;
    setBusy(true);
    try {
      const { recoveryCode, totp } = await session.client.account.signUpBegin({ username: name, password });
      submitting.current = false;
      if (!mounted.current) return;
      onBegun({ username: name, password, recoveryCode, totp });
    } catch (err) {
      submitting.current = false;
      if (!mounted.current) return;
      setBusy(false);
      setFailure(describeError(err));
      if (errorCode(err) === 'username_unavailable') usernameRef.current?.focus();
    }
  };

  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Create your account
      </h1>
      <p className="create__lead">Pick a username and a password. No phone number or email needed.</p>

      <div className="create__beta" role="note" aria-labelledby={betaId}>
        <p>
          <strong id={betaId}>Orbit is in beta.</strong>
        </p>
        <p>There is no account recovery yet: if this browser&apos;s data is lost or erased, the account is lost with it.</p>
      </div>

      <form className="create__form" noValidate onSubmit={(e) => void onSubmit(e)}>
        <TextField
          ref={usernameRef}
          label="Username"
          name="username"
          type="text"
          value={username}
          hint={USERNAME_HINT}
          error={errors.username}
          readOnly={busy}
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          onChange={(e) => {
            setUsername(e.target.value);
            setErrors((x) => ({ ...x, username: null }));
          }}
          onBlur={() => setUsername((u) => u.trim().toLowerCase())}
        />
        <TextField
          ref={passwordRef}
          label="Password"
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
          label="Repeat password"
          name="repeat-password"
          type="password"
          error={errors.repeat}
          readOnly={busy}
          autoComplete="new-password"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="done"
          onChange={() => setErrors((x) => ({ ...x, repeat: null }))}
        />

        {failure === null ? null : (
          <p className="create__error" role="alert">
            {failure}
          </p>
        )}

        <Button type="submit" variant="primary" block busy={busy}>
          {busy ? 'Creating your account…' : 'Continue'}
        </Button>
      </form>
    </section>
  );
}
