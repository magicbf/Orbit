import type { JSX } from 'react';

/** The most a badge shows; more reads "99+" (the accessible text keeps the exact count). */
const BADGE_MAX = 99;

/**
 * An unread count in a round badge (chat rows, the Chats tab). Nothing for 0. Screen readers get "N unread" in full;
 * the visible number is hidden from them.
 */
export function UnreadBadge({ count, className }: { count: number; className?: string }): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <span className={className === undefined ? 'badge' : `badge ${className}`}>
      <span aria-hidden="true">{count > BADGE_MAX ? `${BADGE_MAX}+` : count}</span>
      <span className="sr-only">{count} unread</span>
    </span>
  );
}
