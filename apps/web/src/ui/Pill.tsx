import type { JSX, ReactNode } from 'react';

export type PillTone = 'neutral' | 'accent' | 'success' | 'danger';

/**
 * A small rounded label: "End-to-end encrypted", "Today", the connection state. Not interactive; `tone` picks the
 * colours (default neutral), `icon` a decorative icon before the text.
 */
export function Pill({ tone = 'neutral', icon, children }: { tone?: PillTone; icon?: ReactNode; children: ReactNode }): JSX.Element {
  return (
    <span className={`pill pill--${tone}`}>
      {icon}
      {children}
    </span>
  );
}
