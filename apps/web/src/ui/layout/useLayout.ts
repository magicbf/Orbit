import { useEffect, useState, useSyncExternalStore } from 'react';

export type Layout = 'phone' | 'tablet' | 'desktop';

/** The breakpoints of spec §4.6: phone under 700 px, tablet 700 to 1200 px, desktop over 1200 px. */
export const TABLET_QUERY = '(min-width: 700px)';
export const DESKTOP_QUERY = '(min-width: 1201px)';

interface Lists {
  readonly source: typeof window.matchMedia;
  readonly tablet: MediaQueryList;
  readonly desktop: MediaQueryList;
}

let cached: Lists | null = null;

/** The two media query lists, made once per `matchMedia` (tests replace it). */
function lists(): Lists | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  const source = window.matchMedia;
  if (cached?.source !== source) {
    cached = { source, tablet: window.matchMedia(TABLET_QUERY), desktop: window.matchMedia(DESKTOP_QUERY) };
  }
  return cached;
}

function subscribe(onChange: () => void): () => void {
  const l = lists();
  if (l === null) return () => {};
  l.tablet.addEventListener('change', onChange);
  l.desktop.addEventListener('change', onChange);
  return () => {
    l.tablet.removeEventListener('change', onChange);
    l.desktop.removeEventListener('change', onChange);
  };
}

function snapshot(): Layout {
  const l = lists();
  if (l === null) return 'desktop';
  if (l.desktop.matches) return 'desktop';
  return l.tablet.matches ? 'tablet' : 'phone';
}

/** The current layout by viewport width (`matchMedia`), re-rendering when a breakpoint is crossed. */
export function useLayout(): Layout {
  return useSyncExternalStore(subscribe, snapshot, () => 'desktop');
}

/**
 * How many CSS px of the layout viewport the on-screen keyboard covers (0 when it is closed or the browser has no
 * `visualViewport`, and 0 while the page is pinch-zoomed), from `visualViewport` resize and scroll events. On phones the frame shrinks by it so that the
 * composer stays above the keyboard (iOS does not resize the layout viewport for the keyboard).
 */
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    if (vv === null || vv === undefined) return undefined;
    const update = (): void => {
      // Pinch zoom shrinks the visual viewport too (2x halves its height): that is not a keyboard, and shrinking the
      // frame by it would crop the app for people who zoom. Re-evaluated on every resize and scroll.
      if (vv.scale > 1.01) {
        setInset(0);
        return;
      }
      const covered = window.innerHeight - (vv.height + vv.offsetTop);
      // Sub-pixel noise and browser chrome animating are not a keyboard.
      setInset(covered > 40 ? Math.round(covered) : 0);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, []);
  return inset;
}
