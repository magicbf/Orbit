import { act } from '@testing-library/react';
import { vi } from 'vitest';

/**
 * A controllable `window.matchMedia` for jsdom (which has none) that evaluates `(min-width: Npx)` and
 * `(max-width: Npx)` against a simulated viewport width and fires `change` on the lists whose result flips when the
 * width changes. Other queries (for example `prefers-color-scheme`) never match.
 */
export interface FakeViewport {
  readonly width: number;
  /** Changes the width inside `act` and notifies the affected media query lists. */
  resize(width: number): void;
}

type Listener = (e: MediaQueryListEvent) => void;

function evaluate(query: string, width: number): boolean {
  const min = /\(min-width:\s*([\d.]+)px\)/.exec(query);
  if (min !== null) return width >= Number(min[1]);
  const max = /\(max-width:\s*([\d.]+)px\)/.exec(query);
  if (max !== null) return width <= Number(max[1]);
  return false;
}

export function mockViewport(initialWidth: number): FakeViewport {
  let width = initialWidth;
  const lists: { query: string; matches: boolean; listeners: Set<Listener> }[] = [];

  vi.stubGlobal('matchMedia', (query: string): MediaQueryList => {
    const entry = { query, matches: evaluate(query, width), listeners: new Set<Listener>() };
    lists.push(entry);
    const mql = {
      media: query,
      get matches() {
        return entry.matches;
      },
      onchange: null,
      addEventListener: (_type: string, l: Listener) => entry.listeners.add(l),
      removeEventListener: (_type: string, l: Listener) => entry.listeners.delete(l),
      addListener: (l: Listener) => entry.listeners.add(l),
      removeListener: (l: Listener) => entry.listeners.delete(l),
      dispatchEvent: () => true,
    };
    return mql as unknown as MediaQueryList;
  });

  return {
    get width() {
      return width;
    },
    resize(next: number) {
      act(() => {
        width = next;
        for (const entry of lists) {
          const matches = evaluate(entry.query, width);
          if (matches === entry.matches) continue;
          entry.matches = matches;
          const event = { matches, media: entry.query } as MediaQueryListEvent;
          for (const l of [...entry.listeners]) l(event);
        }
      });
    },
  };
}
