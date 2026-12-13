import { describe, expect, it } from 'vitest';
import { CONTENT, decodeContent, encodeContent, type MessageContent } from '../src/index';

const ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const base: MessageContent = { id: ID, t: 1_700_000_000_000, kind: 'text', body: 'hi' };

const enc = new TextEncoder();

/** Pads raw bytes the same way encodeContent does: 0x80 then zeros to a multiple of 256. */
function pad(json: Uint8Array): Uint8Array {
  const len = Math.ceil((json.length + 1) / CONTENT.padBucket) * CONTENT.padBucket;
  const out = new Uint8Array(len);
  out.set(json);
  out[json.length] = 0x80;
  return out;
}

function padJson(value: unknown): Uint8Array {
  return pad(enc.encode(JSON.stringify(value)));
}

function validObject(): Record<string, unknown> {
  return { v: 1, id: ID, t: 5, kind: 'text', body: 'hello' };
}

describe('encodeContent / decodeContent', () => {
  it('round-trips text with emoji', () => {
    const plain = { ...base, body: 'héllo 👋' };
    expect(decodeContent(encodeContent(plain))).toEqual(plain);
    const synced = { ...plain, syncTo: 'bob' };
    expect(decodeContent(encodeContent(synced))).toEqual(synced);
  });

  it('pads to 256', () => {
    for (const n of [1, 100, 8000]) {
      const out = encodeContent({ ...base, body: 'a'.repeat(n) });
      expect(out.length % 256).toBe(0);
      expect(out.length).toBeGreaterThanOrEqual(256);
      let last = out.length - 1;
      while (out[last] === 0) last--;
      expect(out[last]).toBe(0x80);
    }
    expect(encodeContent({ ...base, body: 'a' }).length).toBe(256);
    expect(encodeContent({ ...base, body: 'a'.repeat(100) }).length).toBe(256);
  });

  it.each([
    ['empty body', { body: '' }],
    ['8001 units', { body: 'a'.repeat(8001) }],
    ['lone surrogate', { body: 'a\uD800' }],
    ['short id', { id: 'short' }],
    ['non-canonical id last char', { id: 'AAAAAAAAAAAAAAAAAAAAAB' }],
    ['negative t', { t: -1 }],
    ['fractional t', { t: 1.5 }],
    ['uppercase syncTo', { syncTo: 'Bob' }],
    ['too short syncTo', { syncTo: 'x' }],
  ])('encode rejects %s', (_label, patch) => {
    expect(() => encodeContent({ ...base, ...patch } as MessageContent)).toThrow(RangeError);
  });

  it('encode accepts the 8000 unit boundary', () => {
    expect(() => encodeContent({ ...base, body: 'a'.repeat(8000) })).not.toThrow();
  });

  describe('decode returns null', () => {
    const cases: Array<[string, () => Uint8Array]> = [
      ['empty input', () => new Uint8Array(0)],
      [
        'random 1 MiB',
        () => {
          const b = new Uint8Array(1 << 20);
          for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
          return b;
        },
      ],
      ['no 0x80 marker', () => {
        const j = enc.encode(JSON.stringify(validObject()));
        const out = new Uint8Array(256);
        out.set(j);
        return out;
      }],
      ['non-zero bytes after the marker', () => {
        const out = padJson(validObject());
        out[out.length - 1] = 1;
        return out;
      }],
      ['length not a multiple of 256', () => padJson(validObject()).subarray(0, 255)],
      ['v 2', () => padJson({ ...validObject(), v: 2 })],
      ['kind image', () => padJson({ ...validObject(), kind: 'image' })],
      ['JSON array', () => padJson([validObject()])],
      ['JSON null', () => padJson(null)],
      ['empty body', () => padJson({ ...validObject(), body: '' })],
      ['8001 unit body', () => padJson({ ...validObject(), body: 'a'.repeat(8001) })],
      ['lone surrogate body', () => pad(enc.encode('{"v":1,"id":"' + ID + '","t":5,"kind":"text","body":"\\ud800"}'))],
      ['id of wrong length', () => padJson({ ...validObject(), id: 'short' })],
      ['non-canonical id', () => padJson({ ...validObject(), id: 'AAAAAAAAAAAAAAAAAAAAAB' })],
      ['t as string', () => padJson({ ...validObject(), t: '5' })],
      ['negative t', () => padJson({ ...validObject(), t: -1 })],
      ['syncTo Bob', () => padJson({ ...validObject(), syncTo: 'Bob' })],
      ['syncTo null', () => padJson({ ...validObject(), syncTo: null })],
      ['invalid UTF-8 inside the JSON', () => {
        const j = enc.encode(JSON.stringify(validObject()));
        const bad = new Uint8Array(j.length + 1);
        bad.set(j.subarray(0, j.length - 1));
        bad[j.length - 1] = 0xff;
        bad[j.length] = 0x7d;
        return pad(bad);
      }],
    ];
    it.each(cases)('%s', (_label, make) => {
      const bytes = make();
      expect(() => decodeContent(bytes)).not.toThrow();
      expect(decodeContent(bytes)).toBeNull();
    });
  });

  it('decode ignores unknown extra fields', () => {
    const out = decodeContent(padJson({ ...validObject(), extra: [1, 2], other: { a: 1 } }));
    expect(out).toEqual({ id: ID, t: 5, kind: 'text', body: 'hello' });
  });

  it('random round trip', () => {
    for (let i = 0; i < 200; i++) {
      const len = 1 + Math.floor(Math.random() * 300);
      let body = '';
      while (body.length < len) {
        if (Math.random() < 0.3) {
          body += String.fromCodePoint(0x10000 + Math.floor(Math.random() * 0xfffff));
        } else {
          let cp = Math.floor(Math.random() * 0xffff);
          if (cp >= 0xd800 && cp <= 0xdfff) cp = 0x41;
          body += String.fromCharCode(cp);
        }
      }
      const c: MessageContent = { ...base, body };
      expect(decodeContent(encodeContent(c))).toEqual(c);
    }
  });

  it('round-trips a backup_key content', () => {
    const c: MessageContent = { id: ID, t: 7, kind: 'backup_key', key: 'A'.repeat(43) };
    const bytes = encodeContent(c);
    expect(bytes.length % CONTENT.padBucket).toBe(0);
    expect(decodeContent(bytes)).toEqual(c);
  });

  it('rejects a backup_key with a body, syncTo or a 31-byte key', () => {
    const k = 'A'.repeat(43);
    const wire = { v: 1, id: ID, t: 7, kind: 'backup_key', key: k };
    expect(decodeContent(padJson(wire))).not.toBeNull();
    expect(decodeContent(padJson({ ...wire, body: 'x' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, syncTo: 'bob' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key: 'A'.repeat(42) }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key: 'A'.repeat(43) + '=' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key: undefined }))).toBeNull();
    expect(() => encodeContent({ ...wire, kind: 'backup_key', key: 'A'.repeat(42) } as MessageContent)).toThrow(RangeError);
  });
});

describe('profile_key content', () => {
  const key = 'A'.repeat(43);
  const wire = { v: 1, id: ID, t: 7, kind: 'profile_key', key };

  it('round-trips', () => {
    const c: MessageContent = { id: ID, t: 7, kind: 'profile_key', key };
    expect(decodeContent(encodeContent(c))).toEqual(c);
  });

  it('rejects a body, a syncTo, a 31-byte key and a missing key', () => {
    expect(decodeContent(padJson(wire))).not.toBeNull();
    expect(decodeContent(padJson({ ...wire, body: 'x' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, syncTo: 'bob' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key: 'A'.repeat(42) }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key: undefined }))).toBeNull();
    expect(() => encodeContent({ ...wire, key: 'A'.repeat(42) } as unknown as MessageContent)).toThrow(RangeError);
  });
});

describe('contact_state content', () => {
  const key = 'A'.repeat(43);
  const wire = { v: 1, id: ID, t: 7, kind: 'contact_state', username: 'bob', identityKey: key, state: 'trusted', verified: true };

  it.each(['trusted', 'blocked', 'deleted'] as const)('round-trips state %s', (state) => {
    const c: MessageContent = { id: ID, t: 7, kind: 'contact_state', username: 'bob', identityKey: key, state, verified: false };
    expect(decodeContent(encodeContent(c))).toEqual(c);
  });

  it('rejects invalid fields', () => {
    expect(decodeContent(padJson(wire))).not.toBeNull();
    expect(decodeContent(padJson({ ...wire, state: 'request' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, username: 'Bob' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, username: 'b' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, verified: 'true' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, verified: undefined }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, syncTo: 'bob' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, body: 'x' }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, key }))).toBeNull();
    expect(decodeContent(padJson({ ...wire, identityKey: 'A'.repeat(42) }))).toBeNull();
    expect(() => encodeContent({ ...wire, state: 'request' } as unknown as MessageContent)).toThrow(RangeError);
  });
});

describe('read, typing and settings content', () => {
  const ID2 = 'AAAAAAAAAAAAAAAAAAAAAQ';
  const read = { v: 1, id: ID, t: 7, kind: 'read', ids: [ID2] };
  const typing = { v: 1, id: ID, t: 7, kind: 'typing' };
  const settings = { v: 1, id: ID, t: 7, kind: 'settings', readReceipts: true, typing: false };

  it('round-trips each kind', () => {
    const cs: MessageContent[] = [
      { id: ID, t: 7, kind: 'read', ids: [ID2] },
      { id: ID, t: 7, kind: 'read', ids: [ID2, ID], conversation: 'bob' },
      { id: ID, t: 7, kind: 'typing' },
      { id: ID, t: 7, kind: 'settings', readReceipts: false, typing: true },
    ];
    for (const c of cs) expect(decodeContent(encodeContent(c))).toEqual(c);
  });

  it('rejects invalid read fields', () => {
    expect(decodeContent(padJson(read))).not.toBeNull();
    expect(decodeContent(padJson({ ...read, ids: [] }))).toBeNull();
    expect(decodeContent(padJson({ ...read, ids: Array(101).fill(ID2) }))).toBeNull();
    expect(decodeContent(padJson({ ...read, ids: Array(100).fill(ID2) }))).not.toBeNull();
    expect(decodeContent(padJson({ ...read, ids: ['short'] }))).toBeNull();
    expect(decodeContent(padJson({ ...read, ids: [5] }))).toBeNull();
    expect(decodeContent(padJson({ ...read, ids: undefined }))).toBeNull();
    expect(decodeContent(padJson({ ...read, conversation: 'Bob' }))).toBeNull();
    expect(decodeContent(padJson({ ...read, body: 'x' }))).toBeNull();
    expect(() => encodeContent({ ...read, ids: [] } as unknown as MessageContent)).toThrow(RangeError);
  });

  it('rejects invalid settings fields', () => {
    expect(decodeContent(padJson(settings))).not.toBeNull();
    expect(decodeContent(padJson({ ...settings, readReceipts: 'yes' }))).toBeNull();
    expect(decodeContent(padJson({ ...settings, typing: undefined }))).toBeNull();
    expect(decodeContent(padJson({ ...settings, ids: [ID2] }))).toBeNull();
  });

  it('rejects extra fields on typing and new fields on old kinds', () => {
    expect(decodeContent(padJson(typing))).not.toBeNull();
    expect(decodeContent(padJson({ ...typing, typing: true }))).toBeNull();
    expect(decodeContent(padJson({ ...typing, body: 'x' }))).toBeNull();
    expect(decodeContent(padJson({ ...validObject(), ids: [ID2] }))).toBeNull();
    expect(decodeContent(padJson({ ...validObject(), typing: true }))).toBeNull();
    expect(() => encodeContent({ ...typing, extra: 1, readReceipts: true } as unknown as MessageContent)).toThrow(RangeError);
  });
});

describe('photo', () => {
  const KEY = 'A'.repeat(43);
  const photo = { blob: ID, key: KEY, digest: KEY, size: 1000, width: 640, height: 480 };
  const withPhoto = (over: Record<string, unknown> = {}) => ({ ...validObject(), body: '', photo: { ...photo, ...over } });

  it('round-trips a photo with an empty and a non-empty caption', () => {
    const c: MessageContent = { id: ID, t: 5, kind: 'text', body: '', photo };
    expect(decodeContent(encodeContent(c))).toEqual(c);
    const d: MessageContent = { ...c, body: 'look', syncTo: 'bob' };
    expect(decodeContent(encodeContent(d))).toEqual(d);
  });

  it('keeps an empty body invalid without a photo', () => {
    expect(decodeContent(padJson({ ...validObject(), body: '' }))).toBeNull();
    expect(() => encodeContent({ ...base, body: '' })).toThrow(RangeError);
  });

  it('rejects photo on other kinds', () => {
    const p = photo;
    expect(decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'typing', photo: p }))).toBeNull();
    expect(decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'read', ids: [ID], photo: p }))).toBeNull();
    expect(decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'settings', readReceipts: true, typing: true, photo: p }))).toBeNull();
    expect(decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'backup_key', key: KEY, photo: p }))).toBeNull();
    expect(decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'profile_key', key: KEY, photo: p }))).toBeNull();
    expect(
      decodeContent(padJson({ v: 1, id: ID, t: 1, kind: 'contact_state', username: 'bob', identityKey: KEY, state: 'trusted', verified: false, photo: p })),
    ).toBeNull();
  });

  it('rejects a photo with a missing, mistyped, out-of-range or malformed field', () => {
    expect(decodeContent(padJson(withPhoto()))).not.toBeNull();
    for (const k of Object.keys(photo)) {
      expect(decodeContent(padJson(withPhoto({ [k]: undefined })))).toBeNull();
    }
    expect(decodeContent(padJson(withPhoto({ size: '5' })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ blob: 5 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ size: 0 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ size: 1.5 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ size: 10_485_760 })))).not.toBeNull();
    expect(decodeContent(padJson(withPhoto({ size: 10_485_761 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ width: 0 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ width: 2048 })))).not.toBeNull();
    expect(decodeContent(padJson(withPhoto({ width: 2049 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ height: 0 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ height: 2049 })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ blob: 'short' })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ key: 'short' })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ digest: ID })))).toBeNull();
    expect(decodeContent(padJson(withPhoto({ extra: 1 })))).toBeNull();
    expect(decodeContent(padJson({ ...validObject(), photo: null }))).toBeNull();
    expect(() => encodeContent({ ...base, body: '', photo: { ...photo, width: 0 } })).toThrow(RangeError);
  });
});
