import type { JSX } from 'react';

/** The most a badge shows; more reads "99+" (the accessible text keeps the exact count). */
const BADGE_MAX = 99;

/**
 * A count in a round badge (unread on chat rows and the Chats tab, `noun` "waiting" on the Requests tab). Nothing for 0. Screen readers get "N unread" in full;
 * the visible number is hidden from them.
 */
export function UnreadBadge({ count, className, noun = 'unread' }: { count: number; className?: string; noun?: string }): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <span className={className === undefined ? 'badge' : `badge ${className}`}>
      <span aria-hidden="true">{count > BADGE_MAX ? `${BADGE_MAX}+` : count}</span>
      <span className="sr-only">{count} {noun}</span>
    </span>
  );
}
