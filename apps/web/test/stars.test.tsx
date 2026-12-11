import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Stars } from '../src/ui/brand/Stars';
import effectsCss from '../src/styles/effects.css?raw';

const css = effectsCss.replace(/\/\*[\s\S]*?\*\//g, '');

/** The body of the block opened by the first `{` at or after `from`, braces balanced. */
function blockAt(text: string, from: number): string {
  const open = text.indexOf('{', from);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced braces in effects.css');
}

function keyframes(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of css.matchAll(/@keyframes\s+([\w-]+)/g)) out.set(m[1] ?? '', blockAt(css, m.index));
  return out;
}

/** `[percent, opacity]` for every keyframe stop that sets an opacity, in order. */
function opacityStops(body: string): [number, number][] {
  const stops: [number, number][] = [];
  for (const m of body.matchAll(/([\d.%,\s]+|from|to)\{([^}]*)\}/g)) {
    const op = /opacity:\s*([\d.]+)/.exec(m[2] ?? '');
    if (op === null) continue;
    for (const p of (m[1] ?? '').split(',')) {
      const t = p.trim();
      const pct = t === 'from' ? 0 : t === 'to' ? 100 : Number.parseFloat(t);
      stops.push([pct, Number.parseFloat(op[1] ?? '0')]);
    }
  }
  return stops.sort((a, b) => a[0] - b[0]);
}

/** Every `animation:` shorthand as [keyframes name, duration in seconds]. */
function animations(): [string, number][] {
  return [...css.matchAll(/animation:\s*([\w-]+)\s+([\d.]+)s/g)].map((m) => [m[1] ?? '', Number(m[2])]);
}

describe('<Stars />', () => {
  it('is hidden from assistive technology and holds no text', () => {
    const { container } = render(<Stars />);
    const root = container.firstElementChild;
    expect(root).not.toBeNull();
    expect(root?.getAttribute('aria-hidden')).toBe('true');
    expect(container.textContent).toBe('');
    expect(container.querySelectorAll('text, title, desc, a, button, input')).toHaveLength(0);
  });

  it('draws static SVG star layers plus the twinkle and shooting-star elements', () => {
    const { container } = render(<Stars />);
    expect(container.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
    expect(container.querySelectorAll('circle, path').length).toBeGreaterThan(20);
    expect(container.querySelector('.orbit-stars__shoot')).not.toBeNull();
  });

  it('uses only classes that effects.css defines, and no inline styles (CSP style-src self)', () => {
    const { container } = render(<Stars />);
    const classes = new Set<string>();
    for (const el of container.querySelectorAll('*')) {
      expect(el.hasAttribute('style'), el.outerHTML.slice(0, 80)).toBe(false);
      for (const c of el.classList) classes.add(c);
    }
    expect(classes.size).toBeGreaterThan(0);
    for (const c of classes) expect(css, `class ${c}`).toMatch(new RegExp(`\\.${c}(?![\\w-])`));
  });

  it('two instances do not share SVG ids', () => {
    const { container } = render(
      <>
        <Stars />
        <Stars />
      </>,
    );
    const ids = [...container.querySelectorAll('[id]')].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('effects.css', () => {
  it('animates only opacity, filter and transform', () => {
    const frames = keyframes();
    expect(frames.size).toBeGreaterThan(0);
    for (const [name, body] of frames) {
      const props = [...body.matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]);
      for (const p of props) expect(['opacity', 'filter', 'transform'], `@keyframes ${name}: ${p}`).toContain(p);
    }
  });

  it('never transitions layout properties either', () => {
    for (const m of css.matchAll(/transition(?:-property)?:\s*([^;]+);/g)) {
      expect(m[1]).toMatch(/^(?:(?:opacity|filter|transform)[^,]*,?\s*)+$/);
    }
  });

  it('twinkles over 6 to 9 s and fires a shooting star every 10 to 15 s, visible under 1 s', () => {
    const anims = animations();
    const twinkles = anims.filter(([n]) => n.includes('twinkle'));
    const shoots = anims.filter(([n]) => n.includes('shoot'));
    expect(twinkles.length).toBeGreaterThan(0);
    expect(shoots.length).toBeGreaterThan(0);
    for (const [, s] of twinkles) {
      expect(s).toBeGreaterThanOrEqual(6);
      expect(s).toBeLessThanOrEqual(9);
    }
    const frames = keyframes();
    for (const [name, s] of shoots) {
      expect(s).toBeGreaterThanOrEqual(10);
      expect(s).toBeLessThanOrEqual(15);
      const stops = opacityStops(frames.get(name) ?? '');
      const firstLit = stops.findIndex(([, o]) => o > 0);
      expect(firstLit).toBeGreaterThan(0);
      const start = stops[firstLit - 1]?.[0] ?? 0;
      const end = stops.slice(firstLit).find(([, o]) => o === 0)?.[0] ?? 100;
      expect(((end - start) / 100) * s).toBeLessThan(1);
    }
  });

  it('stops the motion for reduced motion, hides the stars for Stars off, and pauses while the tab is hidden', () => {
    const reduce = css.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(reduce).toBeGreaterThanOrEqual(0);
    expect(blockAt(css, reduce)).toMatch(/animation:\s*none/);

    const still = /\[data-stars='still'\][^{]*\{([^}]*)\}/.exec(css);
    expect(still?.[1]).toMatch(/animation:\s*none/);

    const off = /\[data-stars='off'\]\s*\.orbit-stars\s*\{([^}]*)\}/.exec(css);
    expect(off?.[1]).toMatch(/display:\s*none/);

    const hidden = /\[data-hidden\][^{]*\{([^}]*)\}/.exec(css);
    expect(hidden?.[1]).toMatch(/animation-play-state:\s*paused/);
  });
});

describe('the sky stacking', () => {
  it('puts the stars under the content without forcing a position on the content', () => {
    const stars = /\.orbit-stars\s*\{([^}]*)\}/.exec(css);
    expect(stars?.[1]).toMatch(/z-index:\s*-1/);
    const sky = /\.orbit-sky\s*\{([^}]*)\}/.exec(css);
    expect(sky?.[1]).toMatch(/isolation:\s*isolate/);
    // A child rule such as `.orbit-sky > *` would override a child's own `position: sticky` (higher specificity).
    expect(css).not.toMatch(/\.orbit-sky\s*>/);
  });
});

describe('safe areas are applied once', () => {
  it('the rail and the toast region pad by their own rules, without the safe-* utility classes', async () => {
    const { render: r } = await import('@testing-library/react');
    const { MemoryRouter } = await import('react-router');
    const { Rail } = await import('../src/ui/layout/Rail');
    const { ToastProvider } = await import('../src/ui/Toast');
    const { createElement: h } = await import('react');
    const { container } = r(h(MemoryRouter, null, h(Rail), h(ToastProvider, null, null)));
    for (const sel of ['.frame__rail', '.toast-region']) {
      const el = container.querySelector(sel);
      expect(el, sel).not.toBeNull();
      expect([...(el?.classList ?? [])].filter((c) => c.startsWith('safe-')), sel).toEqual([]);
    }
  });
});
