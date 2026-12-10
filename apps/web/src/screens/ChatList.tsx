import { OrbitError } from '@orbit/client-core';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { useMatch } from 'react-router';
import { describeError } from '../app/errors';
import { useSession, useSessionState } from '../app/hooks';
import { Button } from '../ui/Button';
import { ConversationRow } from '../ui/ConversationRow';
import { IconPlus, IconSearch } from '../ui/icons';
import { Logo } from '../ui/brand/Logo';
import { Pill } from '../ui/Pill';
import { NewChat } from './NewChat';

type Filter = 'all' | 'unread';

/**
 * The chat list pane (spec §4.6): header (logo, title, the "+" New chat button), the connection pill, a local search
 * by username, the All / Unread filters and one row per conversation, newest first (the session's order). The open
 * conversation is the one the route names. Assembling it with the conversation pane is the frame's job.
 */
export function ChatList(): JSX.Element {
  const session = useSession();
  const { conversations, connection, startError } = useSessionState();
  const open = useMatch('/chats/:username')?.params.username?.toLowerCase() ?? null;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [creating, setCreating] = useState(false);
  const plus = useRef<HTMLButtonElement>(null);
  const wasCreating = useRef(false);
  const titleId = useId();
  const emptyId = useId();

  // Focus goes back to the "+" button once the dialog is gone, unless the dialog's own restore did it already or the page
  // moved focus on (after "Start chat" the conversation may take it): only focus lost to the body is picked up here.
  useEffect(() => {
    const active = document.activeElement;
    if (wasCreating.current && !creating && (active === null || active === document.body)) plus.current?.focus();
    wasCreating.current = creating;
  }, [creating]);

  const needle = query.trim().toLowerCase();
  const shown = conversations.filter((c) => (needle === '' || c.username.includes(needle)) && (filter === 'all' || c.unread > 0));
  const now = session.now();

  const pillText = connection === 'connecting' && startError === undefined ? 'Connecting…' : 'Offline, will retry';
  const showPill = connection !== 'online' || startError !== undefined;

  const tools = (
    <div className="chat-list__tools">
      <form className="chat-search" role="search" onSubmit={(e) => e.preventDefault()}>
        <label htmlFor={`${titleId}-search`} className="sr-only">
          Search chats
        </label>
        <span className="chat-search__box">
          <IconSearch size={20} />
          <input
            id={`${titleId}-search`}
            className="chat-search__input"
            type="search"
            placeholder="Search"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </span>
      </form>
      <div className="chat-filters" role="group" aria-label="Filter chats">
        {(['all', 'unread'] as const).map((f) => (
          <button key={f} type="button" className="chat-filters__chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f === 'all' ? 'All' : 'Unread'}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <section className="chat-list" aria-labelledby={titleId}>
      <div className="chat-list__top">
        <header className="chat-list__head">
          <Logo variant="mark" size={32} label="Orbit" />
          <h1 id={titleId} className="chat-list__title">
            Chats
          </h1>
          <Button ref={plus} variant="primary" icon aria-label="New chat" onClick={() => setCreating(true)}>
            <IconPlus />
          </Button>
        </header>
        <div className="chat-list__status" role="status">
          {showPill ? (
            <>
              <Pill>{pillText}</Pill>
              {startError === undefined ? null : <p className="chat-list__note">{describeError(new OrbitError(startError))}</p>}
            </>
          ) : null}
        </div>
        {conversations.length === 0 ? null : tools}
      </div>

      {conversations.length === 0 ? (
        <section className="chat-list__empty" aria-labelledby={emptyId}>
          <h2 id={emptyId}>No chats yet</h2>
          <p>Start a conversation with someone by their username.</p>
          <Button variant="primary" onClick={() => setCreating(true)}>
            New chat
          </Button>
        </section>
      ) : shown.length === 0 ? (
        <div className="chat-list__empty">
          <p>{needle !== '' ? `No chats match “${query.trim()}”.` : 'No unread chats.'}</p>
          <Button
            variant="ghost"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Show all chats
          </Button>
        </div>
      ) : (
        <ul className="chat-list__rows" aria-label="Chats">
          {shown.map((c) => (
            <li key={c.username}>
              <ConversationRow conversation={c} now={now} open={c.username === open} />
            </li>
          ))}
        </ul>
      )}

      {creating ? <NewChat onClose={() => setCreating(false)} /> : null}
    </section>
  );
}
