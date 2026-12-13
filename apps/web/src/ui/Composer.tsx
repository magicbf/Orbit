import { type JSX, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { describeError } from '../app/errors';
import { describePhotoError, redrawPhoto } from '../app/photo';
import { useSession, useSessionState } from '../app/hooks';
import type { Session } from '../app/session';
import { PhotoPreviewSheet } from '../screens/PhotoPreviewSheet';
import { Button } from './Button';
import { IconPhoto, IconSend } from './icons';

/** The text limit of client-core (UTF-16 code units, protocol §6). */
export const MAX_UNITS = 8000;
/** From here on the counter shows how many characters are left. */
export const COUNTER_FROM = 7500;

/**
 * Drafts by session and conversation. Memory only: a draft may hold private text, so it never reaches web storage, and
 * a reload (or another account's session) starts empty.
 */
const drafts = new WeakMap<Session, Map<string, string>>();

function draftsOf(session: Session): Map<string, string> {
  let map = drafts.get(session);
  if (map === undefined) {
    map = new Map();
    drafts.set(session, map);
  }
  return map;
}

/** A phone or touch tablet: the on-screen keyboard has a Return key, so Enter makes a new line there. */
function coarsePointer(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
}

const plural = (n: number): string => `${n} ${n === 1 ? 'character' : 'characters'}`;

export interface ComposerProps {
  /** The (normalized) username this composer writes to. */
  username: string;
  /** Called just before a message is handed to the session (the conversation scrolls to its own message). */
  onSending?: () => void;
  /** Called when that hand-over was rejected: nothing was queued, so the conversation need not scroll for it. */
  onSendFailed?: () => void;
  /** The textarea, for the conversation to return focus to it. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}

/**
 * The message box: an auto-growing textarea and a Send button. Enter sends and Shift+Enter makes a new line, except on
 * coarse pointers where Enter makes a new line and the button sends. Trailing whitespace is trimmed; empty text and more
 * than 8 000 UTF-16 units cannot be sent. A rejection is shown under the box and the text stays.
 */
export function Composer({ username, onSending, onSendFailed, inputRef }: ComposerProps): JSX.Element {
  const session = useSession();
  const { connection } = useSessionState();
  const own = useRef<HTMLTextAreaElement | null>(null);
  const area = inputRef ?? own;
  const [value, setValue] = useState(() => draftsOf(session).get(username) ?? '');
  const latest = useRef(value);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const hintId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  /** Counts `attach` calls: the result of a superseded call (an older, slower redraw) is dropped. */
  const attachCount = useRef(0);
  const [photo, setPhoto] = useState<{ bytes: Uint8Array; width: number; height: number } | null>(null);

  const text = value.trimEnd();
  const units = text.length;
  const over = units > MAX_UNITS;
  const empty = text.trim() === '';
  const showCounter = units >= COUNTER_FROM;

  // Grows with the content; CSS caps the height (and then the box scrolls).
  useLayoutEffect(() => {
    const el = area.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value, area]);

  // No autofocus on touch screens: the keyboard would cover the history.
  useEffect(() => {
    if (!coarsePointer()) area.current?.focus();
  }, [area]);

  const change = (next: string): void => {
    latest.current = next;
    setValue(next);
    setError(null);
    if (next.trim() !== '') void session.client.typing(username);
    const map = draftsOf(session);
    if (next === '') map.delete(username);
    else map.set(username, next);
  };

  const send = async (): Promise<void> => {
    if (busy.current || empty || over) return;
    busy.current = true;
    const sent = value;
    setError(null);
    onSending?.();
    try {
      await session.send(username, text);
      // Typing during the call is kept: only an untouched box is emptied.
      if (latest.current === sent) change('');
    } catch (e) {
      onSendFailed?.();
      setError(describeError(e));
    } finally {
      busy.current = false;
      area.current?.focus();
    }
  };

  /** A picked or pasted image: redrawn, then shown in the preview sheet. */
  const attach = async (file: Blob): Promise<void> => {
    const mine = (attachCount.current += 1);
    setError(null);
    try {
      const redrawn = await redrawPhoto(file);
      if (mine === attachCount.current) setPhoto(redrawn);
    } catch (e) {
      if (mine === attachCount.current) setError(describePhotoError(e));
    }
  };

  const closePreview = (): void => {
    setPhoto(null);
    area.current?.focus();
  };

  return (
    <>
    <form
      className="composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {connection === 'offline' ? <p className="composer__note">Offline. Messages will send when you’re back.</p> : null}
      <div className="composer__row">
        <Button variant="ghost" icon aria-label="Attach photo" onClick={() => fileInput.current?.click()}>
          <IconPhoto />
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          hidden
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file !== undefined) void attach(file);
          }}
        />
        <textarea
          ref={area}
          className="composer__input"
          aria-label={`Message ${username}`}
          aria-describedby={showCounter || error !== null ? hintId : undefined}
          aria-invalid={over || undefined}
          rows={1}
          dir="auto"
          autoComplete="off"
          enterKeyHint="enter"
          value={value}
          onChange={(e) => change(e.target.value)}
          onPaste={(e) => {
            const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
            if (file === undefined) return;
            e.preventDefault();
            void attach(file);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || coarsePointer()) return;
            e.preventDefault();
            void send();
          }}
        />
        <Button type="submit" variant="primary" icon aria-label="Send" disabled={empty || over}>
          <IconSend />
        </Button>
      </div>
      <div id={hintId}>
        {over ? (
          <p className="composer__counter composer__counter--over">
            {plural(units - MAX_UNITS)} too long. Shorten the message to send it.
          </p>
        ) : showCounter ? (
          <p className="composer__counter">{plural(MAX_UNITS - units)} left</p>
        ) : null}
        {error === null ? null : (
          <p className="composer__error" role="alert">
            {error}
          </p>
        )}
      </div>
    </form>
    <PhotoPreviewSheet username={username} photo={photo} onClose={closePreview} {...(onSending === undefined ? {} : { onSending })} {...(onSendFailed === undefined ? {} : { onSendFailed })} />
    </>
  );
}
