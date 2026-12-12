import { useId, useState, type JSX } from 'react';
import { describeError } from '../app/errors';
import { useBlocked, useSession } from '../app/hooks';
import { Button } from '../ui/Button';

/** Settings: the people you blocked, each with Unblock. Nothing at all while the list is empty. */
export function BlockedSection(): JSX.Element | null {
  const { client } = useSession();
  const { names, refresh } = useBlocked();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  if (names.length === 0) return null;

  const unblock = async (name: string): Promise<void> => {
    if (busy !== null) return;
    setBusy(name);
    setError(null);
    try {
      await client.contacts.unblock(name);
    } catch (e) {
      setError(describeError(e));
    }
    await refresh();
    setBusy(null);
  };

  return (
    <section className="settings__group" aria-labelledby={titleId}>
      <h2 id={titleId}>Blocked people</h2>
      <p className="settings__hint">Blocked people can&apos;t message you. They aren&apos;t told.</p>
      {error === null ? null : (
        <p className="page__error" role="alert">
          {error}
        </p>
      )}
      <ul className="blocked-list">
        {names.map((name) => (
          <li key={name} className="blocked-list__item">
            <span className="blocked-list__name">{name}</span>
            <Button aria-label={`Unblock ${name}`} busy={busy === name} disabled={busy !== null} onClick={() => void unblock(name)}>
              Unblock
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
