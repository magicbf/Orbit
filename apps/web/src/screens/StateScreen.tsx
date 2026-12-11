import { useId, type JSX, type ReactNode, type Ref } from 'react';
import { Logo } from '../ui/brand/Logo';
import { Stars } from '../ui/brand/Stars';

/**
 * The layout of the full-page state screens (other tab, storage unreadable, start failures, 404): the logo and a card
 * of calm text on an opaque surface, centred over the sky (the stars show only around the card, never behind text).
 */
export function StateScreen({
  title,
  titleRef,
  children,
}: {
  title: string;
  /** Makes the heading focusable and hands it over, for a screen that moves focus to it when it appears. */
  titleRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}): JSX.Element {
  const titleId = `${useId()}-title`;
  return (
    <main className="state-screen orbit-sky safe-all">
      <Stars />
      <section className="state-screen__card" aria-labelledby={titleId}>
        <Logo variant="mark" size={64} label="" />
        <h1 id={titleId} ref={titleRef} tabIndex={titleRef === undefined ? undefined : -1}>
          {title}
        </h1>
        {children}
      </section>
    </main>
  );
}
