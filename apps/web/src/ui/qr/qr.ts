/**
 * A small QR code encoder (ISO/IEC 18004), written here so the TOTP secret never reaches a third-party library
 * (spec §4.6, §7). Byte mode with UTF-8 text, versions 1 to 10, the four error-correction levels, Reed–Solomon over
 * GF(256), format and version information, and the best of the eight masks by the standard's penalty rules.
 *
 * The structure follows the well-known reference construction (finder, separator, timing, alignment patterns, the
 * zigzag data placement, block interleaving); the tables below are the standard's for versions 1 to 10.
 */

export type QrEcc = 'L' | 'M' | 'Q' | 'H';

const MIN_VERSION = 1;
const MAX_VERSION = 10;

/** Error-correction codewords per block, by level, for versions 0 (unused) to 10. */
const ECC_PER_BLOCK: Record<QrEcc, readonly number[]> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};

/** Number of error-correction blocks, by level, for versions 0 (unused) to 10. */
const BLOCKS: Record<QrEcc, readonly number[]> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};

/** The two format bits of each level (the standard's order is M=00, L=01, H=10, Q=11). */
const FORMAT_BITS: Record<QrEcc, number> = { L: 1, M: 0, Q: 3, H: 2 };

const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

const bit = (x: number, i: number): boolean => ((x >>> i) & 1) !== 0;

/** Modules available for data and error correction (everything but the function patterns), in bits. */
function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(ver: number, ecc: QrEcc): number {
  return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver]! * BLOCKS[ecc][ver]!;
}

/** Centre coordinates of the alignment patterns along one axis. */
function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const count = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let pos = ver * 4 + 17 - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

// ---- Reed–Solomon over GF(256), primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D) -----------------

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** The generator polynomial of the given degree (roots α^0 … α^(degree-1)), leading coefficient dropped. */
function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    for (let i = 0; i < divisor.length; i++) result[i] = result[i]! ^ gfMultiply(divisor[i]!, factor);
  }
  return result;
}

/** Splits the data into blocks, adds each block's error correction, and interleaves them. */
function addEccAndInterleave(data: readonly number[], ver: number, ecc: QrEcc): number[] {
  const numBlocks = BLOCKS[ecc][ver]!;
  const eccLen = ECC_PER_BLOCK[ecc][ver]!;
  const raw = Math.floor(rawDataModules(ver) / 8);
  const numShort = numBlocks - (raw % numBlocks);
  const shortLen = Math.floor(raw / numBlocks);
  const divisor = rsDivisor(eccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dataLen = shortLen - eccLen + (i < numShort ? 0 : 1);
    const dat = data.slice(k, k + dataLen);
    k += dataLen;
    const block = [...dat];
    // Short blocks get a placeholder so every block has the same length while interleaving.
    if (i < numShort) block.push(-1);
    block.push(...rsRemainder(dat, divisor));
    blocks.push(block);
  }
  const result: number[] = [];
  for (let i = 0; i < blocks[0]!.length; i++) {
    for (const block of blocks) {
      const v = block[i]!;
      if (v !== -1) result.push(v);
    }
  }
  return result;
}

// ---- data bits ---------------------------------------------------------------------------------

/** Byte mode: indicator 0100, the byte count (8 bits up to version 9, 16 from version 10), the bytes. */
function encodeData(bytes: Uint8Array, ver: number, ecc: QrEcc): number[] {
  const capacity = dataCodewords(ver, ecc) * 8;
  const bits: number[] = [];
  const append = (value: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  append(0b0100, 4);
  append(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) append(b, 8);
  append(0, Math.min(4, capacity - bits.length));
  append(0, (8 - (bits.length % 8)) % 8);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!;
    codewords.push(b);
  }
  for (let pad = 0xec; codewords.length < capacity / 8; pad ^= 0xec ^ 0x11) codewords.push(pad);
  return codewords;
}

function fits(byteLength: number, ver: number, ecc: QrEcc): boolean {
  const needed = 4 + (ver <= 9 ? 8 : 16) + byteLength * 8;
  return needed <= dataCodewords(ver, ecc) * 8;
}

// ---- the symbol -------------------------------------------------------------------------------

class QrSymbol {
  readonly size: number;
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(readonly version: number) {
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.isFunction = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
  }

  set(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }

  drawFunctionPatterns(): void {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      this.set(6, i, i % 2 === 0);
      this.set(i, 6, i % 2 === 0);
    }
    this.drawFinder(3, 3);
    this.drawFinder(n - 4, 3);
    this.drawFinder(3, n - 4);
    const pos = alignmentPositions(this.version);
    const last = pos.length - 1;
    for (let i = 0; i <= last; i++) {
      for (let j = 0; j <= last; j++) {
        // The three corners are the finder patterns.
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
        this.drawAlignment(pos[i]!, pos[j]!);
      }
    }
    // Reserve the format areas now (real bits are drawn per mask) and draw the version blocks.
    this.drawFormat(0);
    this.drawVersion();
  }

  /** A finder pattern centred at (x, y) with its light separator. */
  private drawFinder(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) this.set(xx, yy, dist !== 2 && dist !== 4);
      }
    }
  }

  private drawAlignment(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) this.set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  /** The 15 format bits (level and mask, BCH(15,5), XOR 0x5412), both copies, and the dark module. */
  drawFormat(data: number): void {
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const n = this.size;
    for (let i = 0; i <= 5; i++) this.set(8, i, bit(bits, i));
    this.set(8, 7, bit(bits, 6));
    this.set(8, 8, bit(bits, 7));
    this.set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) this.set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) this.set(n - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) this.set(8, n - 15 + i, bit(bits, i));
    this.set(8, n - 8, true);
  }

  /** Version 7 and up: the 18 version bits (BCH(18,6)), in the two 6 × 3 blocks. */
  private drawVersion(): void {
    if (this.version < 7) return;
    let rem = this.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (this.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = bit(bits, i);
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.set(a, b, dark);
      this.set(b, a, dark);
    }
  }

  /** The codewords in the zigzag order: two-module columns from the right, up and down, skipping the timing column. */
  drawCodewords(data: readonly number[]): void {
    const n = this.size;
    let i = 0;
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < n; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? n - 1 - vert : vert;
          if (!this.isFunction[y]![x] && i < data.length * 8) {
            this.modules[y]![x] = bit(data[i >>> 3]!, 7 - (i & 7));
            i++;
          }
          // Remainder bits stay light.
        }
      }
    }
  }

  /** XORs the mask over the data modules (applying it twice undoes it). */
  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        if (this.isFunction[y]![x]) continue;
        let invert: boolean;
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0;
            break;
          case 1:
            invert = y % 2 === 0;
            break;
          case 2:
            invert = x % 3 === 0;
            break;
          case 3:
            invert = (x + y) % 3 === 0;
            break;
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }
        if (invert) this.modules[y]![x] = !this.modules[y]![x];
      }
    }
  }

  /** The standard's four penalty rules; the mask with the lowest score is used. */
  penalty(): number {
    const n = this.size;
    const m = this.modules;
    let score = 0;
    const lines: boolean[][] = [];
    for (let y = 0; y < n; y++) lines.push(m[y]!);
    for (let x = 0; x < n; x++) lines.push(m.map((row) => row[x]!));
    // Rule 3's patterns, with the light area outside the symbol counting as light.
    const finderLike = [true, false, true, true, true, false, true];
    for (const line of lines) {
      // Rule 1: runs of five or more modules of one colour.
      let run = 1;
      for (let i = 1; i <= n; i++) {
        if (i < n && line[i] === line[i - 1]) {
          run++;
        } else {
          if (run >= 5) score += PENALTY_N1 + (run - 5);
          run = 1;
        }
      }
      // Rule 3: 1:1:3:1:1 with four light modules on either side.
      const padded = [false, false, false, false, ...line, false, false, false, false];
      for (let i = 0; i + 7 <= padded.length; i++) {
        if (!finderLike.every((v, k) => padded[i + k] === v)) continue;
        const lightBefore = i >= 4 && [1, 2, 3, 4].every((k) => padded[i - k] === false);
        const lightAfter = i + 11 <= padded.length && [7, 8, 9, 10].every((k) => padded[i + k] === false);
        if (lightBefore) score += PENALTY_N3;
        if (lightAfter) score += PENALTY_N3;
      }
    }
    // Rule 2: 2 × 2 blocks of one colour.
    let dark = 0;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const c = m[y]![x]!;
        if (c) dark++;
        if (x + 1 < n && y + 1 < n && c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += PENALTY_N2;
      }
    }
    // Rule 4: the share of dark modules away from 50 %, in steps of 5 %.
    const total = n * n;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    score += Math.max(0, k) * PENALTY_N4;
    return score;
  }
}

/**
 * The modules of the QR code of `text` (or of raw bytes) (row by row, `true` = dark), without the quiet zone: byte mode with the text's
 * UTF-8 bytes, the smallest version from 1 to 10 that holds it at the level (default 'M'), the best of the 8 masks.
 * Throws `RangeError` when the text does not fit in version 10.
 */
export function qrMatrix(text: string | Uint8Array, opts?: { ecc?: QrEcc }): boolean[][] {
  const ecc = opts?.ecc ?? 'M';
  const bytes = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  let version = 0;
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    if (fits(bytes.length, v, ecc)) {
      version = v;
      break;
    }
  }
  if (version === 0) throw new RangeError(`The text does not fit in a version ${MAX_VERSION} QR code at level ${ecc}`);

  const codewords = addEccAndInterleave(encodeData(bytes, version, ecc), version, ecc);
  const symbol = new QrSymbol(version);
  symbol.drawFunctionPatterns();
  symbol.drawCodewords(codewords);

  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    symbol.applyMask(mask);
    symbol.drawFormat((FORMAT_BITS[ecc] << 3) | mask);
    const score = symbol.penalty();
    if (score < bestScore) {
      best = mask;
      bestScore = score;
    }
    symbol.applyMask(mask);
  }
  symbol.applyMask(best);
  symbol.drawFormat((FORMAT_BITS[ecc] << 3) | best);
  return symbol.modules.map((row) => [...row]);
}
