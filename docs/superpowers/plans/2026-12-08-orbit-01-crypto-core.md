# Orbit Crypto Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Set up the Orbit monorepo and build `@orbit/crypto`, the one encryption core every Orbit app uses.
- **Protocols:** X3DH, Double Ratchet sessions, Sender Keys for groups, sealed sender.
- **Verification and safety:** safety numbers, signed device lists.
- **Keys and secrets:** recovery code and backup keys, password key derivation, profile keys.
- **Other:** attachment encryption, sign-up proof-of-work.

**Architecture:**
- The core is a pure TypeScript library over libsodium. It does no networking and no storage.
- Every function takes and returns plain values. State objects (sessions, sender keys) are never changed in place: each call returns a new state, so a failed decrypt can't corrupt anything.
- The binary formats start with a version byte and use big-endian integers.

**Tech Stack:** Node 22, pnpm 10.28.0 workspaces, TypeScript 5.9.3 (strict), Vitest 5.1.2, `libsodium-wrappers-sumo` 0.8.4 (libsodium 1.0.22).

**Spec:** `docs/superpowers/specs/2026-12-08-orbit-design.md`. This plan implements §5.1 (layout), §5.2 (cryptography), and the crypto parts of §5.3–5.7.

**Plan series (web first):** 01 crypto core (this plan) → 02 server → 03 client-core → 04 responsive web app (PWA, brand, Web Push, deployment). Later: 05 native iOS and Android apps → 06 APNs and FCM push. Each plan produces working, tested software on its own.

## Global Constraints

- License: AGPL-3.0-only. Every `package.json` sets `"license": "AGPL-3.0-only"`.
- The only runtime dependency of `@orbit/crypto` is `libsodium-wrappers-sumo@0.8.4`. Don't add other crypto libraries, and don't hand-write primitives. Only the constructions in this plan (HKDF and the protocols) are built from libsodium calls.
- Randomness comes only from `randomBytes()` (libsodium `randombytes_buf`). Never use `Math.random`.
- The core doesn't log, and never puts key material in error messages.
- Each binary structure starts with version byte `0x01`. All integers are big-endian.
- Inputs are never mutated. Functions that advance state return `{ state, ... }`. When they throw, the caller's state is unchanged.
- Errors are always `CryptoError` with a `code` from the `CryptoErrorCode` union (Task 1).
- Domain-separation strings must be used exactly as written:

  | Use | String |
  |---|---|
  | X3DH HKDF info | `Orbit_X3DH_v1` |
  | Root ratchet HKDF info | `Orbit_Ratchet_v1` |
  | Message-key HKDF info | `Orbit_MessageKeys_v1` |
  | Sender-key message-key HKDF info | `Orbit_SenderKey_v1` |
  | Seal HKDF info | `Orbit_Seal_v1:` + context |
  | Recovery auth key HKDF info | `Orbit_RecoveryAuth_v1` |
  | Backup key HKDF info | `Orbit_BackupKey_v1` |
  | Delivery token HKDF info | `Orbit_DeliveryToken_v1` |
  | Backup AEAD associated data | `Orbit_Backup_v1` |
  | Profile AEAD associated data | `Orbit_Profile_v1` |
  | Attachment AEAD associated data | `Orbit_Attachment_v1` |
  | Signed-prekey signature prefix | `Orbit_SignedPreKey_v1` |
  | Device-list signature prefix | `Orbit_DeviceList_v1` |

- Limits from the spec:
  - recovery code: 24 characters, about 120 bits
  - groups: 256 members
  - attachments: 100 MB
  - Argon2id: opslimit 3, memlimit 64 MiB
- TOTP is not in this package. It belongs to the server (plan 02).

## Review Focus

1. **Tampered message.** A tampered or garbage ciphertext throws `decrypt_failed`, and the next genuine message still decrypts with the same state. Covered in Tasks 5, 6 and 7.
2. **Out-of-order messages and large gaps.** Messages can arrive out of order, including across a DH ratchet step. A gap larger than 1000 is rejected with `too_many_skipped`, and the number of stored skipped keys never exceeds 2000. Covered in Tasks 5 and 7.
3. **Replays.** Delivering the same ciphertext twice throws `duplicate_message` instead of decrypting it twice. This includes a replayed first message (a prekey message). Covered in Tasks 5, 6 and 7.
4. **App restart mid-conversation.** If a session is serialized and restored in the middle of a conversation (after skipped keys and pending prekey state exist), it carries on exactly as before. Covered in Task 6.
5. **Recovery code typed by a person.** Lowercase, spaces, missing or extra dashes, and look-alike letters (O for 0, I or L for 1) all normalize to the same code. A code that is wrong but well-formed leads to `decrypt_failed` on the backup, never to "success" with wrong data. Covered in Task 10.

---

## File Structure

```
package.json                     root workspace: scripts test, typecheck
pnpm-workspace.yaml              packages/*, apps/*
tsconfig.base.json               strict shared compiler options
LICENSE                          AGPL-3.0 text
README.md                        what Orbit is, how to run tests
.github/workflows/ci.yml         install, typecheck, test
docs/protocol.md                 wire formats and KDF labels (Task 14)
packages/crypto/
  package.json, tsconfig.json, vitest.config.ts
  src/index.ts                   public exports
  src/errors.ts                  CryptoError, CryptoErrorCode
  src/sodium.ts                  initCrypto(), sodium()
  src/bytes.ts                   byte helpers, ByteReader, base64url/hex
  src/primitives.ts              hkdf, hmac, sha256/512, aead, x25519, ed25519, argon2id, randomBytes
  src/identity.ts                identity keys, signed/one-time prekeys, bundles
  src/x3dh.ts                    X3DH initiate/respond
  src/ratchet.ts                 Double Ratchet
  src/session.ts                 sessions, prekey messages, (de)serialization
  src/senderkeys.ts              Sender Keys for groups
  src/sealed.ts                  seal/open, sealed sender envelopes
  src/safety.ts                  safety numbers and QR payloads
  src/secrets.ts                 recovery code, password key, backup, profile, delivery token
  src/devicelist.ts              signed, versioned device lists
  src/attachment.ts              padded attachment encryption
  src/pow.ts                     sign-up proof-of-work
  test/setup.ts                  awaits initCrypto()
  test/*.test.ts                 one test file per src module + scenario.test.ts
```

---

### Task 1: Monorepo, crypto package skeleton, errors, libsodium init, byte helpers

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `LICENSE`, `README.md`, `.github/workflows/ci.yml`
- Create: `packages/crypto/package.json`, `packages/crypto/tsconfig.json`, `packages/crypto/vitest.config.ts`, `packages/crypto/test/setup.ts`
- Create: `packages/crypto/src/errors.ts`, `packages/crypto/src/sodium.ts`, `packages/crypto/src/bytes.ts`, `packages/crypto/src/index.ts`
- Test: `packages/crypto/test/bytes.test.ts`

**Interfaces:**
- Produces:
  - `type Bytes = Uint8Array`
  - `class CryptoError extends Error { code: CryptoErrorCode }`
  - `type CryptoErrorCode`, the union of:
    - `'not_initialized'`, `'decrypt_failed'`, `'bad_signature'`, `'bad_version'`, `'bad_length'`
    - `'too_many_skipped'`, `'duplicate_message'`, `'unknown_prekey'`, `'wrong_sender_key'`
    - `'invalid_recovery_code'`, `'digest_mismatch'`, `'too_large'`, `'stale_device_list'`, `'weak_key'`
  - `initCrypto(): Promise<void>`. It is idempotent.
  - `sodium()`, which returns the ready libsodium instance or throws `not_initialized`.
  - `concat(...parts: Bytes[]): Bytes`
  - `equal(a: Bytes, b: Bytes): boolean`. Constant-time; different lengths give `false`.
  - `u8(n)`, `u16be(n)`, `u32be(n)`, `u64be(n)`. Each returns `Bytes`. `u64be` accepts integers 0 to 2^53−1.
  - `utf8(s): Bytes` and `fromUtf8(b): string`
  - `toBase64Url(b): string` and `fromBase64Url(s): Bytes`. No padding.
  - `toHex(b)` and `fromHex(s)`
  - `class ByteReader(bytes)` with methods `u8()`, `u16()`, `u32()`, `u64()`, `bytes(n)`, `rest()` and `end()`. A short read or leftover bytes at `end()` throws `bad_length`.

- [ ] **Step 1: Create the workspace files**
  - Root `package.json`:
    - `"private": true`, `"packageManager": "pnpm@10.28.0"`, `"license": "AGPL-3.0-only"`
    - scripts: `"test": "pnpm -r test"` and `"typecheck": "pnpm -r typecheck"`
    - devDependency: `typescript@5.9.3`
  - `pnpm-workspace.yaml` lists `packages/*` and `apps/*`.
  - `tsconfig.base.json`:
    - `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`
    - `"target": "ES2022"`, `"module": "ESNext"`, `"moduleResolution": "Bundler"`
    - `"lib": ["ES2022"]`, `"types": []`
  - `LICENSE` contains the AGPL-3.0 text, fetched from `https://www.gnu.org/licenses/agpl-3.0.txt`.
  - `README.md` covers the project in one paragraph, the layout, and `pnpm install && pnpm test`.
  - CI: on push and pull request, ubuntu-latest runs `pnpm/action-setup` (version 10.28.0) and `actions/setup-node` (Node 22, pnpm cache), then `pnpm install --frozen-lockfile`, `pnpm typecheck` and `pnpm test`.

- [ ] **Step 2: Create the `packages/crypto` scaffolding**
  - `package.json`:
    - `"name": "@orbit/crypto"`, `"type": "module"`, `"exports": { ".": "./src/index.ts" }`
    - scripts: `"test": "vitest run"` and `"typecheck": "tsc --noEmit"`
    - dependency `libsodium-wrappers-sumo@0.8.4`
    - devDependencies `@types/libsodium-wrappers-sumo@0.8.2`, `vitest@5.1.2`, `@types/node@22`
  - `tsconfig.json` extends the base and sets `"types": ["node"]`.
  - `vitest.config.ts` sets `setupFiles: ['test/setup.ts']` and `testTimeout: 30000`.
  - `test/setup.ts` does `await initCrypto()`.

- [ ] **Step 3: Write the failing tests** in `test/bytes.test.ts`

```ts
it('round-trips base64url without padding', () => {
  const b = fromHex('fbff00'); expect(toBase64Url(b)).toBe('-_8A'); expect(fromBase64Url('-_8A')).toEqual(b);
});
it('encodes big-endian integers', () => {
  expect(toHex(u32be(0x01020304))).toBe('01020304');
  expect(toHex(u64be(2 ** 40 + 5))).toBe('0000010000000005');
  expect(() => u64be(2 ** 53)).toThrow();
});
it('compares in constant time and handles length mismatch', () => {
  expect(equal(fromHex('0102'), fromHex('0102'))).toBe(true);
  expect(equal(fromHex('0102'), fromHex('0103'))).toBe(false);
  expect(equal(fromHex('0102'), fromHex('01'))).toBe(false);
});
it('ByteReader reads fields and rejects short or trailing input', () => {
  const r = new ByteReader(concat(u8(1), u16be(2), u32be(3), u64be(4), utf8('ab')));
  expect([r.u8(), r.u16(), r.u32(), r.u64()]).toEqual([1, 2, 3, 4]);
  expect(fromUtf8(r.bytes(2))).toBe('ab'); r.end();
  expect(() => new ByteReader(u8(1)).u32()).toThrowError(expect.objectContaining({ code: 'bad_length' }));
  const t = new ByteReader(u16be(1)); t.u8(); expect(() => t.end()).toThrowError(expect.objectContaining({ code: 'bad_length' }));
});
it('sodium() is ready after initCrypto()', () => { expect(sodium().crypto_box_PUBLICKEYBYTES).toBe(32); });
```

- [ ] **Step 4: Run** `pnpm install && pnpm --filter @orbit/crypto test`. Expected: FAIL, because the modules don't exist yet.

- [ ] **Step 5: Implement the code**
  - Write `errors.ts`, `sodium.ts`, `bytes.ts` and `index.ts`, which re-exports everything.
  - `equal` uses `sodium().memcmp` when the lengths match.
  - Base64url uses `sodium().to_base64(b, base64_variants.URLSAFE_NO_PADDING)`.

- [ ] **Step 6: Run** `pnpm --filter @orbit/crypto test && pnpm typecheck`. Expected: PASS, with no type errors.

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "chore: monorepo and @orbit/crypto skeleton with byte helpers"
```

---

### Task 2: Primitives with known-answer tests

**Files:**
- Create: `packages/crypto/src/primitives.ts`
- Test: `packages/crypto/test/primitives.test.ts`

**Interfaces:**
- Consumes: `sodium()` and the byte helpers from Task 1.
- Produces:
  - `randomBytes(n: number): Bytes`
  - `sha256(data): Bytes` and `sha512(data): Bytes`
  - `hmacSha256(key: Bytes, data: Bytes): Bytes`. Any key length, using libsodium's multipart `crypto_auth_hmacsha256_init/update/final`.
  - `hkdf(ikm: Bytes, salt: Bytes, info: string | Bytes, length: number): Bytes`. RFC 5869 over HMAC-SHA-256. An empty salt means 32 zero bytes. `length` must be 255×32 or less.
  - `interface KeyPair { publicKey: Bytes; privateKey: Bytes }`
  - `x25519KeyPair(): KeyPair` and `x25519PublicFromPrivate(priv): Bytes`
  - `x25519(priv: Bytes, pub: Bytes): Bytes`. Throws `weak_key` if the output is all zeros.
  - `ed25519KeyPair(): KeyPair` and `ed25519KeyPairFromSeed(seed32): KeyPair`
  - `sign(privateKey64, message): Bytes64`
  - `verify(publicKey, message, signature): boolean`. Never throws.
  - `aeadEncrypt(key32, plaintext, ad): Bytes`. Returns a random 24-byte nonce followed by the XChaCha20-Poly1305 ciphertext and tag.
  - `aeadDecrypt(key32, box, ad): Bytes`. Throws `decrypt_failed` on any failure, including a box shorter than 40 bytes.
  - `argon2id(password: Bytes, salt16: Bytes, opsLimit: number, memLimitBytes: number, length: number): Bytes`

- [ ] **Step 1: Write the failing tests.** All vectors below were checked against libsodium 1.0.22.

```ts
const h = fromHex;
it('SHA-256 "abc"', () => expect(toHex(sha256(utf8('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
it('HMAC-SHA-256 RFC 4231 case 2', () => expect(toHex(hmacSha256(utf8('Jefe'), utf8('what do ya want for nothing?'))))
  .toBe('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'));
it('HKDF RFC 5869 case 1', () => expect(toHex(hkdf(new Uint8Array(22).fill(0x0b), h('000102030405060708090a0b0c'), h('f0f1f2f3f4f5f6f7f8f9'), 42)))
  .toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'));
it('X25519 RFC 7748 §6.1', () => {
  const a = h('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
  expect(toHex(x25519PublicFromPrivate(a))).toBe('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
  expect(toHex(x25519(a, h('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f'))))
    .toBe('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742');
});
it('X25519 rejects the all-zero (low-order) point', () =>
  expect(() => x25519(x25519KeyPair().privateKey, new Uint8Array(32))).toThrowError(expect.objectContaining({ code: 'weak_key' })));
it('Ed25519 RFC 8032 test 1', () => {
  const kp = ed25519KeyPairFromSeed(h('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'));
  expect(toHex(kp.publicKey)).toBe('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const sig = sign(kp.privateKey, new Uint8Array(0));
  expect(toHex(sig)).toBe('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b');
  expect(verify(kp.publicKey, new Uint8Array(0), sig)).toBe(true);
  expect(verify(kp.publicKey, utf8('x'), sig)).toBe(false);
});
it('XChaCha20-Poly1305 draft-irtf-cfrg-xchacha A.3.1', () => {
  // call sodium() directly with the fixed nonce; aeadEncrypt itself always uses a random nonce
  const key = new Uint8Array(32).map((_, i) => 0x80 + i), nonce = new Uint8Array(24).map((_, i) => 0x40 + i);
  const pt = utf8("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.");
  const ct = sodium().crypto_aead_xchacha20poly1305_ietf_encrypt(pt, h('50515253c0c1c2c3c4c5c6c7'), null, nonce, key);
  expect(toHex(ct.slice(0, 32))).toBe('bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb');
  expect(toHex(ct.slice(-16))).toBe('c0875924c1c7987947deafd8780acf49');
  // and our wrapper opens the same box when given nonce||ct
  expect(aeadDecrypt(key, concat(nonce, ct), h('50515253c0c1c2c3c4c5c6c7'))).toEqual(pt);
});
it('aeadDecrypt rejects wrong AD, flipped bit, and short input', () => {
  const k = randomBytes(32), box = aeadEncrypt(k, utf8('hi'), utf8('ad'));
  const flipped = box.slice(); flipped[30]! ^= 1;
  for (const [b, ad] of [[box, utf8('AD')], [flipped, utf8('ad')], [box.slice(0, 39), utf8('ad')]] as const)
    expect(() => aeadDecrypt(k, b, ad)).toThrowError(expect.objectContaining({ code: 'decrypt_failed' }));
});
it('argon2id is deterministic and salt-sensitive', () => {
  const a = argon2id(utf8('pw'), new Uint8Array(16), 3, 8 * 1024 * 1024, 32);
  expect(argon2id(utf8('pw'), new Uint8Array(16), 3, 8 * 1024 * 1024, 32)).toEqual(a);
  expect(argon2id(utf8('pw'), new Uint8Array(16).fill(1), 3, 8 * 1024 * 1024, 32)).not.toEqual(a);
});
```

- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test primitives`. Expected: FAIL, because the functions are missing.
- [ ] **Step 3: Implement `primitives.ts`.** `argon2id` uses `crypto_pwhash` with `crypto_pwhash_ALG_ARGON2ID13`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): primitives with known-answer tests`.

---

### Task 3: Identity keys, signed prekeys, one-time prekeys, bundles

**Files:**
- Create: `packages/crypto/src/identity.ts`
- Test: `packages/crypto/test/identity.test.ts`

**Interfaces:**
- Consumes: `ed25519KeyPair`, `ed25519KeyPairFromSeed`, `x25519KeyPair`, `sign`, `verify` (Task 2).
- Produces:
  - `interface IdentityKeyPair { signing: KeyPair; dh: KeyPair }`. `signing` is the Ed25519 pair, with a 32-byte public key and a 64-byte private key. `dh` is the X25519 pair derived from it with `crypto_sign_ed25519_pk_to_curve25519` and `crypto_sign_ed25519_sk_to_curve25519`.
  - The **identity key** used everywhere else is `signing.publicKey`, 32 bytes.
  - `generateIdentityKeyPair(): IdentityKeyPair`
  - `identityFromPrivateKey(signingPrivate64: Bytes): IdentityKeyPair`, used to restore from a backup.
  - `identityDhPublic(identityKey: Bytes): Bytes`. Converts an Ed25519 public key to X25519; throws `weak_key` if the conversion fails.
  - `interface SignedPreKey { id: number; keyPair: KeyPair; signature: Bytes; createdAt: number }`
  - `interface OneTimePreKey { id: number; keyPair: KeyPair }`
  - `generateSignedPreKey(identity: IdentityKeyPair, id: number, now = Date.now()): SignedPreKey`. The signature covers `utf8('Orbit_SignedPreKey_v1') ‖ u32be(id) ‖ publicKey`.
  - `generateOneTimePreKeys(startId: number, count: number): OneTimePreKey[]`. IDs are `startId … startId+count−1`. They must be ≥ 1, because 0 means "none" on the wire.
  - `interface PreKeyBundle { identityKey: Bytes; signedPreKeyId: number; signedPreKey: Bytes; signedPreKeySignature: Bytes; oneTimePreKeyId?: number; oneTimePreKey?: Bytes }`
  - `verifyPreKeyBundle(bundle: PreKeyBundle): void`. Throws `bad_signature`, or `bad_length` when a key isn't 32 bytes.

- [ ] **Step 1: Write the failing tests:**
  - `identityFromPrivateKey(id.signing.privateKey)` reproduces both key pairs exactly.
  - `identityDhPublic(id.signing.publicKey)` equals `id.dh.publicKey`.
  - A bundle built from a signed prekey passes `verifyPreKeyBundle`.
  - The same bundle fails with `bad_signature` when the `signedPreKey` is swapped for another key, when the `signedPreKeyId` changes, or when it's signed by a different identity.
  - `generateOneTimePreKeys(5, 3).map(k => k.id)` equals `[5, 6, 7]`.
  - `generateOneTimePreKeys(0, 1)` throws.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test identity`. Expected: FAIL.
- [ ] **Step 3: Implement `identity.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): identity keys and prekey bundles`.

---

### Task 4: X3DH

**Files:**
- Create: `packages/crypto/src/x3dh.ts`
- Test: `packages/crypto/test/x3dh.test.ts`

**Interfaces:**
- Consumes: `IdentityKeyPair`, `PreKeyBundle`, `verifyPreKeyBundle`, `identityDhPublic` (Task 3); `x25519`, `x25519KeyPair` and `hkdf` (Task 2).
- Produces:
  - `interface X3dhInitResult { sharedSecret: Bytes; associatedData: Bytes; ephemeralPublic: Bytes; signedPreKeyId: number; oneTimePreKeyId?: number }`
  - `x3dhInitiate(ours: IdentityKeyPair, bundle: PreKeyBundle): X3dhInitResult`. It verifies the bundle first.
  - `x3dhRespond(ours: IdentityKeyPair, signedPreKey: KeyPair, oneTimePreKey: KeyPair | undefined, theirIdentityKey: Bytes, theirEphemeral: Bytes): { sharedSecret: Bytes; associatedData: Bytes }`

The algorithm follows Signal's X3DH spec. Party A is the initiator and B the responder.
- The DH values:
  - DH1 = X25519(IK_A.dh, SPK_B)
  - DH2 = X25519(EK_A, IK_B.dh)
  - DH3 = X25519(EK_A, SPK_B)
  - DH4 = X25519(EK_A, OPK_B), only when a one-time prekey is present
- `sharedSecret = hkdf(0xFF×32 ‖ DH1 ‖ DH2 ‖ DH3 [‖ DH4], salt = 32 zero bytes, 'Orbit_X3DH_v1', 32)`
- `associatedData = IK_A ‖ IK_B`, using the 32-byte Ed25519 identity keys.

- [ ] **Step 1: Write the failing tests:**
  - With and without a one-time prekey, the initiator and responder derive equal `sharedSecret` and `associatedData`.
  - A responder given the wrong one-time prekey derives a different secret.
  - Responding with the wrong signed prekey gives a different secret.
  - `x3dhInitiate` on a bundle with a bad signature throws `bad_signature`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test x3dh`. Expected: FAIL.
- [ ] **Step 3: Implement `x3dh.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): X3DH key agreement`.

---

### Task 5: Double Ratchet

**Files:**
- Create: `packages/crypto/src/ratchet.ts`
- Test: `packages/crypto/test/ratchet.test.ts`

**Interfaces:**
- Consumes: `hkdf`, `hmacSha256`, `x25519`, `x25519KeyPair`, `aeadEncrypt` and `aeadDecrypt` (Task 2); `ByteReader`, `concat` and `u32be` (Task 1).
- Produces:
  - `MAX_SKIP = 1000` and `MAX_STORED_SKIPPED = 2000`
  - `kdfChain(ck: Bytes): { mk: Bytes; nextCk: Bytes }`, which is `KDF_CK` below. Exported for Sender Keys.
  - `interface RatchetState`:
    - `rootKey: Bytes`
    - `sendChainKey: Bytes | null` and `recvChainKey: Bytes | null`
    - `dhSelf: KeyPair` and `dhRemote: Bytes | null`
    - `ns: number`, `nr: number`, `pn: number`
    - `skipped: { dh: Bytes; n: number; mk: Bytes }[]`, oldest first
    - `ad: Bytes`
  - `initRatchetAsInitiator(sharedSecret: Bytes, theirSignedPreKey: Bytes, ad: Bytes): RatchetState`
  - `initRatchetAsResponder(sharedSecret: Bytes, ourSignedPreKey: KeyPair, ad: Bytes): RatchetState`
  - `ratchetEncrypt(state: RatchetState, plaintext: Bytes): { state: RatchetState; message: Bytes }`
  - `ratchetDecrypt(state: RatchetState, message: Bytes): { state: RatchetState; plaintext: Bytes }`. Can throw `decrypt_failed`, `too_many_skipped`, `duplicate_message`, `bad_version` or `bad_length`.

The algorithm follows the Double Ratchet spec, with these exact choices:
- `KDF_RK(rk, dhOut)`: `hkdf(dhOut, rk, 'Orbit_Ratchet_v1', 64)`. The first 32 bytes are the new root key and the last 32 the chain key.
- `KDF_CK(ck)`: `mk = hmacSha256(ck, [0x01])` and `nextCk = hmacSha256(ck, [0x02])`.
- The encryption key is `hkdf(mk, empty, 'Orbit_MessageKeys_v1', 32)`.
- Header (41 bytes): `0x01 ‖ dhPublic(32) ‖ u32be(pn) ‖ u32be(n)`.
- Message: `header ‖ aeadEncrypt(key, plaintext, ad ‖ header)`.
- **Skipped keys:**
  - Throw `too_many_skipped` if `until − nr > MAX_SKIP`.
  - When more than `MAX_STORED_SKIPPED` keys are stored, drop the oldest.
  - A stored skipped key is deleted once it's used.
- **Duplicates:** in the current receiving chain with `n < nr`, or a previous chain with no stored key, throw `duplicate_message`.
- **Copy-on-write:**
  1. Clone the state.
  2. Do the work on the clone.
  3. Return the clone only if the AEAD succeeds.

- [ ] **Step 1: Write the failing tests.** Use a helper `pair()` that builds Alice (initiator) and Bob (responder) states from one random secret, Bob's signed-prekey pair, and one `ad`.

```ts
it('ping-pong 20 rounds with fresh DH each turn', ...)            // alternate senders; every plaintext round-trips
it('out-of-order within a chain and across a DH step', ...)       // A sends a1..a3; B reads a3; B replies b1; A sends a4; B reads a1, a4, a2 → all correct
it('rejects a gap larger than MAX_SKIP', ...)                     // A encrypts 1002 msgs; B decrypting the last throws too_many_skipped; then B decrypting msg #1 still works
it('caps stored skipped keys at MAX_STORED_SKIPPED', ...)         // three DH steps each skipping 900 → state.skipped.length <= 2000
it('rejects a replayed message as duplicate', ...)                // decrypt m, then decrypt m again → duplicate_message
it('tamper leaves state unchanged', () => {
  // flip a byte in the AEAD part of m2 → decrypt_failed; then the untouched m2 decrypts with the SAME state object
});
it('rejects unknown version byte', ...)                           // message[0] = 0x02 → bad_version
it('does not mutate the input state', ...)                        // deep-equal snapshot of input before/after encrypt and decrypt
```

- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test ratchet`. Expected: FAIL.
- [ ] **Step 3: Implement `ratchet.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): Double Ratchet with skipped-key limits`.

---

### Task 6: Sessions, prekey messages and serialization

**Files:**
- Create: `packages/crypto/src/session.ts`
- Test: `packages/crypto/test/session.test.ts`

**Interfaces:**
- Consumes: X3DH (Task 4), ratchet (Task 5), `IdentityKeyPair` and `PreKeyBundle` (Task 3), `toBase64Url` and `fromBase64Url` (Task 1).
- Produces:
  - `const MessageType = { Normal: 1, PreKey: 2, SenderKey: 3 } as const`
  - `interface Session { version: 1; remoteIdentityKey: Bytes; baseKey: Bytes; ratchet: RatchetState; pending: { signedPreKeyId: number; oneTimePreKeyId: number; ephemeralPublic: Bytes } | null }`. A `oneTimePreKeyId` of 0 means none.
  - `createInitiatorSession(ours: IdentityKeyPair, bundle: PreKeyBundle): Session`
  - `sessionEncrypt(session: Session, plaintext: Bytes): { session: Session; type: 1 | 2; body: Bytes }`. While `pending` is set, the type is 2.
  - The PreKey body is `0x01 ‖ IK_A(32) ‖ EK_A(32) ‖ u32be(spkId) ‖ u32be(opkId) ‖ ratchetMessage`.
  - `interface PreKeyLookup { signedPreKey(id: number): KeyPair | undefined; oneTimePreKey(id: number): KeyPair | undefined }`
  - `decryptPreKeyMessage(ours: IdentityKeyPair, lookup: PreKeyLookup, body: Bytes, existing?: Session): { session: Session; plaintext: Bytes; remoteIdentityKey: Bytes; usedOneTimePreKeyId: number }`. Can throw `unknown_prekey` or the ratchet errors.
    - If `existing` has a matching `baseKey` (the same EK_A), the inner message is decrypted with that existing ratchet. That makes replays fail with `duplicate_message`.
    - The caller deletes the used one-time prekey only after this succeeds.
  - `sessionDecrypt(session: Session, body: Bytes): { session: Session; plaintext: Bytes }`. Used for type 1. Clears `pending`.
  - `serializeSession(s: Session): string` and `deserializeSession(json: string): Session`. JSON with every `Bytes` field as base64url. Throws `bad_version` on an unknown `version`.

- [ ] **Step 1: Write the failing tests:**
  - **First message and reply:**
    - Alice's first two messages are type 2.
    - Bob decrypts the first with `decryptPreKeyMessage`. `usedOneTimePreKeyId` matches the bundle, and `remoteIdentityKey` is Alice's.
    - Bob decrypts the second with `decryptPreKeyMessage(…, existing = bobSession)`.
    - Bob replies. After Alice decrypts the reply with `sessionDecrypt`, her next message is type 1.
  - **Replays of the first message:**
    - Replaying Alice's first prekey message with `existing` set throws `duplicate_message`.
    - Replaying it after Bob deleted the one-time prekey, with `lookup` returning undefined and no `existing`, throws `unknown_prekey`.
  - **Tampering:** flipping a byte in the inner ratchet message of a prekey message throws `decrypt_failed`, and the genuine message still decrypts afterwards.
  - **Restart mid-conversation:**
    - Alice sends 5 messages while `pending` is still set, and Bob reads only #5, which creates skipped keys.
    - Serialize and deserialize both sessions.
    - Bob then reads #2, and both sides keep messaging for 3 more rounds without errors.
    - `deserializeSession(serializeSession(s))` deep-equals `s`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test session`. Expected: FAIL.
- [ ] **Step 3: Implement `session.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): sessions, prekey messages, serialization`.

---

### Task 7: Sender Keys for groups

**Files:**
- Create: `packages/crypto/src/senderkeys.ts`
- Test: `packages/crypto/test/senderkeys.test.ts`

**Interfaces:**
- Consumes: `hkdf`, `aeadEncrypt`, `aeadDecrypt`, `ed25519KeyPair`, `sign`, `verify` and `randomBytes` (Task 2); `kdfChain`, `MAX_SKIP` and `MAX_STORED_SKIPPED` (Task 5).
- Produces:
  - `MAX_GROUP_MEMBERS = 256`. This is exported for client-core, and the crypto core doesn't enforce it.
  - `interface SenderKeyState { keyId: number; iteration: number; chainKey: Bytes; signingPublic: Bytes; signingPrivate: Bytes | null; skipped: { iteration: number; mk: Bytes }[] }`
  - `createSenderKey(): SenderKeyState`. `keyId` is a random u32.
  - `encodeSenderKeyDistribution(s): Bytes`. The format is `0x01 ‖ u32 keyId ‖ u32 iteration ‖ chainKey(32) ‖ signingPublic(32)`.
  - `importSenderKeyDistribution(bytes): SenderKeyState`. The result has `signingPrivate: null`.
  - `senderKeyEncrypt(s, groupId: Bytes, plaintext): { state; message }`. It requires `signingPrivate`.
  - `senderKeyDecrypt(s, groupId: Bytes, message): { state; plaintext }`. Can throw `wrong_sender_key` (a `keyId` mismatch), `bad_signature`, `duplicate_message`, `too_many_skipped` or `decrypt_failed`.
  - `groupId` is 16 bytes.

The construction:
- The chain uses `kdfChain` from Task 5.
- The encryption key is `hkdf(mk, empty, 'Orbit_SenderKey_v1', 32)`.
- Message: `0x01 ‖ u32 keyId ‖ u32 iteration ‖ aeadEncrypt(key, pt, groupId ‖ first 9 bytes) ‖ sig(64)`. The signature covers every byte before it.
- Stored skipped keys are capped at `MAX_STORED_SKIPPED`, and are copy-on-write as in Task 5.

- [ ] **Step 1: Write the failing tests:**
  - One sender and three receivers, each importing the distribution, can all decrypt 10 messages.
  - Messages delivered in the order 3, 1, 2 still decrypt.
  - A replay throws `duplicate_message`.
  - A message for a different `groupId` throws `decrypt_failed`.
  - A message re-signed by a different key, or a flipped signature byte, throws `bad_signature`.
  - A message from a rotated key (a new `createSenderKey`) decrypted with the old state throws `wrong_sender_key`.
  - Iteration +1001 throws `too_many_skipped`.
  - A tampered message leaves the state usable for the genuine one.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test senderkeys`. Expected: FAIL.
- [ ] **Step 3: Implement `senderkeys.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): sender keys for groups`.

---

### Task 8: Seal and sealed-sender envelopes

**Files:**
- Create: `packages/crypto/src/sealed.ts`
- Test: `packages/crypto/test/sealed.test.ts`

**Interfaces:**
- Consumes: `x25519KeyPair`, `x25519`, `hkdf`, `aeadEncrypt` and `aeadDecrypt` (Task 2); `identityDhPublic` and `IdentityKeyPair` (Task 3); `MessageType` (Task 6).
- Produces:
  - `seal(recipientDhPublic: Bytes, plaintext: Bytes, context: string): Bytes`
    - Format: `0x01 ‖ ephPub(32) ‖ aeadBox`.
    - Key: `hkdf(x25519(eph, R), ephPub ‖ R, 'Orbit_Seal_v1:' + context, 32)`. The AEAD associated data is `ephPub ‖ R`.
  - `openSeal(recipient: KeyPair, box: Bytes, context: string): Bytes`
  - `interface SealedSenderContent { senderUsername: string; senderDeviceId: number; type: 1 | 2 | 3; body: Bytes }`
  - `sealSender(recipientIdentityKey: Bytes, c: SealedSenderContent): Bytes`. It seals to `identityDhPublic(recipientIdentityKey)` with context `'sealed_sender'`. The inner content is `0x01 ‖ u8 len ‖ username utf8 ‖ u32 deviceId ‖ u8 type ‖ body`.
  - `openSealedSender(ours: IdentityKeyPair, envelope: Bytes): SealedSenderContent`
  - Device linking (plan 03) uses `seal`/`openSeal` with context `'device_link'`.

- [ ] **Step 1: Write the failing tests:**
  - A sealed-sender envelope round-trips all fields.
  - The envelope bytes don't contain the sender's username in UTF-8. Check by searching for the substring.
  - Opening with another identity throws `decrypt_failed`.
  - Opening with a different context throws `decrypt_failed`.
  - A truncated envelope throws `decrypt_failed` or `bad_length`.
  - `seal` to the same key twice gives different bytes.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test sealed`. Expected: FAIL.
- [ ] **Step 3: Implement `sealed.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): seal and sealed-sender envelopes`.

---

### Task 9: Safety numbers and QR verification

**Files:**
- Create: `packages/crypto/src/safety.ts`
- Test: `packages/crypto/test/safety.test.ts`

**Interfaces:**
- Consumes: `sha512` (Task 2) and the byte helpers.
- Produces:
  - `safetyNumber(localUsername: string, localIdentityKey: Bytes, remoteUsername: string, remoteIdentityKey: Bytes): string`. Returns 60 digits.
  - `formatSafetyNumber(n: string): string`. Returns 12 groups of 5 digits separated by spaces.
  - `safetyQrPayload(localUsername, localIdentityKey, remoteUsername, remoteIdentityKey): Bytes`. Format: `0x01 ‖ fp(local)(32) ‖ fp(remote)(32)`.
  - `verifySafetyQr(scanned: Bytes, localUsername, localIdentityKey, remoteUsername, remoteIdentityKey): boolean`. True only when `scanned` was produced by the remote side, meaning its first fingerprint is the remote's and its second is ours.

The algorithm:
- **Fingerprint per party:**
  1. `h = sha512(0x00 0x00 ‖ key ‖ utf8(username))`
  2. Repeat 5199 more times: `h = sha512(h ‖ key)`.
  3. `fp = h[0..32]`
- **30 digits per party:** for each of the first six 5-byte chunks of `fp`, take the big-endian value mod 100000 and pad it to 5 digits.
- **The 60-digit number:** the two 30-digit strings, sorted lexicographically and joined.

- [ ] **Step 1: Write the failing tests:**
  - Both sides compute the same 60-digit string, and it matches `/^\d{60}$/`.
  - Changing either key changes the number.
  - `formatSafetyNumber` produces 12 groups.
  - Alice's QR verifies on Bob's side, and on nobody else's.
  - Alice's QR scanned by Alice's own side returns false.
  - A QR built with a swapped key returns false.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test safety`. Expected: FAIL.
- [ ] **Step 3: Implement `safety.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): safety numbers and QR verification`.

---

### Task 10: Account secrets (recovery code, password key, backup, profile, delivery token)

**Files:**
- Create: `packages/crypto/src/secrets.ts`
- Test: `packages/crypto/test/secrets.test.ts`

**Interfaces:**
- Consumes: `randomBytes`, `hkdf`, `argon2id`, `aeadEncrypt` and `aeadDecrypt` (Task 2).
- Produces:
  - `RECOVERY_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'`. This is Crockford base32 with 32 symbols, so 24 characters give 120 bits.
  - `generateRecoveryCode(): string`. The format is `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. Each character is chosen without bias, using 5 bits from a random byte.
  - `normalizeRecoveryCode(input: string): string`
    - Returns 24 characters with no dashes.
    - Uppercases the input and removes whitespace and `-`.
    - Maps `O` to `0`, and `I` or `L` to `1`.
    - Throws `invalid_recovery_code` if the result isn't exactly 24 characters from the alphabet. `U` and other symbols are invalid.
  - `deriveRecoveryKeys(code: string): { recoveryAuthKey: Bytes; backupKey: Bytes }`. It normalizes first, then:
    - `recoveryAuthKey = hkdf(utf8(normalized), empty, 'Orbit_RecoveryAuth_v1', 32)`
    - `backupKey = hkdf(utf8(normalized), empty, 'Orbit_BackupKey_v1', 32)`
  - `PASSWORD_KDF = { opsLimit: 3, memLimitBytes: 64 * 1024 * 1024, saltBytes: 16 }`
  - `derivePasswordAuthKey(password: string, salt: Bytes): Bytes`. It computes `argon2id(utf8(password.normalize('NFKC')), salt, 3, 64 MiB, 32)` and throws `bad_length` if the salt isn't 16 bytes.
  - `encryptBackup(backupKey, plaintext): Bytes` and `decryptBackup(backupKey, box): Bytes`. The AD is `'Orbit_Backup_v1'`.
  - `generateProfileKey(): Bytes`, 32 random bytes.
  - `deriveDeliveryToken(profileKey): Bytes`. Computes `hkdf(profileKey, empty, 'Orbit_DeliveryToken_v1', 16)`.
  - `encryptProfile(profileKey, plaintext): Bytes` and `decryptProfile(profileKey, box): Bytes`. The AD is `'Orbit_Profile_v1'`.

- [ ] **Step 1: Write the failing tests**

```ts
it('generates well-formed, distinct codes', ...)   // /^([0-9A-HJKMNP-TV-Z]{4}-){5}[0-9A-HJKMNP-TV-Z]{4}$/, 50 codes all distinct
it('normalizes human input', () => {
  const c = generateRecoveryCode(), n = c.replaceAll('-', '');
  for (const v of [c.toLowerCase(), ` ${n.slice(0, 7)} ${n.slice(7)} `, c.replaceAll('-', '--'), n.replaceAll('0', 'O').replaceAll('1', 'l')])
    expect(normalizeRecoveryCode(v)).toBe(n);
  for (const bad of [n.slice(1), n + 'A', n.slice(1) + 'U', ''])
    expect(() => normalizeRecoveryCode(bad)).toThrowError(expect.objectContaining({ code: 'invalid_recovery_code' }));
});
it('derives distinct auth and backup keys, stable across formatting', ...)
it('wrong but well-formed code cannot open the backup', () => {
  const { backupKey } = deriveRecoveryKeys(generateRecoveryCode());
  const box = encryptBackup(backupKey, utf8('state'));
  expect(() => decryptBackup(deriveRecoveryKeys(generateRecoveryCode()).backupKey, box))
    .toThrowError(expect.objectContaining({ code: 'decrypt_failed' }));
});
it('password key: NFKC-normalized, salt-bound, 32 bytes', ...)   // 'ﬁ' (U+FB01) and 'fi' give the same key; different salt differs; 15-byte salt throws bad_length
it('backup and profile boxes are not interchangeable', ...)       // encryptProfile(k, x) cannot be opened by decryptBackup(k, ·)
it('delivery token is 16 bytes and changes with the profile key', ...)
```

- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test secrets`. Expected: FAIL.
- [ ] **Step 3: Implement `secrets.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): recovery code, password key, backup and profile encryption`.

---

### Task 11: Signed, versioned device lists

**Files:**
- Create: `packages/crypto/src/devicelist.ts`
- Test: `packages/crypto/test/devicelist.test.ts`

**Interfaces:**
- Consumes: `sign` and `verify` (Task 2), `IdentityKeyPair` (Task 3), and the byte helpers.
- Produces:
  - `interface DeviceList { username: string; version: number; deviceIds: number[] }`
  - `interface SignedDeviceList { list: DeviceList; signature: Bytes }`
  - `encodeDeviceList(list): Bytes`. The format is `0x01 ‖ u8 len ‖ username utf8 ‖ u64be(version) ‖ u16be(count) ‖ u32be ids`. The IDs are sorted ascending. It throws `bad_length` for duplicate IDs, an empty list, or more than 64 devices.
  - `signDeviceList(identity, list): SignedDeviceList`. The signature covers `utf8('Orbit_DeviceList_v1') ‖ encodeDeviceList(list)`.
  - `verifyDeviceList(identityKey: Bytes, signed: SignedDeviceList, minVersion: number): DeviceList`. It throws `bad_signature`, or `stale_device_list` when `version < minVersion`. It returns the list with sorted IDs.

- [ ] **Step 1: Write the failing tests:**
  - Sign and verify round-trips.
  - Adding a device ID after signing throws `bad_signature`.
  - Changing the username throws `bad_signature`.
  - A list signed by another identity throws `bad_signature`.
  - A version-3 list checked with `minVersion = 4` throws `stale_device_list`.
  - IDs given in the order `[3, 1, 2]` encode the same as `[1, 2, 3]`.
  - Duplicate IDs throw `bad_length`.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test devicelist`. Expected: FAIL.
- [ ] **Step 3: Implement `devicelist.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): signed versioned device lists`.

---

### Task 12: Attachment encryption with size padding

**Files:**
- Create: `packages/crypto/src/attachment.ts`
- Test: `packages/crypto/test/attachment.test.ts`

**Interfaces:**
- Consumes: `randomBytes`, `sha256`, `aeadEncrypt` and `aeadDecrypt` (Task 2).
- Produces:
  - `MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024`
  - `paddedSize(n: number): number`. Returns `max(541, floor(1.05 ** ceil(log(n) / log(1.05))))`. This is Signal's bucket scheme, and it is never less than `n`.
  - `encryptAttachment(plaintext: Bytes): { ciphertext: Bytes; key: Bytes; digest: Bytes }`
    - Pads the plaintext to `paddedSize(len + 4)` as `u32be(len) ‖ data ‖ zeros`.
    - Encrypts under a fresh random 32-byte key, with AD `'Orbit_Attachment_v1'`.
    - `digest = sha256(ciphertext)`.
    - Throws `too_large` if the plaintext is over the limit.
  - `decryptAttachment(ciphertext, key, digest): Bytes`. It checks the digest first and throws `digest_mismatch` if it doesn't match. Then it decrypts, which can throw `decrypt_failed`, and strips the padding. A length prefix larger than the body throws `bad_length`.

- [ ] **Step 1: Write the failing tests:**
  - Round-trips at sizes 0, 1, 1000, 1 MB and a few others.
  - Plaintexts of 1000 and 1010 bytes produce ciphertexts of equal length.
  - `paddedSize(n) >= n` for n from 1 to 10⁶, sampled.
  - A wrong digest throws `digest_mismatch`.
  - A wrong key throws `decrypt_failed`.
  - `MAX_ATTACHMENT_BYTES + 1` throws `too_large`. Pass a zero-filled `Uint8Array`; the check must run before any allocation.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test attachment`. Expected: FAIL.
- [ ] **Step 3: Implement `attachment.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): padded attachment encryption`.

---

### Task 13: Sign-up proof-of-work

**Files:**
- Create: `packages/crypto/src/pow.ts`
- Test: `packages/crypto/test/pow.test.ts`

**Interfaces:**
- Consumes: `sha256` (Task 2) and `u64be` (Task 1).
- Produces:
  - `leadingZeroBits(hash: Bytes): number`
  - `solvePow(challenge: Bytes, difficultyBits: number): number`. Searches `nonce = 0, 1, 2, …` until `leadingZeroBits(sha256(challenge ‖ u64be(nonce))) >= difficultyBits`.
  - `verifyPow(challenge, difficultyBits, nonce): boolean`. Returns false for a negative or non-integer nonce.
  - The server (plan 02) picks the difficulty. Start at 20 bits and tune it in plan 02.

- [ ] **Step 1: Write the failing tests:**
  - `leadingZeroBits` gives 8 for `fromHex('00ff…')` and 12 for `fromHex('000f…')`.
  - A nonce solved at 12 bits verifies at 12.
  - The same nonce fails against a different challenge, practically always.
  - `verifyPow(c, 12, -1)` is false.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test pow`. Expected: FAIL.
- [ ] **Step 3: Implement `pow.ts`.**
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** with message `feat(crypto): sign-up proof-of-work`.

---

### Task 14: End-to-end scenario test and protocol document

**Files:**
- Create: `packages/crypto/test/scenario.test.ts`, `docs/protocol.md`
- Modify: `packages/crypto/src/index.ts`, to make sure every public name from Tasks 1–13 is exported.

**Interfaces:**
- Consumes: everything above, imported only from `../src/index.ts`, which proves the public surface is complete.

- [ ] **Step 1: Write the scenario test.** Each user has one identity. Alice has devices A1 and A2, Bob has B1, and Carol has C1.
  1. Alice signs a device list `[1, 2]`, and Bob verifies it.
  2. A1 opens sessions with B1 and with A2. Each message is wrapped with `sealSender` and unwrapped with `openSealedSender`.
  3. B1 replies to both of Alice's devices, and every plaintext matches.
  4. Alice creates a group with Bob and Carol (a random 16-byte `groupId`). Each member's sender-key distribution goes over the pairwise sessions, and every member decrypts every group message.
  5. Carol is removed. Alice rotates her sender key and distributes it only to Bob. Carol's old state now throws `wrong_sender_key` on Alice's new messages.
  6. Bob's and Alice's safety numbers match.
  7. Alice backs up her identity private key with a backup key derived from her recovery code. Restoring it with `identityFromPrivateKey` gives the same safety number as before.
- [ ] **Step 2: Run** `pnpm --filter @orbit/crypto test scenario`. Expected: PASS. If it fails, a missing export or a mismatch between tasks is a bug in an earlier task: fix it there.
- [ ] **Step 3: Write `docs/protocol.md`.** It's the reference that auditors and plans 02–05 rely on. It contains:
  - each wire format from Tasks 4–13, byte by byte
  - the KDF and AD label table from Global Constraints
  - the constants (`MAX_SKIP`, `MAX_STORED_SKIPPED`, the Argon2id parameters, the attachment limit)
  - the error codes
  - a "Known limitations" list: no post-quantum key agreement yet (deferred per spec §2); attachments are encrypted in memory, not streamed
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` from the repo root. Expected: everything passes, with no type errors.
- [ ] **Step 5: Commit** with message `test(crypto): end-to-end scenario; docs: protocol reference`.
