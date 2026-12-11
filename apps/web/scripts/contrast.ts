/**
 * WCAG 2.x contrast over the design tokens of `src/styles/tokens.css`. Pure functions (no DOM, no Node APIs): the unit
 * test checks every text/background token pair with them, in each of the three palettes.
 */

export const PALETTES = ['light', 'dark', 'dark-dim'] as const;
export type Palette = (typeof PALETTES)[number];

/** The selector of each palette's block in tokens.css. A dark palette inherits what it does not override. */
const SELECTORS: Record<Palette, string> = {
  light: ':root',
  dark: "[data-theme='dark']",
  'dark-dim': "[data-theme='dark'][data-amoled='0']",
};

function declarations(css: string, selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  let from = 0;
  for (;;) {
    const at = css.indexOf(`${selector} {`, from);
    if (at < 0) return out;
    // The selector must start a rule (not be the tail of a longer selector).
    const before = css.slice(0, at).trimEnd();
    const open = at + selector.length + 1;
    const close = css.indexOf('}', open);
    if (before === '' || before.endsWith('}')) {
      for (const m of css.slice(open + 1, close).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
        out[m[1] ?? ''] = (m[2] ?? '').replace(/\s+/g, ' ').trim();
      }
    }
    from = close;
  }
}

/** The custom properties of each palette, comments ignored. */
export function parseTokens(css: string): Record<Palette, Record<string, string>> {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const light = declarations(clean, SELECTORS.light);
  const dark = { ...light, ...declarations(clean, SELECTORS.dark) };
  const dim = { ...dark, ...declarations(clean, SELECTORS['dark-dim']) };
  return { light, dark, 'dark-dim': dim };
}

type Rgba = [number, number, number, number];

function parseColour(colour: string): Rgba {
  const c = colour.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  if (hex !== null) {
    const h = hex[1] ?? '';
    const full = h.length === 3 ? [...h].map((d) => d + d).join('') : h;
    return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)).concat(1) as Rgba;
  }
  const fn = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(c);
  if (fn !== null) return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])];
  throw new Error(`unsupported colour: ${colour}`);
}

function luminance([r, g, b]: Rgba): number {
  const lin = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio (1 to 21). A translucent foreground is composited over the (opaque) background. */
export function contrast(fg: string, bg: string): number {
  const b = parseColour(bg);
  if (b[3] !== 1) throw new Error(`background must be opaque: ${bg}`);
  const f = parseColour(fg);
  const a = f[3];
  const over: Rgba = [f[0] * a + b[0] * (1 - a), f[1] * a + b[1] * (1 - a), f[2] * a + b[2] * (1 - a), 1];
  const l1 = luminance(over);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
