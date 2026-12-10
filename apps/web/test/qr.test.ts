import jsQR from 'jsqr';
import { describe, expect, it } from 'vitest';
import { qrMatrix } from '../src/ui/qr/qr';

const SCALE = 8;
const QUIET = 4;

/** The matrix as an RGBA image: 8 px per module, a 4-module light quiet zone, dark = black. */
function toRgba(m: boolean[][]): { data: Uint8ClampedArray; width: number; height: number } {
  const n = m.length;
  const width = (n + 2 * QUIET) * SCALE;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (m[y]![x] !== true) continue;
      for (let dy = 0; dy < SCALE; dy++) {
        for (let dx = 0; dx < SCALE; dx++) {
          const px = ((y + QUIET) * SCALE + dy) * width + (x + QUIET) * SCALE + dx;
          data[px * 4] = 0;
          data[px * 4 + 1] = 0;
          data[px * 4 + 2] = 0;
        }
      }
    }
  }
  return { data, width, height: width };
}

function decode(text: string, ecc?: 'L' | 'M' | 'Q' | 'H') {
  const m = qrMatrix(text, ecc === undefined ? undefined : { ecc });
  const img = toRgba(m);
  return { m, result: jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' }) };
}

const versionOf = (m: boolean[][]): number => (m.length - 17) / 4;

/** Byte-mode capacity at 'M' for version 10 (ISO/IEC 18004 table 7). */
const LONGEST_M = 213;

const SECRET_32 = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const URI_100 = `otpauth://totp/Orbit:mayachen?secret=${'JBSWY3DPEHPK3PXP'}&issuer=Orbit&algorithm=SHA1&digits=6&period=30`;
const URI_140 = `otpauth://totp/Orbit:maya_chen_the_second?secret=${SECRET_32}&issuer=Orbit&algorithm=SHA1&digits=6&period=30&x=${'y'.repeat(9)}`;
const URI_NON_ASCII = `otpauth://totp/Orbit:${encodeURIComponent('ünïcødé')}?secret=${SECRET_32}&issuer=Orbit — ☄️ 日本語`;

describe('qrMatrix', () => {
  it('size is 17 + 4 × version', () => {
    for (const [text, version] of [
      ['HELLO', 1],
      ['x'.repeat(14), 1],
      ['x'.repeat(15), 2],
      ['x'.repeat(LONGEST_M), 10],
    ] as const) {
      const m = qrMatrix(text);
      expect(m.length).toBe(17 + 4 * version);
      for (const row of m) expect(row.length).toBe(m.length);
    }
    // Every version from 1 to 10 is reachable and square.
    const sizes = new Set<number>();
    for (let len = 1; len <= LONGEST_M; len += 3) sizes.add(qrMatrix('a'.repeat(len)).length);
    expect([...sizes].sort((a, b) => a - b)).toEqual([21, 25, 29, 33, 37, 41, 45, 49, 53, 57]);
  });

  it('the three finder patterns and timing patterns are present', () => {
    for (const text of ['HELLO', URI_140, 'x'.repeat(LONGEST_M)]) {
      const m = qrMatrix(text);
      const n = m.length;
      const finderAt = (x0: number, y0: number): void => {
        for (let dy = 0; dy < 7; dy++) {
          for (let dx = 0; dx < 7; dx++) {
            const ring = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
            expect(m[y0 + dy]![x0 + dx], `finder (${x0},${y0}) +(${dx},${dy})`).toBe(ring !== 2);
          }
        }
        // The light separator around it.
        for (let i = -1; i <= 7; i++) {
          for (const [x, y] of [
            [x0 - 1, y0 + i],
            [x0 + 7, y0 + i],
            [x0 + i, y0 - 1],
            [x0 + i, y0 + 7],
          ] as const) {
            if (x >= 0 && y >= 0 && x < n && y < n) expect(m[y]![x], `separator (${x},${y})`).toBe(false);
          }
        }
      };
      finderAt(0, 0);
      finderAt(n - 7, 0);
      finderAt(0, n - 7);
      for (let i = 8; i < n - 8; i++) {
        expect(m[6]![i], `timing row ${i}`).toBe(i % 2 === 0);
        expect(m[i]![6], `timing column ${i}`).toBe(i % 2 === 0);
      }
      // The dark module beside the bottom-left finder.
      expect(m[n - 8]![8]).toBe(true);
    }
  });

  it('decodes with jsQR for: "HELLO", a 100-character otpauth URI, a 140-character URI with a 32-character secret, a URI with non-ASCII, the longest string that fits at \'M\'', () => {
    expect(URI_100.length).toBe(100);
    expect(URI_140.length).toBe(140);
    expect(URI_140).toContain(`secret=${SECRET_32}&`);
    const cases = ['HELLO', URI_100, URI_140, URI_NON_ASCII, 'Z'.repeat(LONGEST_M), 'é'.repeat(Math.floor(LONGEST_M / 2))];
    for (const text of cases) {
      const { m, result } = decode(text);
      expect(result, `decodes ${text.slice(0, 40)}`).not.toBeNull();
      expect(result!.data).toBe(text);
      expect(result!.binaryData).toEqual([...new TextEncoder().encode(text)]);
      expect(result!.version).toBe(versionOf(m));
    }
    expect(versionOf(qrMatrix('Z'.repeat(LONGEST_M)))).toBe(10);
  });

  it('decodes at every ECC level and every version 1 to 10', () => {
    for (const ecc of ['L', 'M', 'Q', 'H'] as const) {
      const seen = new Set<number>();
      for (let len = 1; len < 300; len += 2) {
        const text = 'k'.repeat(len);
        let m: boolean[][];
        try {
          m = qrMatrix(text, { ecc });
        } catch (e) {
          expect(e).toBeInstanceOf(RangeError);
          break;
        }
        const v = versionOf(m);
        if (seen.has(v)) continue;
        seen.add(v);
        const { result } = decode(text, ecc);
        expect(result?.data, `ecc ${ecc} version ${v}`).toBe(text);
      }
      expect([...seen].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
  });

  it('deterministic output', () => {
    expect(qrMatrix(URI_140)).toEqual(qrMatrix(URI_140));
    expect(qrMatrix('HELLO', { ecc: 'Q' })).toEqual(qrMatrix('HELLO', { ecc: 'Q' }));
    expect(qrMatrix('HELLO')).toEqual(qrMatrix('HELLO', { ecc: 'M' }));
    expect(qrMatrix('HELLO')).not.toEqual(qrMatrix('HELLP'));
  });

  it('RangeError when the text is too long', () => {
    expect(() => qrMatrix('Z'.repeat(LONGEST_M + 1))).toThrow(RangeError);
    // Bytes count, not characters: 107 two-byte characters are 214 bytes.
    expect(() => qrMatrix('é'.repeat(107))).toThrow(RangeError);
    expect(() => qrMatrix('Z'.repeat(271), { ecc: 'L' })).not.toThrow();
    expect(() => qrMatrix('Z'.repeat(272), { ecc: 'L' })).toThrow(RangeError);
    expect(() => qrMatrix('Z'.repeat(119), { ecc: 'H' })).not.toThrow();
    expect(() => qrMatrix('Z'.repeat(120), { ecc: 'H' })).toThrow(RangeError);
  });

  it('ecc levels change the size for the same text', () => {
    const sizes = (['L', 'M', 'Q', 'H'] as const).map((ecc) => qrMatrix(URI_100, { ecc }).length);
    for (let i = 1; i < sizes.length; i++) expect(sizes[i]!).toBeGreaterThan(sizes[i - 1]!);
    expect(qrMatrix(URI_100).length).toBe(sizes[1]);
  });
});
