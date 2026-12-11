import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAppearance,
  DEFAULT_APPEARANCE,
  loadAppearance,
  saveAppearance,
  watchDocument,
  type Appearance,
} from '../src/app/appearance';
import indexHtml from '../index.html?raw';
import themeInit from '../public/theme-init.js?raw';

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => void data.delete(k),
    setItem: (k, v) => void data.set(k, String(v)),
  };
}

function attrs(el: HTMLElement): Record<string, string | null> {
  return {
    theme: el.getAttribute('data-theme'),
    amoled: el.getAttribute('data-amoled'),
    stars: el.getAttribute('data-stars'),
  };
}

describe('loadAppearance', () => {
  it('defaults to system theme, pure black on, stars on', () => {
    expect(loadAppearance(memoryStorage())).toEqual({ theme: 'system', amoled: true, stars: true });
    expect(DEFAULT_APPEARANCE).toEqual({ theme: 'system', amoled: true, stars: true });
  });

  it('reads stored values', () => {
    const s = memoryStorage({ 'orbit.theme': 'dark', 'orbit.amoled': '0', 'orbit.stars': '0' });
    expect(loadAppearance(s)).toEqual({ theme: 'dark', amoled: false, stars: false });
  });

  it('falls back to the default for each invalid stored value', () => {
    const s = memoryStorage({ 'orbit.theme': 'blue', 'orbit.amoled': 'yes', 'orbit.stars': 'true' });
    expect(loadAppearance(s)).toEqual(DEFAULT_APPEARANCE);
    const mixed = memoryStorage({ 'orbit.theme': 'LIGHT', 'orbit.amoled': '0', 'orbit.stars': '' });
    expect(loadAppearance(mixed)).toEqual({ theme: 'system', amoled: false, stars: true });
  });

  it('falls back to the defaults when storage throws', () => {
    const s = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadAppearance(s)).toEqual(DEFAULT_APPEARANCE);
  });
});

describe('saveAppearance', () => {
  it('round-trips through storage with the fixed keys and values', () => {
    const s = memoryStorage();
    const a: Appearance = { theme: 'light', amoled: false, stars: true };
    saveAppearance(s, a);
    expect(s.getItem('orbit.theme')).toBe('light');
    expect(s.getItem('orbit.amoled')).toBe('0');
    expect(s.getItem('orbit.stars')).toBe('1');
    expect(loadAppearance(s)).toEqual(a);
    for (const theme of ['light', 'dark', 'system'] as const) {
      for (const amoled of [true, false]) {
        for (const stars of [true, false]) {
          saveAppearance(s, { theme, amoled, stars });
          expect(loadAppearance(s)).toEqual({ theme, amoled, stars });
        }
      }
    }
  });
});

describe('applyAppearance', () => {
  it('follows prefersDark when the theme is system', () => {
    const el = document.createElement('html');
    applyAppearance(el, DEFAULT_APPEARANCE, true);
    expect(el.dataset['theme']).toBe('dark');
    applyAppearance(el, DEFAULT_APPEARANCE, false);
    expect(el.dataset['theme']).toBe('light');
  });

  it('ignores prefersDark for an explicit theme', () => {
    const el = document.createElement('html');
    applyAppearance(el, { ...DEFAULT_APPEARANCE, theme: 'light' }, true);
    expect(el.dataset['theme']).toBe('light');
    applyAppearance(el, { ...DEFAULT_APPEARANCE, theme: 'dark' }, false);
    expect(el.dataset['theme']).toBe('dark');
  });

  it('sets data-amoled to 1 or 0', () => {
    const el = document.createElement('html');
    applyAppearance(el, DEFAULT_APPEARANCE, true);
    expect(el.dataset['amoled']).toBe('1');
    applyAppearance(el, { ...DEFAULT_APPEARANCE, amoled: false }, true);
    expect(el.dataset['amoled']).toBe('0');
  });

  it('hides the stars when the setting is off and keeps them still for reduced motion', () => {
    const el = document.createElement('html');
    applyAppearance(el, DEFAULT_APPEARANCE, true);
    expect(el.dataset['stars']).toBe('on');
    applyAppearance(el, { ...DEFAULT_APPEARANCE, stars: false }, true);
    expect(el.dataset['stars']).toBe('off');
    applyAppearance(el, DEFAULT_APPEARANCE, true, true);
    expect(el.dataset['stars']).toBe('still');
    applyAppearance(el, { ...DEFAULT_APPEARANCE, stars: false }, true, true);
    expect(el.dataset['stars']).toBe('off');
  });
});

describe('public/theme-init.js', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    for (const a of ['data-theme', 'data-amoled', 'data-stars']) document.documentElement.removeAttribute(a);
  });

  function runInit(stored: Record<string, string>, prefersDark: boolean, reduce: boolean): void {
    localStorage.clear();
    for (const [k, v] of Object.entries(stored)) localStorage.setItem(k, v);
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('prefers-color-scheme: dark') ? prefersDark : q.includes('reduce') ? reduce : false,
    }));
    // The file is a classic script: evaluate its text against this window, as the browser would.
    new Function(themeInit)();
  }

  const storedCases: Record<string, string>[] = [
    {},
    { 'orbit.theme': 'light' },
    { 'orbit.theme': 'dark', 'orbit.amoled': '0' },
    { 'orbit.theme': 'system', 'orbit.amoled': '1', 'orbit.stars': '0' },
    { 'orbit.theme': 'nope', 'orbit.amoled': 'x', 'orbit.stars': 'y' },
  ];

  it('applies exactly what applyAppearance(loadAppearance()) applies, for every input', () => {
    for (const stored of storedCases) {
      for (const prefersDark of [true, false]) {
        for (const reduce of [true, false]) {
          runInit(stored, prefersDark, reduce);
          const expected = document.createElement('html');
          applyAppearance(expected, loadAppearance(memoryStorage(stored)), prefersDark, reduce);
          expect(attrs(document.documentElement), JSON.stringify({ stored, prefersDark, reduce })).toEqual(
            attrs(expected),
          );
        }
      }
    }
  });

  it('still applies the defaults when storage is unavailable', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    new Function(themeInit)();
    spy.mockRestore();
    expect(attrs(document.documentElement)).toEqual({ theme: 'light', amoled: '1', stars: 'on' });
  });

  it('is loaded by index.html as a blocking script in <head>, before the app, with no inline script', () => {
    const head = indexHtml.slice(0, indexHtml.indexOf('</head>'));
    expect(head).toMatch(/<script src="\/theme-init\.js"><\/script>/);
    for (const m of indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      expect(m[1]).toMatch(/\bsrc="/);
      expect(m[2]?.trim()).toBe('');
    }
  });
});

describe('watchDocument', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.removeAttribute('data-hidden');
  });

  function setHidden(hidden: boolean): void {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  it('marks <html> data-hidden while the tab is hidden, until stopped', () => {
    const stop = watchDocument(window);
    setHidden(true);
    expect(document.documentElement.hasAttribute('data-hidden')).toBe(true);
    setHidden(false);
    expect(document.documentElement.hasAttribute('data-hidden')).toBe(false);
    stop();
    setHidden(true);
    expect(document.documentElement.hasAttribute('data-hidden')).toBe(false);
    setHidden(false);
  });

  it('re-applies the stored appearance when the system theme changes', () => {
    let dark = false;
    const listeners: (() => void)[] = [];
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('dark') ? dark : false,
      addEventListener: (_: string, l: () => void) => listeners.push(l),
      removeEventListener: () => undefined,
    }));
    const stop = watchDocument(window);
    expect(document.documentElement.dataset['theme']).toBe('light');
    dark = true;
    for (const l of listeners) l();
    expect(document.documentElement.dataset['theme']).toBe('dark');
    stop();
  });

  it('re-applies when another tab changes the appearance', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
    const stop = watchDocument(window);
    localStorage.setItem('orbit.theme', 'dark');
    window.dispatchEvent(new StorageEvent('storage', { key: 'orbit.theme' }));
    expect(document.documentElement.dataset['theme']).toBe('dark');
    stop();
  });
});
