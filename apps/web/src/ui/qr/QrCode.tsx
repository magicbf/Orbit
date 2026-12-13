import { useMemo, type JSX } from 'react';
import { qrMatrix } from './qr';

/** The quiet zone the standard asks for, in modules. */
const QUIET = 4;
/**
 * The light theme's ink (`#1E1638`) on white in every theme: scanners expect dark modules on a light background, so
 * the code keeps that look in dark mode too (a theme's light `--text` would invert it).
 */
const INK = '#1E1638';
const PAPER = '#FFFFFF';

export interface QrCodeProps {
  /** The text to encode (byte mode, UTF-8), or raw bytes. */
  text: string | Uint8Array;
  /** The accessible name; the text itself is not exposed (it may hold a secret). */
  label: string;
  /** Width and height in CSS pixels (default 200); CSS may scale it down to fit. */
  size?: number;
}

/**
 * A QR code as an SVG image: a white square with a 4-module quiet zone and one path for the dark modules. Presentation
 * attributes only (no inline `style`, CSP `style-src 'self'`); `shape-rendering="crispEdges"` keeps module edges sharp.
 */
export function QrCode({ text, label, size = 200 }: QrCodeProps): JSX.Element {
  const { n, d } = useMemo(() => {
    const m = qrMatrix(text);
    let path = '';
    m.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) path += `M${x + QUIET} ${y + QUIET}h1v1h-1z`;
      });
    });
    return { n: m.length + 2 * QUIET, d: path };
  }, [text]);
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${n} ${n}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      focusable="false"
    >
      <rect x="0" y="0" width={n} height={n} fill={PAPER} />
      <path d={d} fill={INK} />
    </svg>
  );
}
