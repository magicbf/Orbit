import { useId, type JSX } from 'react';

/**
 * The dark theme's galaxy layer (spec §4.7): two static SVG star fields that twinkle slowly, faint nebula glows and an
 * occasional shooting star, all styled by `styles/effects.css` (CSS only: opacity, filter and transform animate; the
 * motion stops for reduced motion, for Stars off and while the tab is hidden). Hidden in the light theme.
 *
 * Place it as the first child of an `.orbit-sky` region, behind content. It must never sit behind text: put it only
 * where the background shows through (the conversation backdrop, empty space), and give text on it an opaque surface.
 */

interface Star {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly fill: string;
  readonly opacity: number;
  readonly sparkle: boolean;
}

const FILLS = ['#FFFFFF', '#D9C8FF', '#F3C6F7'] as const;

/** Deterministic star positions (mulberry32), so every render and every build draws the same sky. */
function field(seed: number, size: number, count: number): Star[] {
  let s = seed >>> 0;
  const rand = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const stars: Star[] = [];
  for (let i = 0; i < count; i += 1) {
    const sparkle = rand() < 0.08;
    stars.push({
      x: Math.round(rand() * size * 10) / 10,
      y: Math.round(rand() * size * 10) / 10,
      r: sparkle ? 1.6 + rand() * 1.2 : 0.4 + rand() * 0.85,
      fill: FILLS[Math.floor(rand() * FILLS.length)] ?? '#FFFFFF',
      opacity: Math.round((sparkle ? 0.55 + rand() * 0.35 : 0.2 + rand() * 0.6) * 100) / 100,
      sparkle,
    });
  }
  return stars;
}

function sparklePath({ x, y, r }: Star): string {
  const q = (dx: number, dy: number): string => `Q${x} ${y} ${(x + dx).toFixed(1)} ${(y + dy).toFixed(1)}`;
  return `M${x} ${(y - r).toFixed(1)}${q(r, 0)}${q(0, r)}${q(-r, 0)}${q(0, -r)}Z`;
}

const LAYERS = [
  { name: 'far', size: 610, stars: field(0x0b17, 610, 46) },
  { name: 'near', size: 520, stars: field(0x5eed, 520, 34) },
] as const;

export function Stars(): JSX.Element {
  const id = useId().replace(/[^\w-]/g, '');
  return (
    <div className="orbit-stars" aria-hidden="true">
      {LAYERS.map((layer) => {
        const pattern = `orbit-stars-${id}-${layer.name}`;
        return (
          <svg
            key={layer.name}
            className={`orbit-stars__layer orbit-stars__layer--${layer.name}`}
            width="100%"
            height="100%"
            focusable="false"
          >
            <defs>
              <pattern id={pattern} width={layer.size} height={layer.size} patternUnits="userSpaceOnUse">
                {layer.stars.map((s, i) =>
                  s.sparkle ? (
                    <path key={i} d={sparklePath(s)} fill={s.fill} opacity={s.opacity} />
                  ) : (
                    <circle key={i} cx={s.x} cy={s.y} r={s.r.toFixed(2)} fill={s.fill} opacity={s.opacity} />
                  ),
                )}
              </pattern>
            </defs>
            <rect width="100%" height="100%" fill={`url(#${pattern})`} />
          </svg>
        );
      })}
      <span className="orbit-stars__shoot" />
    </div>
  );
}
