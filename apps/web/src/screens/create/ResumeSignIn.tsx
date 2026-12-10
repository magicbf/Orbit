import { useId, type JSX } from 'react';
import { SignInForm } from '../SignInForm';

/**
 * A resumed sign-up that already went through on the server (the confirmation's reply was lost, so this browser still
 * holds the pending record and every confirm is refused): sign in instead. client-core `login` rebuilds the account
 * from the pending record; then the session boots and `/` opens (spec §4.6 "if sign-up already completed, offers
 * sign-in").
 */
export function ResumeSignIn({ onBack, onErase }: { onBack(): void; onErase(): void }): JSX.Element {
  const titleId = `${useId()}-title`;
  return (
    <section className="create__card" aria-labelledby={titleId}>
      <h1 id={titleId} tabIndex={-1}>
        Sign in to your new account
      </h1>
      <p className="create__lead">
        If your sign-up already went through, sign in with the username and password you chose and a code from your
        authenticator app.
      </p>
      <SignInForm fixed={null} onErase={onErase} />
      <button type="button" className="link-button create__start-over" onClick={onBack}>
        Back to finishing sign-up
      </button>
    </section>
  );
}
