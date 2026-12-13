import { normalizeUsername } from '@orbit/protocol';
import type { Message } from '@orbit/client-core';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { Navigate, useNavigate, useParams } from 'react-router';
import { describeError } from '../app/errors';
import { useRequests, useSession } from '../app/hooks';
import { formatTime } from '../app/time';
import { Avatar } from '../ui/Avatar';
import { Button } from '../ui/Button';
import { useFocusTrap } from '../ui/useFocusTrap';

/** How many of a request's messages are read (the client keeps at most 20 per request). */
const READ_LIMIT = 50;

/** `/requests/:username`: a stranger's first messages, to read and decide on. */
export function RequestView({ titleLevel = 2 }: { titleLevel?: 1 | 2 } = {}): JSX.Element {
  const { username: param = '' } = useParams();
  const name = normalizeUsername(param);
  if (name === null) return <Navigate to="/" replace />;
  // Keyed: nothing of the previous request (its error, its dialog) carries over.
  return <RequestBody key={name} username={name} titleLevel={titleLevel} />;
}

function RequestBody({ username, titleLevel }: { username: string; titleLevel: 1 | 2 }): JSX.Element | null {
  const Title = titleLevel === 1 ? 'h1' : 'h2';
  const session = useSession();
  const navigate = useNavigate();
  const { requests, loaded } = useRequests();
  const entry = requests.find((r) => r.username === username);
  const [messages, setMessages] = useState<readonly Message[]>([]);
  const [busy, setBusy] = useState<'accept' | 'delete' | 'block' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocking, setBlocking] = useState(false);
  const titleId = useId();
  // The newest message changes when the sender writes again.
  const newest = entry?.last?.id;

  useEffect(() => {
    let alive = true;
    session.client.messages(username, { limit: READ_LIMIT }).then(
      (list) => {
        if (alive) setMessages(list);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [session, username, newest]);

  const act = async (kind: 'accept' | 'delete' | 'block'): Promise<void> => {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'accept') await session.client.requests.accept(username);
      else if (kind === 'delete') await session.client.requests.delete(username);
      else await session.client.contacts.block(username);
    } catch (e) {
      setError(describeError(e));
      setBusy(null);
      setBlocking(false);
      return;
    }
    navigate('/', { replace: true });
  };

  // The request is gone (decided on another device, or never there): nothing to show.
  if (loaded && entry === undefined && busy === null) return <Navigate to="/" replace />;

  const now = session.now();
  return (
    <section className="request-view" aria-labelledby={titleId}>
      <header className="request-view__head">
        <Avatar username={username} size={44} />
        <Title id={titleId} className="request-view__title">
          {username}
        </Title>
      </header>
      <ul className="request-view__messages" aria-label={`Messages from ${username}`}>
        {messages.map((m) => (
          <li key={m.id} className="request-view__message">
            {m.photo === undefined ? null : <p className="request-view__text">Photo</p>}
            {m.photo !== undefined && m.body === '' ? null : (
              <p className="request-view__text" dir="auto">
                {m.body}
              </p>
            )}
            <time className="request-view__time" dateTime={new Date(m.at).toISOString()}>
              {formatTime(m.at, now)}
            </time>
          </li>
        ))}
      </ul>
      <p className="request-view__hint">Accepting lets {username} message you like a contact.</p>
      {error === null ? null : (
        <p className="page__error" role="alert">
          {error}
        </p>
      )}
      <div className="request-view__actions">
        <Button variant="primary" busy={busy === 'accept'} disabled={busy !== null} onClick={() => void act('accept')}>
          Accept
        </Button>
        <Button busy={busy === 'delete'} disabled={busy !== null} onClick={() => void act('delete')}>
          Delete
        </Button>
        <Button variant="danger" disabled={busy !== null} onClick={() => setBlocking(true)}>
          Block
        </Button>
      </div>
      {blocking ? <BlockDialog username={username} busy={busy === 'block'} onCancel={() => setBlocking(false)} onBlock={() => void act('block')} /> : null}
    </section>
  );
}

/** "Block <name>?": a modal confirmation. Focus moves in and stays in; Escape and Cancel close it. */
function BlockDialog({
  username,
  busy,
  onCancel,
  onBlock,
}: {
  username: string;
  busy: boolean;
  onCancel(): void;
  onBlock(): void;
}): JSX.Element {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useFocusTrap(ref, { initialFocus: cancel, onEscape: () => (busy ? undefined : onCancel()) });
  return createPortal(
    <div className="dialog-backdrop">
      <div ref={ref} className="dialog" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} aria-describedby={`${id}-desc`}>
        <h2 id={`${id}-title`}>Block {username}?</h2>
        <p id={`${id}-desc`}>They won&apos;t be able to message you. They aren&apos;t told.</p>
        <div className="dialog__actions">
          <Button ref={cancel} onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" busy={busy} disabled={busy} onClick={onBlock}>
            Block
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
