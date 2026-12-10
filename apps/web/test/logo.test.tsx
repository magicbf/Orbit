import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Logo } from '../src/ui/brand/Logo';
import appIcon from '../src/ui/brand/app-icon.svg?raw';
import logoMark from '../src/ui/brand/logo-mark.svg?raw';
import logoMono from '../src/ui/brand/logo-mono.svg?raw';
import wordmark from '../src/ui/brand/wordmark.svg?raw';

const SVGS = { 'logo-mark': logoMark, 'app-icon': appIcon, 'logo-mono': logoMono, wordmark };

describe('brand SVGs', () => {
  for (const [name, svg] of Object.entries(SVGS)) {
    it(`${name} is self-contained (no external references, scripts or text needing a font)`, () => {
      expect(svg).toMatch(/^<svg [^>]*viewBox="/);
      expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg")/);
      expect(svg).not.toMatch(/<(script|image|foreignObject|text|style)\b/);
      expect(svg).not.toMatch(/\bon\w+=/);
      for (const m of svg.matchAll(/(?:href|url\()\s*=?\s*["(]?([^")\s]+)/g)) expect(m[1]).toMatch(/^#/);
    });
  }

  it('the one-colour mark uses a single colour', () => {
    const colours = new Set(logoMono.match(/#[0-9a-fA-F]{3,6}\b|currentColor/g) ?? []);
    // `#fff`/`#000` inside a <mask> only select what is cut out; they are not painted.
    const painted = [...colours].filter((c) => !/^#(fff|ffffff|000|000000)$/i.test(c));
    expect(painted).toEqual(['currentColor']);
  });
});

describe('<Logo />', () => {
  it('renders the mark and the icon as an image named Orbit at the requested size', () => {
    const sources = new Set<string | null>();
    for (const variant of ['mark', 'icon'] as const) {
      const { unmount } = render(<Logo variant={variant} size={40} />);
      const img = screen.getByRole('img', { name: 'Orbit' });
      expect(img).toHaveAttribute('height', '40');
      sources.add(img.getAttribute('src'));
      unmount();
    }
    // A small SVG may be inlined as a data: URL by Vite (CSP img-src allows data:).
    expect([...sources].every((s) => s !== null && s !== '')).toBe(true);
    expect(sources.size).toBe(2);
  });

  it('renders the wordmark as one image named Orbit: the mark plus the name in the text colour', () => {
    const { container } = render(<Logo variant="wordmark" size={40} />);
    expect(screen.getByRole('img', { name: 'Orbit' })).toHaveClass('orbit-logo--wordmark');
    expect(container.querySelector('img')).toHaveAttribute('height', '40');
    const name = container.querySelector('svg');
    expect(name).toHaveAttribute('height', '40');
    expect(name?.querySelector('path')).toHaveAttribute('fill', 'currentColor');
    expect(name?.querySelector('path')?.getAttribute('d')).toMatch(/^M[\d.-]+ [\d.-]+/);
  });

  it('can be decorative when the name is already on screen', () => {
    const { container } = render(<Logo variant="mark" size={32} label="" />);
    expect(container.querySelector('img')).toHaveAttribute('alt', '');
    const word = render(<Logo variant="wordmark" size={32} label="" />);
    expect(word.container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
  });
});
