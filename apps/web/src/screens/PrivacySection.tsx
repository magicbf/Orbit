import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react';
import { describeError } from '../app/errors';
import { useSession } from '../app/hooks';
import { Switch } from '../ui/AppearanceControls';

interface Privacy {
  readReceipts: boolean;
  typing: boolean;
}

/** Settings: Privacy. The two switches live in client-core (synced to own devices); a change there refreshes them. */
export function PrivacySection(): JSX.Element {
  const { client } = useSession();
  const titleId = useId();
  const [value, setValue] = useState<Privacy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const latest = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    const n = ++latest.current;
    try {
      const next = await client.settings.get();
      if (alive.current && n === latest.current) setValue({ readReceipts: next.readReceipts, typing: next.typing });
    } catch {
      // The switches shown stay; the next change reads again.
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const off = client.on('settingsChanged', () => void refresh());
    return () => {
      alive.current = false;
      off();
    };
  }, [client, refresh]);

  const change = async (patch: Partial<Privacy>): Promise<void> => {
    setError(null);
    try {
      await client.settings.set(patch);
    } catch (e) {
      setError(describeError(e));
    }
    await refresh();
  };

  return (
    <section className="settings__group" aria-labelledby={titleId}>
      <h2 id={titleId}>Privacy</h2>
      {error === null ? null : (
        <p className="page__error" role="alert">
          {error}
        </p>
      )}
      <Switch
        label="Send read receipts"
        hint="When this is off, you don't see when others read your messages either."
        checked={value?.readReceipts ?? true}
        onChange={(readReceipts) => void change({ readReceipts })}
      />
      <Switch label="Show typing" hint="" checked={value?.typing ?? true} onChange={(typing) => void change({ typing })} />
    </section>
  );
}
