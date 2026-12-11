/**
 * Appearance preferences (spec §4.7): theme, pure black and star effects, kept in `localStorage` (they are not
 * secrets, and they must be readable before first paint by `public/theme-init.js`, which repeats `loadAppearance` and
 * `applyAppearance` in plain script; test/appearance.test.ts keeps the two in step).
 */

export interface Appearance {
  theme: 'light' | 'dark' | 'system';
  amoled: boolean;
  stars: boolean;
}

export const DEFAULT_APPEARANCE: Readonly<Appearance> = { theme: 'system', amoled: true, stars: true };

const KEY = { theme: 'orbit.theme', amoled: 'orbit.amoled', stars: 'orbit.stars' } as const;

function read(storage: Pick<Storage, 'getItem'>, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null; // storage blocked: the defaults apply
  }
}

function flag(value: string | null, fallback: boolean): boolean {
  return value === '1' ? true : value === '0' ? false : fallback;
}

export function loadAppearance(storage: Pick<Storage, 'getItem'>): Appearance {
  const theme = read(storage, KEY.theme);
  return {
    theme: theme === 'light' || theme === 'dark' || theme === 'system' ? theme : DEFAULT_APPEARANCE.theme,
    amoled: flag(read(storage, KEY.amoled), DEFAULT_APPEARANCE.amoled),
    stars: flag(read(storage, KEY.stars), DEFAULT_APPEARANCE.stars),
  };
}

export function saveAppearance(storage: Pick<Storage, 'setItem'>, a: Appearance): void {
  storage.setItem(KEY.theme, a.theme);
  storage.setItem(KEY.amoled, a.amoled ? '1' : '0');
  storage.setItem(KEY.stars, a.stars ? '1' : '0');
}

/**
 * Sets `data-theme` (`light` | `dark`), `data-amoled` (`1` | `0`) and `data-stars` (`on` | `still` | `off`) on `root`
 * (the `<html>` element). `off` (the setting is off) hides the stars; `still` (the setting is on but the device asks
 * for reduced motion) keeps them drawn without animation (effects.css also stops the animation under
 * `prefers-reduced-motion` on its own).
 */
export function applyAppearance(
  root: HTMLElement,
  a: Appearance,
  prefersDark: boolean,
  prefersReducedMotion = false,
): void {
  const dark = a.theme === 'dark' || (a.theme === 'system' && prefersDark);
  root.setAttribute('data-theme', dark ? 'dark' : 'light');
  root.setAttribute('data-amoled', a.amoled ? '1' : '0');
  root.setAttribute('data-stars', !a.stars ? 'off' : prefersReducedMotion ? 'still' : 'on');
}

export const DARK_QUERY = '(prefers-color-scheme: dark)';
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function media(win: Window, q: string): MediaQueryList | undefined {
  return typeof win.matchMedia === 'function' ? win.matchMedia(q) : undefined;
}

/** Applies the stored appearance to `document.documentElement` with the device's current preferences. */
export function applyStoredAppearance(win: Window = window): void {
  let storage: Pick<Storage, 'getItem'>;
  try {
    storage = win.localStorage;
  } catch {
    storage = { getItem: () => null };
  }
  applyAppearance(
    win.document.documentElement,
    loadAppearance(storage),
    media(win, DARK_QUERY)?.matches ?? false,
    media(win, REDUCED_MOTION_QUERY)?.matches ?? false,
  );
}

/**
 * Keeps `<html>` current for the app's lifetime: applies the stored appearance now and again when the system theme or
 * motion preference changes or another tab changes the settings, and sets `data-hidden` while the tab is hidden (the
 * galaxy effects pause on it). Returns a function that stops watching.
 */
export function watchDocument(win: Window = window): () => void {
  const root = win.document.documentElement;
  const apply = (): void => applyStoredAppearance(win);
  const onVisibility = (): void => {
    root.toggleAttribute('data-hidden', win.document.hidden);
  };
  const onStorage = (e: StorageEvent): void => {
    if (e.key === null || e.key.startsWith('orbit.')) apply();
  };
  const queries = [DARK_QUERY, REDUCED_MOTION_QUERY].flatMap((q) => media(win, q) ?? []);

  apply();
  onVisibility();
  for (const mq of queries) mq.addEventListener('change', apply);
  win.document.addEventListener('visibilitychange', onVisibility);
  win.addEventListener('storage', onStorage);
  return () => {
    for (const mq of queries) mq.removeEventListener('change', apply);
    win.document.removeEventListener('visibilitychange', onVisibility);
    win.removeEventListener('storage', onStorage);
  };
}
