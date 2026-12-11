import type { JSX } from 'react';

/**
 * The hues an avatar gradient can start from, in degrees (OKLCH): twelve steps around the colour wheel. Each one is a
 * class in components.css (`.avatar--hue-<h>`), so no inline style is needed (CSP `style-src 'self'`); the gradient
 * keeps the same OKLCH lightness for every hue, so the white initials read equally well on all of them.
 */
export const AVATAR_HUES = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330] as const;
export type AvatarHue = (typeof AVATAR_HUES)[number];

/** The rendered sizes in px, each a class (`.avatar--s<n>`); other sizes snap to the nearest. */
export const AVATAR_SIZES = [24, 32, 40, 44, 56, 84] as const;
export type AvatarSize = (typeof AVATAR_SIZES)[number];

/** FNV-1a (32 bit) over the UTF-16 code units: a small stable hash, the same in every browser and build. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The gradient hue of a username: stable, case-insensitive (usernames compare in lowercase). */
export function avatarHue(username: string): AvatarHue {
  const h = hash(username.trim().toLowerCase());
  return AVATAR_HUES[h % AVATAR_HUES.length] ?? 0;
}

/**
 * Up to two upper-case initials: the first letters of the first two `_`-separated parts (`maya_chen` → MC), or else
 * the first two characters (`maya` → MA).
 */
export function avatarInitials(username: string): string {
  const parts = username.trim().split('_').filter((p) => p !== '');
  const first = parts[0] ?? '';
  const second = parts[1];
  const initials = second === undefined ? [...first].slice(0, 2).join('') : `${[...first][0] ?? ''}${[...second][0] ?? ''}`;
  return initials.toUpperCase();
}

function snap(size: number): AvatarSize {
  let best: AvatarSize = AVATAR_SIZES[0];
  for (const s of AVATAR_SIZES) if (Math.abs(s - size) <= Math.abs(best - size)) best = s;
  return best;
}

/**
 * Initials on a gradient chosen by the username's hash (spec §4.7). Decorative: every place that shows an avatar
 * shows the name next to it.
 */
export function Avatar({ username, size = 44 }: { username: string; size?: number }): JSX.Element {
  return (
    <span className={`avatar avatar--hue-${avatarHue(username)} avatar--s${snap(size)}`} aria-hidden="true">
      {avatarInitials(username)}
    </span>
  );
}
