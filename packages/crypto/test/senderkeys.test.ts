import { describe, expect, it } from 'vitest';
import {
  concat,
  CryptoError,
  ed25519KeyPair,
  equal,
  fromUtf8,
  importSenderKeyDistribution,
  createSenderKey,
  encodeSenderKeyDistribution,
  MAX_GROUP_MEMBERS,
  MAX_SKIP,
  MAX_STORED_SKIPPED,
  randomBytes,
  senderKeyDecrypt,
  senderKeyEncrypt,
  sign,
  u32be,
  utf8,
  type Bytes,
  type CryptoErrorCode,
  type SenderKeyState,
} from '../src/index';

const group = () => randomBytes(16);

function expectCode(fn: () => unknown, code: CryptoErrorCode): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(CryptoError);
    expect((e as CryptoError).code).toBe(code);
    return;
  }
  throw new Error(`expected CryptoError ${code}`);
}

function send(s: SenderKeyState, g: Bytes, text: string) {
  return senderKeyEncrypt(s, g, utf8(text));
}

function snapshot(s: SenderKeyState): string {
  return JSON.stringify({
    k: s.keyId,
    i: s.iteration,
    c: Array.from(s.chainKey),
    p: Array.from(s.signingPublic),
    sk: s.skipped.map((x) => [x.iteration, Array.from(x.mk)]),
  });
}

/** Re-sign a message body (everything but the last 64 bytes) with the given private key. */
function resign(message: Bytes, priv: Bytes): Bytes {
  const body = message.slice(0, message.length - 64);
  return concat(body, sign(priv, body));
}

describe('senderkeys', () => {
  it('exports MAX_GROUP_MEMBERS', () => {
    expect(MAX_GROUP_MEMBERS).toBe(256);
  });

  it('one sender and three receivers decrypt 10 messages', () => {
    const g = group();
    let sender = createSenderKey();
    const dist = encodeSenderKeyDistribution(sender);
    expect(dist.length).toBe(73);
    expect(dist[0]).toBe(0x01);
    let receivers = [1, 2, 3].map(() => importSenderKeyDistribution(dist));
    for (const r of receivers) expect(r.signingPrivate).toBeNull();
    for (let i = 0; i < 10; i++) {
      const out = send(sender, g, `msg ${i}`);
      sender = out.state;
      receivers = receivers.map((r) => {
        const d = senderKeyDecrypt(r, g, out.message);
        expect(fromUtf8(d.plaintext)).toBe(`msg ${i}`);
        return d.state;
      });
    }
  });

  it('distribution exports current iteration and cannot decrypt earlier messages', () => {
    const g = group();
    let s = createSenderKey();
    const early = send(s, g, 'early');
    s = early.state;
    const late = send(s, g, 'late');
    s = late.state;
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    expect(r.iteration).toBe(2);
    expectCode(() => senderKeyDecrypt(r, g, early.message), 'duplicate_message');
    const next = send(s, g, 'next');
    expect(fromUtf8(senderKeyDecrypt(r, g, next.message).plaintext)).toBe('next');
  });

  it('decrypts out of order (3, 1, 2)', () => {
    const g = group();
    let s = createSenderKey();
    let r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const msgs: Bytes[] = [];
    for (const t of ['one', 'two', 'three']) {
      const o = send(s, g, t);
      s = o.state;
      msgs.push(o.message);
    }
    const d3 = senderKeyDecrypt(r, g, msgs[2]!);
    r = d3.state;
    expect(fromUtf8(d3.plaintext)).toBe('three');
    expect(r.skipped.length).toBe(2);
    const d1 = senderKeyDecrypt(r, g, msgs[0]!);
    r = d1.state;
    expect(fromUtf8(d1.plaintext)).toBe('one');
    const d2 = senderKeyDecrypt(r, g, msgs[1]!);
    r = d2.state;
    expect(fromUtf8(d2.plaintext)).toBe('two');
    expect(r.skipped.length).toBe(0);
  });

  it('replay throws duplicate_message', () => {
    const g = group();
    const s = createSenderKey();
    const r0 = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const o = send(s, g, 'x');
    const r1 = senderKeyDecrypt(r0, g, o.message).state;
    expectCode(() => senderKeyDecrypt(r1, g, o.message), 'duplicate_message');
  });

  it('replay of a skipped-then-consumed message throws duplicate_message', () => {
    const g = group();
    let s = createSenderKey();
    let r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const a = send(s, g, 'a');
    s = a.state;
    const b = send(s, g, 'b');
    r = senderKeyDecrypt(r, g, b.message).state;
    r = senderKeyDecrypt(r, g, a.message).state;
    expectCode(() => senderKeyDecrypt(r, g, a.message), 'duplicate_message');
  });

  it('different groupId throws decrypt_failed', () => {
    const s = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const o = send(s, group(), 'x');
    expectCode(() => senderKeyDecrypt(r, group(), o.message), 'decrypt_failed');
  });

  it('re-signed by another key or flipped signature byte throws bad_signature', () => {
    const g = group();
    const s = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const o = send(s, g, 'x');
    const other = ed25519KeyPair();
    expectCode(() => senderKeyDecrypt(r, g, resign(o.message, other.privateKey)), 'bad_signature');
    const flipped = o.message.slice();
    flipped[flipped.length - 1]! ^= 0x01;
    expectCode(() => senderKeyDecrypt(r, g, flipped), 'bad_signature');
  });

  it('rotated key throws wrong_sender_key', () => {
    const g = group();
    const old = createSenderKey();
    let rotated = createSenderKey();
    while (rotated.keyId === old.keyId) rotated = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(old));
    const o = send(rotated, g, 'x');
    expectCode(() => senderKeyDecrypt(r, g, o.message), 'wrong_sender_key');
  });

  it('iteration +1001 throws too_many_skipped; +1000 is allowed', () => {
    const g = group();
    let s = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    let last!: Bytes;
    const msgs: Bytes[] = [];
    for (let i = 0; i <= MAX_SKIP + 1; i++) {
      const o = send(s, g, 'm');
      s = o.state;
      msgs.push(o.message);
      last = o.message;
    }
    expectCode(() => senderKeyDecrypt(r, g, last), 'too_many_skipped');
    const ok = senderKeyDecrypt(r, g, msgs[MAX_SKIP]!);
    expect(ok.state.skipped.length).toBe(MAX_SKIP);
    expect(r.iteration).toBe(0);
  });

  it('caps stored skipped keys, dropping the oldest', () => {
    const g = group();
    let s = createSenderKey();
    let r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const msgs: Bytes[] = [];
    const total = 4 * (MAX_SKIP + 1);
    for (let i = 0; i < total; i++) {
      const o = send(s, g, 'm');
      s = o.state;
      msgs.push(o.message);
    }
    // jump forward in steps of MAX_SKIP so that more than MAX_STORED_SKIPPED keys get skipped
    for (let target = MAX_SKIP; target < total; target += MAX_SKIP + 1) {
      r = senderKeyDecrypt(r, g, msgs[target]!).state;
    }
    expect(r.skipped.length).toBe(MAX_STORED_SKIPPED);
    expectCode(() => senderKeyDecrypt(r, g, msgs[0]!), 'duplicate_message');
    const kept = r.skipped[r.skipped.length - 1]!.iteration;
    expect(fromUtf8(senderKeyDecrypt(r, g, msgs[kept]!).plaintext)).toBe('m');
  });

  it('tampered message leaves the same state usable for the genuine one', () => {
    const g = group();
    const s = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const before = snapshot(r);
    const o = send(s, g, 'genuine');
    const tampered = o.message.slice();
    tampered[20]! ^= 0xff;
    expectCode(() => senderKeyDecrypt(r, g, tampered), 'bad_signature');
    // validly signed but corrupted ciphertext reaches AEAD after state advancement; state must stay unchanged
    const bodyTampered = o.message.slice(0, o.message.length - 64);
    bodyTampered[30]! ^= 0xff;
    const resigned = concat(bodyTampered, sign(s.signingPrivate!, bodyTampered));
    expectCode(() => senderKeyDecrypt(r, g, resigned), 'decrypt_failed');
    expect(snapshot(r)).toBe(before);
    expect(fromUtf8(senderKeyDecrypt(r, g, o.message).plaintext)).toBe('genuine');
  });

  it('does not mutate input state on success', () => {
    const g = group();
    const s = createSenderKey();
    const before = snapshot(s);
    const o = send(s, g, 'x');
    expect(snapshot(s)).toBe(before);
    expect(o.state.iteration).toBe(1);
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const rb = snapshot(r);
    senderKeyDecrypt(r, g, o.message);
    expect(snapshot(r)).toBe(rb);
  });

  it('encrypt without signing private key throws not_initialized', () => {
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(createSenderKey()));
    expectCode(() => senderKeyEncrypt(r, group(), utf8('x')), 'not_initialized');
  });

  it('encrypt at the last u32 iteration throws too_many_skipped', () => {
    const s = createSenderKey();
    s.iteration = 0xffffffff;
    expectCode(() => senderKeyEncrypt(s, group(), utf8('x')), 'too_many_skipped');
  });

  it('validates groupId length on encrypt and decrypt', () => {
    const s = createSenderKey();
    const o = send(s, group(), 'x');
    expectCode(() => senderKeyEncrypt(s, randomBytes(15), utf8('x')), 'bad_length');
    expectCode(() => senderKeyDecrypt(s, randomBytes(17), o.message), 'bad_length');
  });

  it('rejects malformed messages', () => {
    const g = group();
    const s = createSenderKey();
    const r = importSenderKeyDistribution(encodeSenderKeyDistribution(s));
    const o = send(s, g, 'x');
    expectCode(() => senderKeyDecrypt(r, g, o.message.slice(0, 112)), 'bad_length');
    expectCode(() => senderKeyDecrypt(r, g, new Uint8Array(0)), 'bad_length');
    const v = o.message.slice();
    v[0] = 0x02;
    expectCode(() => senderKeyDecrypt(r, g, v), 'bad_version');
  });

  it('rejects malformed distributions', () => {
    const d = encodeSenderKeyDistribution(createSenderKey());
    expectCode(() => importSenderKeyDistribution(d.slice(0, 72)), 'bad_length');
    expectCode(() => importSenderKeyDistribution(concat(d, Uint8Array.of(0))), 'bad_length');
    const v = d.slice();
    v[0] = 0x02;
    expectCode(() => importSenderKeyDistribution(v), 'bad_version');
  });

  it('distribution layout is version, keyId, iteration, chainKey, signingPublic', () => {
    const s = createSenderKey();
    const d = encodeSenderKeyDistribution(s);
    expect(equal(d, concat(Uint8Array.of(1), u32be(s.keyId), u32be(s.iteration), s.chainKey, s.signingPublic))).toBe(true);
  });
});
