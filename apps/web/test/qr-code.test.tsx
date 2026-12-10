import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { QrCode } from '../src/ui/qr/QrCode';
import { qrMatrix } from '../src/ui/qr/qr';

const URI = 'otpauth://totp/Orbit:maya?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Orbit';

/** The dark modules the path draws ("M x y h1v1h-1z" per module, in quiet-zone coordinates). */
function modulesOf(d: string): Set<string> {
  const out = new Set<string>();
  for (const m of d.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) out.add(`${Number(m[1])},${Number(m[2])}`);
  return out;
}

describe('QrCode', () => {
  it('renders an SVG image with the label, a 4-module quiet zone, dark modules on a white background', () => {
    const { container } = render(<QrCode text={URI} label="QR code for your authenticator app" size={240} />);
    const svg = screen.getByRole('img', { name: 'QR code for your authenticator app' });
    expect(svg.tagName.toLowerCase()).toBe('svg');
    const m = qrMatrix(URI);
    const n = m.length + 8;
    expect(svg).toHaveAttribute('viewBox', `0 0 ${n} ${n}`);
    expect(svg).toHaveAttribute('width', '240');
    expect(svg).toHaveAttribute('height', '240');

    // A white background over the whole symbol, quiet zone included, whatever the theme.
    const rect = svg.querySelector('rect');
    expect(rect).toHaveAttribute('width', String(n));
    expect(rect).toHaveAttribute('height', String(n));
    expect(rect?.getAttribute('fill')?.toLowerCase()).toBe('#ffffff');

    // Exactly the dark modules of the matrix, offset by the quiet zone, in a dark ink (not a theme colour).
    const path = svg.querySelector('path');
    const fill = path?.getAttribute('fill') ?? '';
    expect(fill).toMatch(/^#[0-9a-f]{6}$/i);
    expect(fill.toLowerCase()).not.toBe('#ffffff');
    const want = new Set<string>();
    m.forEach((row, y) => row.forEach((dark, x) => (dark ? want.add(`${x + 4},${y + 4}`) : undefined)));
    expect(modulesOf(path?.getAttribute('d') ?? '')).toEqual(want);

    // No inline styles (CSP style-src 'self'), and the label only: the text is not exposed as text.
    expect(container.querySelector('[style]')).toBeNull();
    expect(container.textContent).toBe('');
    expect(container.innerHTML).not.toContain('JBSWY3DP');
  });

  it('the dark ink has strong contrast against white', () => {
    render(<QrCode text="HELLO" label="QR" />);
    const fill = screen.getByRole('img', { name: 'QR' }).querySelector('path')!.getAttribute('fill')!;
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(fill.slice(i, i + 2), 16) / 255);
    const lin = (c: number): number => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const lum = 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
    expect(1.05 / (lum + 0.05)).toBeGreaterThan(12);
  });
});
