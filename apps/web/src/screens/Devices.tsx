import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import type { DeviceListing } from '@orbit/client-core';
import { describeError, errorCode } from '../app/errors';
import { useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { Pill } from '../ui/Pill';
import { Sheet } from '../ui/Sheet';
import { TextField } from '../ui/TextField';

type Device = DeviceListing['devices'][number];
type Load =
  | { kind: 'loading' }
  | { kind: 'failed'; text: string }
  | { kind: 'ready'; devices: readonly Device[]; listed: readonly number[] | null };

/** After "Link": how often and for how long the list is read to see the new browser join it. */
export const LINK_POLL_MS = 2500;
export const LINK_POLL_LIMIT_MS = 60_000;

type LinkState =
  | { kind: 'idle' }
  | { kind: 'sending' }
  | { kind: 'sent'; deviceId: number }
  | { kind: 'linked' }
  | { kind: 'error'; text: string };

const LINK_NOT_FOUND_TEXT = 'No device is waiting with that code. Check it and try again.';

const addedOn = (at: number): string => new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' }).format(at);

/**
 * Devices (spec §4.8): this device, marked, and the account's other devices with the day each was added and a Remove
 * button behind a confirmation. The list comes from `devices.list`, which verifies it against the account's own key: a
 * list that does not verify (or cannot be read) is an error with "Try again", never an empty list. A device that the
 * signed list does not name yet reads "Waiting to link". "Link a device" takes the code a new browser shows; the code
 * is read from the field when the form is submitted and is never kept.
 */
export function Devices(): JSX.Element {
  const { client } = useSession();
  const titleId = useId();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [removing, setRemoving] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [link, setLink] = useState<LinkState>({ kind: 'idle' });
  const codeRef = useRef<HTMLInputElement>(null);
  const linkingRef = useRef(false);
  /** Bumped by every new link and on unmount: a poll of an earlier link ends when it no longer matches. */
  const generation = useRef(0);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);

  const refresh = useCallback(async (): Promise<void> => {
    setLoad({ kind: 'loading' });
    try {
      const listing = await client.devices.list();
      if (alive.current) setLoad({ kind: 'ready', devices: listing.devices, listed: listing.list?.deviceIds ?? null });
    } catch (e) {
      if (alive.current) setLoad({ kind: 'failed', text: describeError(e) });
    }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
      generation.current += 1;
      clearTimeout(pollTimer.current);
    };
  }, [refresh]);

  /** Reads the list every `LINK_POLL_MS` for up to `LINK_POLL_LIMIT_MS` until the new device is named in it. */
  const watchLink = (deviceId: number): void => {
    let waited = 0;
    const mine = ++generation.current;
    const current = (): boolean => alive.current && generation.current === mine;
    const tick = (): void => {
      pollTimer.current = setTimeout(() => {
        waited += LINK_POLL_MS;
        client.devices.list().then(
          (listing) => {
            if (!current()) return;
            setLoad({ kind: 'ready', devices: listing.devices, listed: listing.list?.deviceIds ?? null });
            if (listing.list?.deviceIds.includes(deviceId) === true) setLink({ kind: 'linked' });
            else if (waited < LINK_POLL_LIMIT_MS) tick();
          },
          () => {
            if (current() && waited < LINK_POLL_LIMIT_MS) tick();
          },
        );
      }, LINK_POLL_MS);
    };
    tick();
  };

  const submitLink = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const field = codeRef.current;
    const code = field?.value ?? '';
    if (linkingRef.current || code.trim() === '') return;
    linkingRef.current = true;
    clearTimeout(pollTimer.current);
    generation.current += 1;
    setLink({ kind: 'sending' });
    client.devices.approveLink(code).then(
      ({ deviceId }) => {
        linkingRef.current = false;
        if (field !== null) field.value = '';
        if (!alive.current) return;
        setLink({ kind: 'sent', deviceId });
        watchLink(deviceId);
      },
      (err: unknown) => {
        linkingRef.current = false;
        if (!alive.current) return;
        setLink({ kind: 'error', text: errorCode(err) === 'link_not_found' ? LINK_NOT_FOUND_TEXT : describeError(err) });
        field?.focus();
      },
    );
  };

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
      setLoad((l) => (l.kind === 'ready' ? { ...l, devices: l.devices.filter((d) => d.id !== device.id) } : l));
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
                <>
                  {load.listed !== null && !load.listed.includes(d.id) ? <Pill>Waiting to link</Pill> : null}
                  <Button variant="danger" aria-label={`Remove device ${d.id}`} onClick={() => setRemoving(d)}>
                    Remove
                  </Button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <form className="device-link" onSubmit={submitLink}>
        <h2 className="device-link__title">Link a device</h2>
        <p className="settings__hint">On the new browser, choose &ldquo;Link this browser&rdquo; and type the code it shows here.</p>
        <TextField
          ref={codeRef}
          label="Code from the new browser"
          name="link-code"
          type="text"
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          readOnly={link.kind === 'sending'}
        />
        {link.kind === 'error' ? (
          <p className="page__error" role="alert">
            {link.text}
          </p>
        ) : link.kind === 'sent' ? (
          <p className="page__status" role="status">
            Sent. The new browser finishes on its own.
          </p>
        ) : link.kind === 'linked' ? (
          <p className="page__status" role="status">
            Linked
          </p>
        ) : null}
        <Button type="submit" busy={link.kind === 'sending'}>
          Link
        </Button>
      </form>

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
