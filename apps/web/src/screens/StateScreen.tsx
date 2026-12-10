import { useId, type JSX, type ReactNode } from 'react';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';

/**
 * The layout of the full-page state screens (other tab, storage unreadable, start failures, 404): the logo and a card
 * of calm text on an opaque surface, centred over the sky (the stars show only around the card, never behind text).
 */
export function StateScreen({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  const titleId = `${useId()}-title`;
  return (
    <main className="state-screen orbit-sky safe-all">
      <Stars />
      <section className="state-screen__card" aria-labelledby={titleId}>
        <Logo variant="mark" size={64} label="" />
        <h1 id={titleId}>{title}</h1>
        {children}
      </section>
    </main>
  );
}
