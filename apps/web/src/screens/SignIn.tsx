import { normalizeUsername } from '@orbit/protocol';
import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAppActions } from '../app/AppProviders';
import { describeError } from '../app/errors';
import { useSession, useSessionState } from '../app/hooks';
import type { SessionState } from '../app/session';
import { Button } from '../ui/Button';
import { CodeBoxes } from '../ui/CodeBoxes';
import { EraseDialog } from '../ui/EraseDialog';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';
import { IconLock } from '../ui/icons';
import { Pill } from '../ui/Pill';
import { TextField } from '../ui/TextField';

const USERNAME_HELP = 'Usernames are 3 to 32 letters, digits or underscores.';

/** Another account's data is in this browser (client-core `identity_required`): the way out is to erase it. */
const IDENTITY_TEXT =
  "This browser holds another account's data, so this account cannot sign in here. To use this account, erase this browser first. That removes the other account's keys, contacts and messages from it.";

/** The sign-in worked but the account could not be read afterwards (the store, a refused start). */
const LOAD_FAILED_TEXT = 'You are signed in, but Orbit could not load your account. Reload the page to try again.';

const SIGNED_OUT_TEXT: Record<NonNullable<SessionState['signedOutReason']>, string> = {
  revoked: 'This device was signed out from another device. Sign in again to continue.',
  replaced: 'You were signed out. Sign in again to continue.',
  signed_out: 'You were signed out. Sign in again to continue.',
};

interface Failure {
  text: string;
  /** Offers the erase dialog beside the text. */
  erase?: boolean;
  /** A rate limit: the text goes away when its wait is over. */
  rateLimited?: boolean;
}

function errorInfo(err: unknown): { code: string | null; retryAfter: number | null } {
  if (typeof err !== 'object' || err === null || (err as { name?: unknown }).name !== 'OrbitError') return { code: null, retryAfter: null };
  const { code, retryAfterSeconds } = err as { code?: unknown; retryAfterSeconds?: unknown };
  return {
    code: typeof code === 'string' ? code : null,
    retryAfter: typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : null,
  };
}

/**
 * Sign in (spec §4.4, §4.6): the brand (a panel on wide screens, on top on phones) and a card with username, password
 * and the 6-digit authenticator code. Text always sits on an opaque surface, never on the stars.
 *
 * The password is read from its input when the form is sent and never held in state (state only knows whether the
 * field is filled); after a failure the password and the code are cleared (a network failure keeps them: nothing was
 * checked). When the browser remembers the account (`signed_out` with a username) the username is fixed.
 */
export function SignIn(): JSX.Element {
  const session = useSession();
  const { phase, username: remembered, signedOutReason } = useSessionState();
  const { erase } = useAppActions();
  const navigate = useNavigate();
  const titleId = `${useId()}-title`;

  const fixed = phase === 'signed_out' && remembered !== undefined ? remembered : null;
  const [typed, setTyped] = useState('');
  const [code, setCode] = useState('');
  const [passwordFilled, setPasswordFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [blockedUntil, setBlockedUntil] = useState<number | null>(null);
  const [erasing, setErasing] = useState(false);

  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A known wait ends by itself: the submit button comes back and the notice goes.
  useEffect(() => {
    if (blockedUntil === null) return;
    const timer = setTimeout(() => {
      setBlockedUntil(null);
      setFailure((f) => (f?.rateLimited === true ? null : f));
    }, Math.max(0, blockedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [blockedUntil]);

  const username = fixed ?? typed;
  const waiting = blockedUntil !== null;
  const canSubmit = username.trim() !== '' && passwordFilled && code.length === 6 && !waiting;

  const clearSecrets = (): void => {
    if (passwordRef.current !== null) passwordRef.current.value = '';
    setPasswordFilled(false);
    setCode('');
  };

  const fail = (err: unknown): void => {
    const { code: errCode, retryAfter } = errorInfo(err);
    // Nothing was checked when the server could not be reached: keep what was typed to try again.
    if (errCode !== 'network') {
      clearSecrets();
      passwordRef.current?.focus();
    }
    if (errCode === 'identity_required') {
      setFailure({ text: IDENTITY_TEXT, erase: true });
    } else if (errCode === 'rate_limited' && retryAfter !== null) {
      setFailure({ text: describeError(err), rateLimited: true });
      setBlockedUntil(Date.now() + retryAfter * 1000);
    } else {
      setFailure({ text: describeError(err) });
    }
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (submitting.current || !canSubmit) return;
    const name = normalizeUsername(username.trim());
    if (name === null) {
      setUsernameError(USERNAME_HELP);
      usernameRef.current?.focus();
      return;
    }
    const password = passwordRef.current?.value ?? '';
    if (password === '') return;
    submitting.current = true;
    setBusy(true);
    setFailure(null);
    setUsernameError(null);
    try {
      await session.client.account.login({ username: name, password, code });
    } catch (err) {
      if (mounted.current) fail(err);
      submitting.current = false;
      if (mounted.current) setBusy(false);
      return;
    }
    // The login is done: the password goes now, whatever happens next.
    clearSecrets();
    try {
      // The session enters `signed_in` only by reading the status again: it loads the chats and starts the client.
      await session.boot();
    } catch {
      if (mounted.current) {
        setFailure({ text: LOAD_FAILED_TEXT });
        passwordRef.current?.focus();
      }
      submitting.current = false;
      if (mounted.current) setBusy(false);
      return;
    }
    submitting.current = false;
    if (mounted.current) {
      setBusy(false);
      navigate('/', { replace: true });
    }
  };

  return (
    <main className="sign-in orbit-sky">
      <Stars />
      <div className="sign-in__layout">
        <section className="sign-in__brand" aria-label="About Orbit">
          <Logo variant="mark" size={96} label="" />
          <p className="sign-in__name">Orbit</p>
          <p className="sign-in__tagline">Private by design. Only you and the people you talk to can read your messages, not even us.</p>
          <ul className="sign-in__features">
            <li>
              <Pill icon={<IconLock size={14} />}>End-to-end encrypted</Pill>
            </li>
            <li>
              <Pill>No phone number or email</Pill>
            </li>
            <li>
              <Pill>Free and open source</Pill>
            </li>
          </ul>
        </section>

        <section className="sign-in__card" aria-labelledby={titleId}>
          <h1 id={titleId}>Welcome back</h1>
          <p className="sign-in__lead">Sign in to continue to Orbit.</p>

          {phase === 'signed_out' && signedOutReason !== undefined ? (
            <p className="sign-in__notice" role="status">
              {SIGNED_OUT_TEXT[signedOutReason]}
            </p>
          ) : null}

          <form className="sign-in__form" noValidate onSubmit={(e) => void onSubmit(e)}>
            {fixed === null ? (
              <TextField
                ref={usernameRef}
                label="Username"
                name="username"
                type="text"
                value={typed}
                error={usernameError}
                readOnly={busy}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                onChange={(e) => {
                  setTyped(e.target.value);
                  setUsernameError(null);
                }}
                onBlur={() => setTyped((t) => t.trim().toLowerCase())}
              />
            ) : (
              <>
                {/* Lets a password manager pair the password with the account; not for people. */}
                <input
                  className="sr-only"
                  type="text"
                  name="username"
                  autoComplete="username"
                  value={fixed}
                  readOnly
                  tabIndex={-1}
                  aria-hidden="true"
                />
                <div className="sign-in__remembered">
                  <p>
                    Signed out as <strong>{fixed}</strong>
                  </p>
                  <button type="button" className="link-button" onClick={() => setErasing(true)}>
                    Not you? Erase this browser
                  </button>
                </div>
              </>
            )}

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

            <div className="sign-in__code">
              <p className="sign-in__code-hint">Two-step login: enter the 6-digit code from your authenticator app.</p>
              <CodeBoxes label="Authenticator code" value={code} onChange={setCode} disabled={busy} />
            </div>

            {failure === null ? null : (
              <div className="sign-in__error" role="alert">
                <p>{failure.text}</p>
                {failure.erase === true ? (
                  <button type="button" className="link-button" onClick={() => setErasing(true)}>
                    Erase this browser
                  </button>
                ) : null}
              </div>
            )}

            <Button type="submit" variant="primary" block busy={busy} disabled={!canSubmit}>
              {busy ? 'Signing in…' : 'Continue'}
            </Button>
          </form>

          <div className="sign-in__links">
            <Link to="/create">Create account</Link>
          </div>
        </section>
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </main>
  );
}
