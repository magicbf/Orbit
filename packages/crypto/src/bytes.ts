import { CryptoError } from './errors';
import { sodium } from './sodium';

export type Bytes = Uint8Array;

export function concat(...parts: Bytes[]): Bytes {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Constant-time comparison; different lengths yield false. */
export function equal(a: Bytes, b: Bytes): boolean {
  if (a.length !== b.length) return false;
  return sodium().memcmp(a, b);
}

export function u8(n: number): Bytes {
  if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new CryptoError('bad_length', 'u8 out of range');
  return Uint8Array.of(n);
}

export function u16be(n: number): Bytes {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new CryptoError('bad_length', 'u16 out of range');
  return Uint8Array.of(n >>> 8, n & 0xff);
}

export function u32be(n: number): Bytes {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new CryptoError('bad_length', 'u32 out of range');
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

/** Accepts integers 0 to 2^53-1. */
export function u64be(n: number): Bytes {
  if (!Number.isSafeInteger(n) || n < 0) throw new CryptoError('bad_length', 'u64 out of range');
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(n / 0x100000000));
  view.setUint32(4, n % 0x100000000);
  return out;
}

export function utf8(s: string): Bytes {
  return new TextEncoder().encode(s);
}

export function fromUtf8(b: Bytes): string {
  return new TextDecoder().decode(b);
}

export function toBase64Url(b: Bytes): string {
  const s = sodium();
  return s.to_base64(b, s.base64_variants.URLSAFE_NO_PADDING);
}

export function fromBase64Url(str: string): Bytes {
  const s = sodium();
  return s.from_base64(str, s.base64_variants.URLSAFE_NO_PADDING);
}

export function toHex(b: Bytes): string {
  return sodium().to_hex(b);
}

export function fromHex(str: string): Bytes {
  return sodium().from_hex(str);
}

/** Sequential big-endian reader; short reads and trailing bytes throw `bad_length`. */
export class ByteReader {
  private pos = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Bytes) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private take(n: number): number {
    if (this.pos + n > this.buf.length) throw new CryptoError('bad_length', 'short read');
    const at = this.pos;
    this.pos += n;
    return at;
  }

  u8(): number {
    return this.view.getUint8(this.take(1));
  }

  u16(): number {
    return this.view.getUint16(this.take(2));
  }

  u32(): number {
    return this.view.getUint32(this.take(4));
  }

  u64(): number {
    const at = this.take(8);
    const hi = this.view.getUint32(at);
    const lo = this.view.getUint32(at + 4);
    if (hi > 0x1fffff) throw new CryptoError('bad_length', 'u64 exceeds 2^53-1');
    return hi * 0x100000000 + lo;
  }

  bytes(n: number): Bytes {
    const at = this.take(n);
    return this.buf.slice(at, at + n);
  }

  rest(): Bytes {
    return this.bytes(this.buf.length - this.pos);
  }

  end(): void {
    if (this.pos !== this.buf.length) throw new CryptoError('bad_length', 'trailing bytes');
  }
}
