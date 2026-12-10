import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { Link, useNavigate } from 'react-router';
import { useAppActions } from '../app/AppProviders';
import { useSession, useSessionState } from '../app/hooks';
import { Button, buttonClass } from '../ui/Button';
import { EraseDialog } from '../ui/EraseDialog';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';
import { StepAccount, type Begun } from './create/StepAccount';
import { StepAuthenticator } from './create/StepAuthenticator';
import { StepRecovery } from './create/StepRecovery';

/**
 * Where the sign-up is. The secrets of `signUpBegin` are held here only for the steps that show them: the TOTP secret
 * in `authenticator`, the recovery code from there to `recovery`. Each step change replaces the object, so the secret
 * goes when step 2 is left and the code when this screen unmounts (after Finish, or by leaving the route).
 */
type Step =
  | { kind: 'account' }
  | { kind: 'authenticator'; totp: { secret: string; otpauthUri: string }; recoveryCode: string }
  | { kind: 'resume' }
  | { kind: 'recovery'; recoveryCode: string | null };

const STEPS = ['Account', 'Authenticator', 'Recovery code'] as const;

function stepIndex(kind: Step['kind']): number {
  return kind === 'account' ? 0 : kind === 'recovery' ? 2 : 1;
}

function StepList({ current }: { current: number }): JSX.Element {
  return (
    <ol className="create__steps" aria-label="Sign-up steps">
      {STEPS.map((name, i) => (
        <li
          key={name}
          className={`create__step${i < current ? ' create__step--done' : ''}${i === current ? ' create__step--current' : ''}`}
          aria-current={i === current ? 'step' : undefined}
        >
          <span className="create__step-dot" aria-hidden="true">
            {i < current ? '✓' : i + 1}
          </span>
          <span className="create__step-name">{name}</span>
          {i < current ? <span className="sr-only"> (done)</span> : null}
        </li>
      ))}
    </ol>
  );
}

/** The store already holds an account (spec §4.4): one account per browser profile, erase to make another. */
function AccountExists({ username }: { username: string }): JSX.Element {
  const { erase } = useAppActions();
  const titleId = `${useId()}-title`;
  const [erasing, setErasing] = useState(false);
  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId}>This browser already has an account</h1>
      <p>
        This browser holds the account <strong>{username}</strong>.
      </p>
      <p>
        Orbit keeps one account per browser profile, so a new account can be created here only after erasing this one.
        Erasing removes its keys, contacts and messages from this browser, and it cannot be signed into again until
        account recovery exists.
      </p>
      <div className="create__actions">
        <Link className={buttonClass({ variant: 'primary', block: true })} to="/">
          Sign in as {username}
        </Link>
        <Button variant="danger" block onClick={() => setErasing(true)}>
          Erase this browser
        </Button>
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </section>
  );
}

/**
 * Create account (spec §4.6), route `/create`: Account (username and password, `signUpBegin`), Authenticator (QR code
 * and manual key, `signUpConfirm`), Recovery code (shown once; Finish runs `session.boot()` and opens `/`). A reload
 * during step 2 finds `pending_signup` and resumes it: the password is asked again and the QR code is not shown (its
 * secret was never stored). The password typed in step 1 is kept in a ref (never state, URL or storage) until
 * `signUpConfirm` succeeds or this screen unmounts.
 */
export function CreateAccount(): JSX.Element {
  const session = useSession();
  const { phase, username: held } = useSessionState();
  const { erase } = useAppActions();
  const navigate = useNavigate();
  const [stored, setStep] = useState<Step>({ kind: 'account' });
  const [username, setUsername] = useState<string | null>(null);
  const [erasing, setErasing] = useState(false);
  const password = useRef<string | null>(null);
  const mounted = useRef(true);
  const layoutRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      password.current = null;
    };
  }, []);

  // A pending sign-up found by the boot (a reload during step 2) continues at step 2 without the secret.
  const step: Step = stored.kind === 'account' && phase === 'pending_signup' ? { kind: 'resume' } : stored;

  // Focus follows the step (not on the first render): the new step's heading, so it is announced.
  const shownKind = useRef(step.kind);
  useEffect(() => {
    if (shownKind.current === step.kind) return;
    shownKind.current = step.kind;
    layoutRef.current?.querySelector<HTMLElement>('h1')?.focus();
  }, [step.kind]);

  const onBegun = (b: Begun): void => {
    password.current = b.password;
    setUsername(b.username);
    setStep({ kind: 'authenticator', totp: b.totp, recoveryCode: b.recoveryCode });
    // The app learns of the pending sign-up (a later visit to `/` comes back here); not signed in yet.
    void session.boot().catch(() => {});
  };

  const onConfirmed = (): void => {
    password.current = null;
    setStep((s) => ({ kind: 'recovery', recoveryCode: s.kind === 'authenticator' ? s.recoveryCode : null }));
  };

  const onFinish = async (): Promise<void> => {
    // The session enters `signed_in` only by reading the status again: it loads the chats and starts the client.
    await session.boot();
    if (!mounted.current) return;
    setStep({ kind: 'recovery', recoveryCode: null });
    navigate('/', { replace: true });
  };

  const exists = step.kind === 'account' && phase === 'signed_out' && held !== undefined;

  let body: JSX.Element;
  if (exists) {
    body = <AccountExists username={held} />;
  } else if (step.kind === 'account') {
    body = <StepAccount onBegun={onBegun} />;
  } else if (step.kind === 'authenticator' || step.kind === 'resume') {
    body = (
      <StepAuthenticator
        key={step.kind}
        totp={step.kind === 'authenticator' ? step.totp : null}
        password={() => password.current}
        onConfirmed={onConfirmed}
        {...(step.kind === 'resume' ? { onStartOver: () => setErasing(true) } : {})}
      />
    );
  } else {
    body = <StepRecovery recoveryCode={step.recoveryCode} username={username} onFinish={onFinish} />;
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
          {exists ? null : <StepList current={stepIndex(step.kind)} />}
        </header>
        {body}
        {step.kind === 'account' && !exists ? (
          <p className="create__links">
            Already have an account? <Link to="/">Sign in</Link>
          </p>
        ) : null}
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </main>
  );
}
