import type { JSX } from 'react';
import iconUrl from './app-icon.svg';
import markUrl from './logo-mark.svg';
import wordmarkSvg from './wordmark.svg?raw';

/**
 * The Orbit logo. `mark`: the full mark (splash, sign-in, headers). `icon`: the simplified app icon, legible at 29 to
 * 48 px. `wordmark`: the mark with the name; the name is drawn inline in `currentColor` (so it follows the theme's
 * text colour) from the same glyph outlines as `wordmark.svg`. `size` is the height in CSS pixels.
 * `label` is the accessible name; pass `''` where the name "Orbit" is already on screen.
 */
export interface LogoProps {
  variant: 'mark' | 'icon' | 'wordmark';
  size: number;
  label?: string;
}

/** The name's outline and placement, read from wordmark.svg (one source for the file and the component). */
const WORDMARK = ((): { d: string; viewBox: string; aspect: number } => {
  const width = Number(/viewBox="0 0 ([\d.]+) 200"/.exec(wordmarkSvg)?.[1]);
  const text = /<path id="orbit-wordmark-text" transform="translate\(([\d.]+) ([\d.]+)\) scale\(([\d.]+)\)"[^>]* d="([^"]+)"/.exec(
    wordmarkSvg,
  );
  if (!Number.isFinite(width) || text === null) throw new Error('wordmark.svg: name outline not found');
  const [tx, base, scale] = [Number(text[1]), Number(text[2]), Number(text[3])];
  // The mark occupies x 0 to 200 of the lockup; the name's box spans from there to the right edge, full height.
  const x = (200 - tx) / scale;
  const w = (width - 200) / scale;
  return { d: text[4] ?? '', viewBox: `${x} ${-base / scale} ${w} ${200 / scale}`, aspect: (width - 200) / 200 };
})();

export function Logo({ variant, size, label = 'Orbit' }: LogoProps): JSX.Element {
  if (variant === 'wordmark') {
    const named = label === '' ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label };
    return (
      <span className="orbit-logo orbit-logo--wordmark" {...named}>
        <img src={markUrl} alt="" width={size} height={size} draggable={false} />
        <svg
          viewBox={WORDMARK.viewBox}
          width={Math.round(size * WORDMARK.aspect * 100) / 100}
          height={size}
          aria-hidden="true"
          focusable="false"
        >
          <path d={WORDMARK.d} fill="currentColor" />
        </svg>
      </span>
    );
  }
  return (
    <img
      className={`orbit-logo orbit-logo--${variant}`}
      src={variant === 'icon' ? iconUrl : markUrl}
      alt={label}
      width={size}
      height={size}
      draggable={false}
    />
  );
}
