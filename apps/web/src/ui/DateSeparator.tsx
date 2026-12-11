import type { JSX } from 'react';

/** A day's heading inside the message list: a small pill on its own opaque surface, so it reads over the sky. */
export function DateSeparator({ id, children }: { id: string; children: string }): JSX.Element {
  return (
    <h3 id={id} className="day__sep">
      <span className="day__sep-label">{children}</span>
    </h3>
  );
}
