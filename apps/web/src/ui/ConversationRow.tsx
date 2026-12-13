import type { JSX } from 'react';
import { Link } from 'react-router';
import { formatTime } from '../app/time';
import type { ConversationView } from '../app/session';
import { Avatar } from './Avatar';
import { UnreadBadge } from './UnreadBadge';

export interface ConversationRowProps {
  conversation: ConversationView;
  /** The clock the time is shown against (`session.now()`). */
  now: number;
  /** This is the conversation on screen: highlighted and `aria-current="page"`. */
  open: boolean;
}

/**
 * One chat in the list (spec §4.6): avatar, name, time, a one-line preview (your own messages start with "You: "; a
 * failed last message says so instead), the unread badge and, when the contact's key changed, a dot. The whole row is
 * a link to the conversation. The preview is one line cut with an ellipsis, whatever its length.
 */
export function ConversationRow({ conversation, now, open }: ConversationRowProps): JSX.Element {
  const { username, last, unread, identity } = conversation;
  const failed = last !== null && last.direction === 'out' && last.status === 'failed';
  const mine = last !== null && last.direction === 'out';
  return (
    <Link
      to={`/chats/${encodeURIComponent(username)}`}
      className={open ? 'chat-row chat-row--open' : 'chat-row'}
      aria-current={open ? 'page' : undefined}
    >
      <Avatar username={username} size={44} />
      <span className="chat-row__text">
        <span className="chat-row__top">
          <span className="chat-row__name">{username}</span>
          {identity === 'changed' ? <span className="chat-row__dot" role="img" aria-label="Security key changed" /> : null}
          {last === null ? null : (
            <time className="chat-row__time" dateTime={new Date(last.at).toISOString()}>
              {formatTime(last.at, now)}
            </time>
          )}
        </span>
        <span className="chat-row__bottom">
          {failed ? (
            <span className="chat-row__preview chat-row__preview--failed">Failed to send</span>
          ) : (
            // `dir="auto"`: the line follows the message's own direction (alignment, and which end the ellipsis cuts). The
            // "You: " prefix is a left-to-right span of its own (the browser skips elements with a `dir` when it decides),
            // so an Arabic or Hebrew message of yours is not forced left-to-right by the Latin prefix.
            <span className="chat-row__preview" dir="auto">
              {mine ? (
                <span className="chat-row__you" dir="ltr">
                  You:{' '}
                </span>
              ) : null}
              {last === null ? null : last.body === '' && last.photo !== undefined ? 'Photo' : last.body}
            </span>
          )}
          <UnreadBadge count={unread} />
        </span>
      </span>
    </Link>
  );
}
