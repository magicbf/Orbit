import { useId, useState, type JSX } from 'react';
import { Link } from 'react-router';
import { useAppActions } from '../app/AppProviders';
import { useSessionState } from '../app/hooks';
import type { SessionState } from '../app/session';
import { EraseDialog } from '../ui/EraseDialog';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';
import { IconLock } from '../ui/icons';
import { Pill } from '../ui/Pill';
import { SignInForm } from './SignInForm';

const SIGNED_OUT_TEXT: Record<NonNullable<SessionState['signedOutReason']>, string> = {
  revoked: 'This device was signed out from another device. Sign in again to continue.',
  replaced: 'You were signed out. Sign in again to continue.',
  signed_out: 'You were signed out. Sign in again to continue.',
  link_expired: "This browser wasn't linked in time. Sign in again to get a new code.",
};

/**
 * Sign in (spec §4.4, §4.6): the brand (a panel on wide screens, on top on phones) and a card with username, password
 * and the 6-digit authenticator code. Text always sits on an opaque surface, never on the stars.
 *
 * The password is read from its input when the form is sent and never held in state (state only knows whether the
 * field is filled); after a failure the password and the code are cleared (a network failure keeps them: nothing was
 * checked). When the browser remembers the account (`signed_out` with a username) the username is fixed.
 */
export function SignIn(): JSX.Element {
  const { phase, username: remembered, signedOutReason } = useSessionState();
  const { erase } = useAppActions();
  const titleId = `${useId()}-title`;
  const fixed = phase === 'signed_out' && remembered !== undefined ? remembered : null;
  const [erasing, setErasing] = useState(false);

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

          <SignInForm fixed={fixed} onErase={() => setErasing(true)} />

          <div className="sign-in__links">
            <Link to="/recover">Forgot your password or lost your authenticator?</Link>
            <Link to="/create">Create account</Link>
          </div>
        </section>
      </div>
      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </main>
  );
}
