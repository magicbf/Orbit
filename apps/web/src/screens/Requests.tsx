import { useId, type JSX } from 'react';
import { Link, useMatch } from 'react-router';
import { useRequests, useSession, type RequestEntry } from '../app/hooks';
import { formatTime } from '../app/time';
import { Avatar } from '../ui/Avatar';
import { UnreadBadge } from '../ui/UnreadBadge';

/** One request as a row: avatar, name, time of the newest message, its first line and, for more than one, how many. */
function RequestRow({ entry, now, open }: { entry: RequestEntry; now: number; open: boolean }): JSX.Element {
  const { username, last, count } = entry;
  return (
    <Link
      to={`/requests/${encodeURIComponent(username)}`}
      className={open ? 'chat-row chat-row--open' : 'chat-row'}
      aria-current={open ? 'page' : undefined}
    >
      <Avatar username={username} size={44} />
      <span className="chat-row__text">
        <span className="chat-row__top">
          <span className="chat-row__name">{username}</span>
          {last === null ? null : (
            <time className="chat-row__time" dateTime={new Date(last.at).toISOString()}>
              {formatTime(last.at, now)}
            </time>
          )}
        </span>
        <span className="chat-row__bottom">
          <span className="chat-row__preview" dir="auto">
            {last === null ? null : last.body === '' && last.photo !== undefined ? 'Photo' : last.body}
          </span>
          {count > 1 ? <UnreadBadge count={count} noun="messages" /> : null}
        </span>
      </span>
    </Link>
  );
}

function RequestRows({ requests, label }: { requests: readonly RequestEntry[]; label: string }): JSX.Element {
  const session = useSession();
  const open = useMatch('/requests/:username')?.params.username?.toLowerCase() ?? null;
  const now = session.now();
  return (
    <ul className="chat-list__rows" aria-label={label}>
      {requests.map((entry) => (
        <li key={entry.username}>
          <RequestRow entry={entry} now={now} open={entry.username === open} />
        </li>
      ))}
    </ul>
  );
}

/**
 * The Requests page of a phone (the Requests tab): a stranger's first messages, newest first, each opening its request.
 * `titleLevel` 2 when another page owns the screen's h1.
 */
export function Requests({ titleLevel = 1 }: { titleLevel?: 1 | 2 } = {}): JSX.Element {
  const Title = titleLevel === 1 ? 'h1' : 'h2';
  const { requests, loaded } = useRequests();
  const titleId = useId();
  return (
    <section className="page requests" aria-labelledby={titleId}>
      <Title id={titleId} className="page__title">
        Requests
      </Title>
      {requests.length > 0 ? (
        <RequestRows requests={requests} label="Message requests" />
      ) : loaded ? (
        <p className="requests__empty">No message requests.</p>
      ) : null}
    </section>
  );
}

/**
 * Tablet and desktop: the requests as a section above the chat list (heading and rows), only while any exist. A phone
 * has the Requests tab instead.
 */
export function RequestsSection(): JSX.Element | null {
  const { requests } = useRequests();
  const titleId = useId();
  if (requests.length === 0) return null;
  return (
    <section className="requests-section" aria-labelledby={titleId}>
      <h2 id={titleId} className="requests-section__title">
        Requests
      </h2>
      <RequestRows requests={requests} label="Message requests" />
    </section>
  );
}
