import { describe, expect, it } from 'vitest';
import { contrast, parseTokens, PALETTES, type Palette } from '../scripts/contrast';
import componentsCss from '../src/styles/components.css?raw';
import tokensCss from '../src/styles/tokens.css?raw';

/** WCAG 2.x AA: 4.5:1 for body text, 3:1 for large text and UI parts. */
const BODY = 4.5;

interface Pair {
  /** What the pair is used for, as named in a failure. */
  readonly use: string;
  readonly fg: string;
  readonly bg: string;
  readonly min: number;
}

/**
 * Every text colour later screens put on a background. Own-bubble text is checked against each colour stop of
 * `--gradient` separately (added below), so text stays readable wherever it wraps inside the bubble.
 */
const PAIRS: readonly Pair[] = [
  { use: 'primary text on background', fg: '--text', bg: '--bg', min: BODY },
  { use: 'primary text on surface', fg: '--text', bg: '--surface', min: BODY },
  { use: 'primary text on surface-2', fg: '--text', bg: '--surface-2', min: BODY },
  { use: 'secondary text on background', fg: '--text-2', bg: '--bg', min: BODY },
  { use: 'secondary text on surface', fg: '--text-2', bg: '--surface', min: BODY },
  { use: 'secondary text on surface-2', fg: '--text-2', bg: '--surface-2', min: BODY },
  { use: 'placeholder (secondary text) in a field on surface-2', fg: '--text-2', bg: '--surface-2', min: BODY },
  { use: 'placeholder (secondary text) in a field on surface', fg: '--text-2', bg: '--surface', min: BODY },
  { use: 'accent text (links) on background', fg: '--accent', bg: '--bg', min: BODY },
  { use: 'accent text (links) on surface', fg: '--accent', bg: '--surface', min: BODY },
  { use: 'accent text (links) on surface-2', fg: '--accent', bg: '--surface-2', min: BODY },
  { use: 'text on an accent fill', fg: '--accent-contrast', bg: '--accent', min: BODY },
  { use: 'incoming bubble text', fg: '--bubble-in-text', bg: '--bubble-in', min: BODY },
  { use: 'error text on background', fg: '--danger', bg: '--bg', min: BODY },
  { use: 'error text on surface', fg: '--danger', bg: '--surface', min: BODY },
  { use: 'error text on surface-2', fg: '--danger', bg: '--surface-2', min: BODY },
  { use: 'success text on background', fg: '--success', bg: '--bg', min: BODY },
  { use: 'success text on surface', fg: '--success', bg: '--surface', min: BODY },
  { use: 'success text on surface-2', fg: '--success', bg: '--surface-2', min: BODY },
];

const HEX = /#[0-9a-f]{3,8}\b/gi;

function resolve(tokens: Record<string, string>, name: string, palette: Palette): string {
  const value = tokens[name];
  if (value === undefined) throw new Error(`${palette}: token ${name} is not defined`);
  return value;
}

describe('contrast()', () => {
  it('is 21 for black on white and 1 for equal colours', () => {
    expect(contrast('#000', '#fff')).toBeCloseTo(21, 5);
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#6A3DE8', '#6a3de8')).toBeCloseTo(1, 5);
  });

  it('composites a translucent foreground over the background', () => {
    expect(contrast('rgba(0, 0, 0, 0)', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrast('rgba(0,0,0,1)', '#ffffff')).toBeCloseTo(21, 5);
  });
});

describe('parseTokens()', () => {
  it('reads the three palettes, the dark ones inheriting what they do not override', () => {
    const css = `:root { --a: #fff; --b: 1px; }
      [data-theme='dark'] { --a: #000; }
      [data-theme='dark'][data-amoled='0'] { /* dim */ --a: #111; }`;
    const p = parseTokens(css);
    expect(p.light).toEqual({ '--a': '#fff', '--b': '1px' });
    expect(p.dark).toEqual({ '--a': '#000', '--b': '1px' });
    expect(p['dark-dim']).toEqual({ '--a': '#111', '--b': '1px' });
  });
});

describe('design tokens meet WCAG AA', () => {
  const palettes = parseTokens(tokensCss);

  for (const palette of PALETTES) {
    describe(palette, () => {
      const tokens = palettes[palette];
      const stops = (resolve(tokens, '--gradient', palette).match(HEX) ?? []).map((s) => s);
      const pairs: Pair[] = [
        ...PAIRS,
        ...stops.map((stop, i) => ({
          use: `own bubble text on gradient stop ${i + 1} (${stop})`,
          fg: '--bubble-out-text',
          bg: stop,
          min: BODY,
        })),
      ];

      it('has a gradient with at least three colour stops', () => {
        expect(stops.length).toBeGreaterThanOrEqual(3);
      });

      for (const pair of pairs) {
        it(`${pair.use}: ${pair.fg} on ${pair.bg} >= ${pair.min}`, () => {
          const fg = resolve(tokens, pair.fg, palette);
          const bg = pair.bg.startsWith('--') ? resolve(tokens, pair.bg, palette) : pair.bg;
          const ratio = contrast(fg, bg);
          expect(
            ratio,
            `${palette}: ${pair.use} (${pair.fg} ${fg} on ${pair.bg} ${bg}) is ${ratio.toFixed(2)}:1, needs ${pair.min}:1`,
          ).toBeGreaterThanOrEqual(pair.min);
        });
      }
    });
  }

  it('defines every token later screens use, in light', () => {
    const names = [
      '--bg', '--surface', '--surface-2', '--border', '--text', '--text-2', '--accent', '--accent-contrast',
      '--gradient', '--bubble-in', '--bubble-in-text', '--bubble-out-text', '--danger', '--success', '--shadow',
      '--radius-s', '--radius-m', '--radius-l', '--space-1', '--space-2', '--space-3', '--space-4', '--space-5',
      '--space-6', '--space-7', '--space-8', '--tap',
    ];
    const missing = names.filter((n) => palettes.light[n] === undefined);
    expect(missing).toEqual([]);
    expect(palettes.light['--tap']).toBe('44px');
  });

  it('uses the fixed background values', () => {
    expect(palettes.light['--bg']?.toUpperCase()).toBe('#FAF8FF');
    expect(palettes.light['--surface']?.toUpperCase()).toBe('#FFFFFF');
    expect(palettes.light['--text']?.toUpperCase()).toBe('#1E1638');
    expect(palettes.dark['--bg']?.toUpperCase()).toBe('#000000');
    expect(palettes.dark['--text']?.toUpperCase()).toBe('#EEEAFB');
    expect(palettes['dark-dim']['--bg']?.toUpperCase()).toBe('#0B0813');
  });
});

describe('bubble meta text (time, delivery mark)', () => {
  it('is not faded: it keeps the bubble text colour, which the pairs above check at full opacity', () => {
    const rule = /^\.bubble__meta\s*\{([^}]*)\}/m.exec(componentsCss)?.[1] ?? '';
    expect(rule).not.toBe('');
    expect(rule).not.toMatch(/opacity/);
    expect(rule).not.toMatch(/(^|[;\s])color:/);
  });
});
