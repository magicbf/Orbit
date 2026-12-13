import { normalizeUsername } from '@orbit/protocol';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Navigate, useParams } from 'react-router';
import { describeError } from '../app/errors';
import { useIdentity, useMessages, useSession, useSessionState, useTyping } from '../app/hooks';
import { dayKey, formatDay } from '../app/time';
import { Avatar } from '../ui/Avatar';
import { Button } from '../ui/Button';
import { Composer } from '../ui/Composer';
import { ConnectionStatus } from '../ui/ConnectionStatus';
import { DateSeparator } from '../ui/DateSeparator';
import { IconInfo, IconLock } from '../ui/icons';
import { Pill } from '../ui/Pill';
import { KeyChangedBanner } from '../ui/KeyChangedBanner';
import { MessageBubble } from '../ui/MessageBubble';
import { KeyChangedSheet } from './KeyChangedSheet';

export interface ConversationProps {
  /** Shows the "Contact details" button in the header; the frame (Task 15) wires it to the details pane. */
  onToggleDetails?: () => void;
  /** Whether the details pane is open (`aria-expanded` of the button). */
  detailsOpen?: boolean;
  /** 1 when the chat list (and its h1) is not on screen (phone), else 2. */
  titleLevel?: 1 | 2;
}

/** Within this many px of the end counts as "at the bottom". */
const BOTTOM_SLACK = 24;

/** `/chats/:username`: the conversation with one contact. */
export function Conversation(props: ConversationProps): JSX.Element {
  const { username: param = '' } = useParams();
  const { username: me } = useSessionState();
  const name = normalizeUsername(param);
  if (name === null || name === me) {
    return (
      <section className="conv conv--notice">
        <p className="conv__notice">There is no chat at this address.</p>
      </section>
    );
  }
  // Keyed: nothing of the previous conversation (its list position, announcements, jump button) carries over.
  return <ConversationView key={name} username={name} {...props} />;
}

function ConversationView({ username, onToggleDetails, detailsOpen = false, titleLevel = 2 }: ConversationProps & { username: string }): JSX.Element {
  const Title = titleLevel === 1 ? 'h1' : 'h2';
  const session = useSession();
  const { messages, hasMore, loaded, loadEarlier } = useMessages(username);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement | null>(null);
  const atBottom = useRef(true);
  const stick = useRef(false);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const seen = useRef<{ first: string | undefined; last: string | undefined; newest: string | undefined } | null>(null);
  const [newBelow, setNewBelow] = useState(false);
  const [announce, setAnnounce] = useState<{ text: string; n: number }>({ text: '', n: 0 });
  const [actionError, setActionError] = useState<string | null>(null);
  const titleId = useId();
  const { status: identity, refresh: refreshIdentity } = useIdentity(username);
  const typing = useTyping(username);
  const [reviewing, setReviewing] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    session.open(username);
    return () => session.open(null);
  }, [session, username]);

  const blocked = identity?.state === 'blocked';

  const scrollToEnd = (): void => {
    const el = scroller.current;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
    atBottom.current = true;
  };

  // Scroll position follows the list: older pages keep the viewport, own and (when at the bottom) new messages scroll.
  const first = messages[0]?.id;
  const lastMessage = messages.at(-1);
  const last = lastMessage?.id;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!loaded || el === null) return;
    const before = seen.current;
    const newest = lastMessage?.cursor;
    seen.current = { first, last, newest };
    if (before === null) {
      scrollToEnd();
      return;
    }
    if (anchor.current !== null && first !== before.first) {
      el.scrollTop = anchor.current.top + (el.scrollHeight - anchor.current.height);
      anchor.current = null;
      return;
    }
    if (last === before.last || lastMessage === undefined) return;
    // Only a message past the newest one seen is new: dropping the newest (a discarded failed send) leaves an older one last.
    if (before.newest !== undefined && lastMessage.cursor <= before.newest) return;
    if (stick.current || atBottom.current) {
      stick.current = false;
      scrollToEnd();
      setNewBelow(false);
    } else {
      setNewBelow(true);
    }
    // A live incoming message is announced by sender only (never its text), and not while the page is hidden.
    if (lastMessage.direction === 'in' && session.isVisible()) {
      setAnnounce((a) => ({ text: `New message from ${username}`, n: a.n + 1 }));
    } else {
      setAnnounce((a) => ({ text: '', n: a.n + 1 }));
    }
  }, [loaded, first, last]);

  const onScroll = (): void => {
    const el = scroller.current;
    if (el === null) return;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_SLACK;
    if (atBottom.current) setNewBelow(false);
  };

  const onLoadEarlier = (): void => {
    const el = scroller.current;
    if (el !== null) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
    void loadEarlier().catch((e: unknown) => {
      anchor.current = null;
      setActionError(describeError(e));
    });
  };

  const act = useCallback(
    async (run: () => Promise<void>): Promise<void> => {
      setActionError(null);
      try {
        await run();
        // The pressed button is gone with the bubble's state: focus stays in the composer, not on the page.
        input.current?.focus();
      } catch (e) {
        setActionError(describeError(e));
      }
    },
    [],
  );
  const onRetry = useCallback((id: string) => void act(() => session.client.retry(id)), [act, session]);
  const onDiscard = useCallback((id: string) => void act(() => session.discard(id)), [act, session]);

  const now = session.now();
  const days = useMemo(() => {
    const groups: { key: string; at: number; items: typeof messages[number][] }[] = [];
    for (const m of messages) {
      const key = dayKey(m.at);
      const group = groups.at(-1);
      if (group?.key === key) group.items.push(m);
      else groups.push({ key, at: m.at, items: [m] });
    }
    return groups;
  }, [messages]);

  // A name that is still a request is decided on its own page, not answered from here.
  if (identity?.state === 'request') return <Navigate to={`/requests/${encodeURIComponent(username)}`} replace />;

  return (
    <section className="conv" aria-labelledby={titleId}>
      <header className="conv__head">
        <Avatar username={username} size={40} />
        <div className="conv__who">
          <Title id={titleId} className="conv__name" dir="auto">
            {username}
          </Title>
          <ConnectionStatus className="conv__status" />
          <p className="conv__typing" role="status">
            {typing ? 'typing…' : ''}
          </p>
        </div>
        {identity?.verified === true ? <Pill tone="success">Verified</Pill> : null}
        {onToggleDetails === undefined ? null : (
          <Button variant="ghost" icon aria-label="Contact details" aria-expanded={detailsOpen} onClick={onToggleDetails}>
            <IconInfo />
          </Button>
        )}
      </header>

      {identity?.state === 'changed' ? <KeyChangedBanner username={username} wasVerified={identity.wasVerified} reviewRef={reviewButton} onReview={() => setReviewing(true)} /> : null}
      <KeyChangedSheet
        username={username}
        open={reviewing}
        onClose={() => setReviewing(false)}
        onDecided={(d) => {
          void refreshIdentity();
          // Accept removes the banner (and the button focus came from): the composer takes focus instead.
          if (d === 'accept') window.setTimeout(() => input.current?.focus(), 0);
        }}
      />

      <div className="conv__body">
        <div ref={scroller} className="conv__scroll" role="region" aria-label="Messages" tabIndex={0} onScroll={onScroll}>
          <p className="conv__e2e">
            <IconLock size={16} />
            <span>Messages are end-to-end encrypted. Not even Orbit can read them.</span>
          </p>
          {hasMore ? (
            <div className="conv__earlier">
              <Button variant="secondary" onClick={onLoadEarlier}>
                Load earlier messages
              </Button>
            </div>
          ) : null}
          {loaded && messages.length === 0 ? <p className="conv__empty">No messages yet. Say hello to {username}.</p> : null}
          {days.map((d) => (
            <section key={d.key} className="day" aria-labelledby={`${titleId}-${d.key}`}>
              <DateSeparator id={`${titleId}-${d.key}`}>{formatDay(d.at, now)}</DateSeparator>
              {d.items.map((m) => (
                <MessageBubble key={m.id} message={m} peer={username} onRetry={onRetry} onDiscard={onDiscard} />
              ))}
            </section>
          ))}
        </div>
        {newBelow ? (
          <Button
            variant="primary"
            className="conv__jump"
            onClick={() => {
              scrollToEnd();
              setNewBelow(false);
            }}
          >
            New messages
          </Button>
        ) : null}
        <p className="sr-only" aria-live="polite">
          <span key={announce.n}>{announce.text}</span>
        </p>
      </div>

      <div className="conv__dock frame__dock">
        {actionError === null ? null : (
          <p className="conv__alert" role="alert">
            {actionError}
          </p>
        )}
        {blocked ? (
          <p className="conv__notice" role="status">
            You blocked {username}. Unblock them in Settings to write again.
          </p>
        ) : (
          <Composer username={username} inputRef={input} onSending={() => (stick.current = true)} onSendFailed={() => (stick.current = false)} />
        )}
      </div>
    </section>
  );
}
