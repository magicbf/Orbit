import { OrbitError, type Message, type OrbitErrorCode } from '@orbit/client-core';
import type { JSX } from 'react';
import { describeError, ERROR_TEXTS } from '../app/errors';
import { formatClock } from '../app/time';
import { Button } from './Button';
import { DeliveryMark } from './DeliveryMark';

const WAITING_FOR_KEY = 'Waiting until you review their new key.';
const WAITING_TO_RETRY = 'Could not reach the server. Trying again shortly.';
const REFUSED = 'The server refused this message.';
const NOT_SENT = 'This message could not be sent.';

/** Why an own message waits or failed, in words ('rejected' is client-core's own reason, the rest are error codes). */
export function reasonText(status: 'queued' | 'failed', reason: string | undefined): string | null {
  if (reason === undefined) return null;
  if (reason === 'rejected') return REFUSED;
  if (status === 'queued') return reason === 'identity_changed' ? WAITING_FOR_KEY : WAITING_TO_RETRY;
  return Object.hasOwn(ERROR_TEXTS, reason) ? describeError(new OrbitError(reason as OrbitErrorCode)) : NOT_SENT;
}

export interface MessageBubbleProps {
  message: Message;
  /** The other person's username (names an incoming bubble). */
  peer: string;
  onRetry(id: string): void;
  onDiscard(id: string): void;
}

/**
 * One message. The text is rendered as text only (no link detection, no markup), `dir="auto"` so right-to-left text
 * lays out right; long words wrap (CSS). The accessible name is "You, 18:33, sent" or "bob, 18:31".
 */
export function MessageBubble({ message: m, peer, onRetry, onDiscard }: MessageBubbleProps): JSX.Element {
  const time = formatClock(m.at);
  const own = m.direction === 'out';
  const status = m.status === 'failed' ? 'failed' : m.status === 'queued' ? 'queued' : m.status === 'read' ? 'read' : 'sent';
  const state = status === 'failed' ? 'failed to send' : status === 'queued' ? 'waiting to send' : status === 'read' ? 'read' : 'sent';
  const name = own ? `You, ${time}, ${state}` : `${peer}, ${time}`;
  const why = own && (status === 'queued' || status === 'failed') ? reasonText(status, m.reason) : null;
  return (
    <article className={`bubble ${own ? 'bubble--out' : 'bubble--in'}${status === 'failed' ? ' bubble--failed' : ''}`} aria-label={name}>
      <p className="bubble__text" dir="auto">
        {m.body}
      </p>
      <div className="bubble__meta">
        <time dateTime={new Date(m.at).toISOString()}>{time}</time>
        {own ? <DeliveryMark status={status} /> : null}
      </div>
      {why === null ? null : <p className={`bubble__why${status === 'failed' ? ' bubble__why--failed' : ''}`}>{why}</p>}
      {own && status === 'failed' ? (
        <div className="bubble__actions">
          <Button variant="secondary" onClick={() => onRetry(m.id)}>
            Retry
          </Button>
          <Button variant="ghost" onClick={() => onDiscard(m.id)}>
            Discard
          </Button>
        </div>
      ) : null}
    </article>
  );
}
