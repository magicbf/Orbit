import { useEffect, useId, useState, type JSX } from 'react';
import { useNavigate } from 'react-router';
import { useAppActions } from '../app/AppProviders';
import { describeError } from '../app/errors';
import { useSession, useSessionState } from '../app/hooks';
import { requestPersistence, type Persistence } from '../app/persist';
import { AppearanceControls } from '../ui/AppearanceControls';
import { Button } from '../ui/Button';
import { StorageUnreadableError } from '../storage/errors';
import { BackupSection } from './BackupSection';
import { BlockedSection } from './BlockedSection';
import { PrivacySection } from './PrivacySection';
import { EraseDialog } from '../ui/EraseDialog';

/**
 * Settings (spec §4.7, §4.8): Appearance, Account (username, Sign out, whether the browser keeps Orbit's data) and the
 * Danger zone (Erase this browser). Sign out keeps the keys and messages on this browser; the sign-in screen then
 * remembers the username (the session reads it back from the client's account status; the password is never kept).
 */
export function Settings(): JSX.Element {
  const session = useSession();
  const { username } = useSessionState();
  const { erase } = useAppActions();
  const navigate = useNavigate();
  const titleId = useId();
  const [persistence, setPersistence] = useState<Persistence>('unknown');
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [erasing, setErasing] = useState(false);

  useEffect(() => {
    let alive = true;
    void requestPersistence().then((p) => {
      if (alive) setPersistence(p);
    });
    return () => {
      alive = false;
    };
  }, []);

  const signOut = async (): Promise<void> => {
    setSigningOut(true);
    setSignOutError(null);
    try {
      await session.client.account.logout();
      // Leave the page first: the sign-in that follows is not a deep link to Settings.
      navigate('/', { replace: true });
    } catch (e) {
      setSignOutError(describeError(e));
      setSigningOut(false);
      return;
    }
    try {
      // Reads the account back: signed out, identity kept, username remembered.
      await session.boot();
    } catch (e) {
      // The page is gone and the client is signed out: the shell shows the storage screen instead of a stale chat list.
      session.setPhase('storage_unreadable', { unreadableReason: e instanceof StorageUnreadableError ? e.reason : 'unavailable' });
    }
  };

  return (
    <section className="page settings" aria-labelledby={titleId}>
      <h1 id={titleId} className="page__title">
        Settings
      </h1>

      <section className="settings__group" aria-labelledby={`${titleId}-appearance`}>
        <h2 id={`${titleId}-appearance`}>Appearance</h2>
        <AppearanceControls />
      </section>

      <PrivacySection />

      <section className="settings__group" aria-labelledby={`${titleId}-account`}>
        <h2 id={`${titleId}-account`}>Account</h2>
        {username === undefined ? null : (
          <p className="settings__row">
            <span className="settings__label">Username</span>
            <span className="settings__value">{username}</span>
          </p>
        )}
        <p className="settings__hint">Signing out keeps your keys, contacts and messages on this browser. You sign in again with your password and code.</p>
        {signOutError === null ? null : (
          <p className="page__error" role="alert">
            {signOutError}
          </p>
        )}
        <Button busy={signingOut} onClick={() => void signOut()}>
          Sign out
        </Button>
        {persistence === 'kept' ? (
          <p className="settings__hint">Your data is kept safe from automatic clean-up by this browser.</p>
        ) : persistence === 'refused' ? (
          <p className="settings__hint settings__hint--warn">
            This browser did not agree to keep Orbit’s data. It may clear it when the device runs low on space, which would remove your keys and messages from this browser. Installing Orbit to your home screen or using it often can help.
          </p>
        ) : null}
      </section>

      <BackupSection />

      <BlockedSection />

      <section className="settings__group settings__group--danger" aria-labelledby={`${titleId}-danger`}>
        <h2 id={`${titleId}-danger`}>Danger zone</h2>
        <p className="settings__hint">Erasing removes your keys, contacts and messages from this browser and signs this device out.</p>
        <Button variant="danger" onClick={() => setErasing(true)}>
          Erase this browser…
        </Button>
      </section>

      <EraseDialog open={erasing} onCancel={() => setErasing(false)} onErase={erase} />
    </section>
  );
}
