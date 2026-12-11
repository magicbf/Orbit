import { normalizeUsername } from './constants';

export const CONTENT = { version: 1, maxBodyUnits: 8000, padBucket: 256, idLength: 22 } as const;

export interface MessageContent {
  id: string;
  t: number;
  kind: 'text';
  body: string;
  syncTo?: string;
}

const PAD_MARKER = 0x80;
// 16 bytes in unpadded base64url: 21 free characters, then one whose low 4 bits are zero.
const ID_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;

function isWellFormed(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** The first problem with the fields, or null when all are valid. Never coerces. */
function problem(c: { id: unknown; t: unknown; kind: unknown; body: unknown; syncTo?: unknown }): string | null {
  if (typeof c.id !== 'string' || c.id.length !== CONTENT.idLength || !ID_PATTERN.test(c.id)) return 'id';
  if (typeof c.t !== 'number' || !Number.isSafeInteger(c.t) || c.t < 0) return 't';
  if (c.kind !== 'text') return 'kind';
  if (typeof c.body !== 'string' || c.body.length < 1 || c.body.length > CONTENT.maxBodyUnits || !isWellFormed(c.body)) {
    return 'body';
  }
  if (c.syncTo !== undefined && (typeof c.syncTo !== 'string' || normalizeUsername(c.syncTo) !== c.syncTo)) {
    return 'syncTo';
  }
  return null;
}

/** Throws RangeError for an invalid field. Output length is a multiple of 256: JSON UTF-8, then 0x80, then zeros. */
export function encodeContent(c: MessageContent): Uint8Array {
  const bad = problem(c);
  if (bad !== null) throw new RangeError(`invalid content ${bad}`);
  const wire: Record<string, unknown> = { v: CONTENT.version, id: c.id, t: c.t, kind: c.kind, body: c.body };
  if (c.syncTo !== undefined) wire.syncTo = c.syncTo;
  const json = new TextEncoder().encode(JSON.stringify(wire));
  const length = Math.ceil((json.length + 1) / CONTENT.padBucket) * CONTENT.padBucket;
  const out = new Uint8Array(length);
  out.set(json);
  out[json.length] = PAD_MARKER;
  return out;
}

/** null for anything that is not a valid version-1 text content. Never throws. */
export function decodeContent(bytes: Uint8Array): MessageContent | null {
  try {
    if (bytes.length === 0 || bytes.length % CONTENT.padBucket !== 0) return null;
    let end = bytes.length - 1;
    while (end >= 0 && bytes[end] === 0) end--;
    if (end < 0 || bytes[end] !== PAD_MARKER) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (o.v !== CONTENT.version) return null;
    if (problem({ id: o.id, t: o.t, kind: o.kind, body: o.body, syncTo: o.syncTo }) !== null) return null;
    const out: MessageContent = { id: o.id as string, t: o.t as number, kind: 'text', body: o.body as string };
    if (o.syncTo !== undefined) out.syncTo = o.syncTo as string;
    return out;
  } catch {
    return null;
  }
}
