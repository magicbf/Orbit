import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react';
import type { DeviceListing } from '@orbit/client-core';
import { describeError } from '../app/errors';
import { useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { Pill } from '../ui/Pill';
import { Sheet } from '../ui/Sheet';

type Device = DeviceListing['devices'][number];
type Load = { kind: 'loading' } | { kind: 'failed'; text: string } | { kind: 'ready'; devices: readonly Device[] };

const addedOn = (at: number): string => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' }).format(at);

/**
 * Devices (spec §4.8): this device, marked, and the account's other devices with the day each was added and a Remove
 * button behind a confirmation. The list comes from `devices.list`, which verifies it against the account's own key: a
 * list that does not verify (or cannot be read) is an error with "Try again", never an empty list. Linking another
 * device is not available yet and the page says so.
 */
export function Devices(): JSX.Element {
  const { client } = useSession();
  const titleId = useId();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [removing, setRemoving] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(async (): Promise<void> => {
    setLoad({ kind: 'loading' });
    try {
      const listing = await client.devices.list();
      if (alive.current) setLoad({ kind: 'ready', devices: listing.devices });
    } catch (e) {
      if (alive.current) setLoad({ kind: 'failed', text: describeError(e) });
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  const close = (): void => {
    if (busy) return;
    setRemoving(null);
    setRemoveError(null);
  };

  const confirm = async (device: Device): Promise<void> => {
    setBusy(true);
    setRemoveError(null);
    try {
      await client.devices.remove(device.id);
      if (!alive.current) return;
      setLoad((l) => (l.kind === 'ready' ? { kind: 'ready', devices: l.devices.filter((d) => d.id !== device.id) } : l));
      setRemoving(null);
    } catch (e) {
      if (alive.current) setRemoveError(describeError(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <section className="page devices" aria-labelledby={titleId}>
      <h1 id={titleId} className="page__title">
        Devices
      </h1>
      <p className="page__lead">The devices that are signed in to your account.</p>

      {load.kind === 'loading' ? (
        <p className="page__status" role="status">
          Loading devices…
        </p>
      ) : load.kind === 'failed' ? (
        <div className="page__problem">
          <p role="alert">{load.text}</p>
          <Button onClick={() => void refresh()}>Try again</Button>
        </div>
      ) : (
        <ul className="device-list" aria-label="Your devices">
          {load.devices.map((d) => (
            <li key={d.id} className="device-row">
              <div className="device-row__text">
                <span className="device-row__name">Device {d.id}</span>
                <span className="device-row__meta">Added {addedOn(d.createdAt)}</span>
              </div>
              {d.self ? (
                <Pill tone="accent">This device</Pill>
              ) : (
                <Button variant="danger" aria-label={`Remove device ${d.id}`} onClick={() => setRemoving(d)}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      <p className="page__note">Linking another device is coming later.</p>

      <Sheet
        open={removing !== null}
        onClose={close}
        title={removing === null ? '' : `Remove device ${removing.id}?`}
        description="It will be signed out and no longer receive your messages. You cannot undo this."
      >
        {removeError === null ? null : (
          <p className="page__error" role="alert">
            {removeError}
          </p>
        )}
        <div className="dialog__actions">
          <Button onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" busy={busy} onClick={() => removing !== null && void confirm(removing)}>
            Remove
          </Button>
        </div>
      </Sheet>
    </section>
  );
}
