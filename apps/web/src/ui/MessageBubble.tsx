import { OrbitError, type Message, type OrbitErrorCode } from '@orbit/client-core';
import { useState, type JSX } from 'react';
import { describeError, ERROR_TEXTS } from '../app/errors';
import { usePhotoUrl, useSession } from '../app/hooks';
import { PhotoViewer } from '../screens/PhotoViewer';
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

/** The longest the bubble's photo is drawn wide, in CSS pixels. */
const PHOTO_MAX_WIDTH = 280;

/** The photo of a message in its four states; a ready photo opens the full-screen viewer. */
function PhotoBlock({ message: m, peer }: { message: Message; peer: string }): JSX.Element {
  const session = useSession();
  const photo = m.photo as NonNullable<Message['photo']>;
  const url = usePhotoUrl(m.id, photo.state);
  const [viewing, setViewing] = useState(false);
  const alt = m.direction === 'out' ? 'Your photo' : `Photo from ${peer}`;
  const box = { width: Math.min(photo.width, PHOTO_MAX_WIDTH), aspectRatio: `${photo.width} / ${photo.height}` };
  if (photo.state === 'failed') {
    return (
      <div className="bubble__photo bubble__photo--note" style={box}>
        <span>Photo didn’t load</span>
        <Button variant="secondary" onClick={() => void session.client.retryPhoto(m.id).catch(() => {})}>
          Retry
        </Button>
      </div>
    );
  }
  if (photo.state === 'request') {
    return (
      <div className="bubble__photo bubble__photo--note" style={box}>
        <span>Photo</span>
      </div>
    );
  }
  return (
    <div className="bubble__photo" style={box}>
      {photo.state === 'downloading' ? <span className="sr-only">Loading photo…</span> : null}
      {url === null ? null : (
        <button type="button" className="bubble__photo-open" aria-label="Open photo" onClick={() => setViewing(true)}>
          <img src={url} alt={alt} width={photo.width} height={photo.height} />
        </button>
      )}
      {viewing && url !== null ? <PhotoViewer url={url} alt={alt} at={m.at} onClose={() => setViewing(false)} /> : null}
    </div>
  );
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
      {m.photo === undefined ? null : <PhotoBlock message={m} peer={peer} />}
      {m.body === '' && m.photo !== undefined ? null : (
        <p className="bubble__text" dir="auto">
          {m.body}
        </p>
      )}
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
