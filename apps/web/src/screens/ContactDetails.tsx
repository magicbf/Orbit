import { useState, type JSX } from 'react';
import { useIdentity } from '../app/hooks';
import { Avatar } from '../ui/Avatar';
import { Fingerprint } from '../ui/Fingerprint';
import { Pill } from '../ui/Pill';
import { Sheet } from '../ui/Sheet';
import { SafetyCodeSheet } from './SafetyCodeSheet';
import { Button } from '../ui/Button';

export interface ContactDetailsProps {
  username: string;
  /** Given: shown as a full-screen sheet (phone) that this closes. Omitted: plain content for the right column. */
  onClose?: () => void;
}

/** What is known of a contact: avatar, name, the key state and the pinned fingerprint. */
export function ContactDetails({ username, onClose }: ContactDetailsProps): JSX.Element {
  if (onClose === undefined) {
    return (
      <aside className="contact" aria-label="Contact details">
        <h2 className="contact__title">Contact details</h2>
        <Body username={username} />
      </aside>
    );
  }
  return (
    <Sheet open onClose={onClose} title="Contact details">
      <Body username={username} />
    </Sheet>
  );
}

function Body({ username }: { username: string }): JSX.Element {
  const { status } = useIdentity(username);
  const [codeOpen, setCodeOpen] = useState(false);
  const state =
    status === null
      ? ''
      : status.state === 'changed'
        ? 'Key changed'
        : status.state === 'trusted'
          ? 'Key pinned on first message'
          : status.state === 'request'
            ? 'Message request'
            : status.state === 'blocked'
              ? 'Blocked'
              : 'No key yet';
  return (
    <div className="contact__body">
      <Avatar username={username} size={72} />
      <p className="contact__name" dir="auto">
        @{username}
      </p>
      <p className="contact__state">{state}</p>
      {status?.identityKey === undefined ? null : <Fingerprint label="Pinned key" identityKey={status.identityKey} />}
      {status?.verified === true ? <Pill tone="success">Verified</Pill> : null}
      {status?.state === 'trusted' ? (
        <Button variant="secondary" onClick={() => setCodeOpen(true)}>
          {status.verified ? 'Safety code' : 'Verify safety code'}
        </Button>
      ) : null}
      <SafetyCodeSheet username={username} open={codeOpen} onClose={() => setCodeOpen(false)} />
    </div>
  );
}
