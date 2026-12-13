# Orbit protocol reference (`@orbit/crypto` plan 01, HTTP API plan 02, message relay plan 03, client behaviour plan 04)

This is the reference for auditors and for the implementers of plans 02–05. Sections 1–7 describe the code in
`packages/crypto/src` as it is. Section 8 describes the HTTP layer of `apps/server` and `packages/protocol` (plan 02). Section 9 describes the message relay (plan 03): prekey bundles, sending, and the
WebSocket that delivers queued envelopes. Section 10 describes what `packages/client-core` (plan 04) does with them: the
inner message format and the rules for receiving, sending, pinning identities and keeping the keys supplied.
Where this document and the code disagree, the code wins and this document has a bug.

Contents: 1 Conventions · 2 Labels · 3 Constants · 4 Wire formats · 5 Public API · 6 Errors · 7 Known limitations ·
8 HTTP API (plan 02) · 9 Message relay (plan 03) · 10 Client behaviour (plans 04 to 07)

## 1. Conventions

| Item | Rule |
|---|---|
| Version byte | Every binary structure starts with `0x01`. A first byte other than `0x01` throws `bad_version`. The order of the version, length and other checks differs between formats; §4 gives it for each. |
| Integers | Big-endian: `u8`, `u16be`, `u32be`, `u64be`. `u64be` carries only 0 … 2^53−1. Reading a larger value throws `bad_length`. |
| `‖` | Byte concatenation. Lengths are in bytes. |
| Strings | UTF-8. Labels are ASCII and appear in the byte stream without a length prefix or terminator. |
| Usernames | 1–255 UTF-8 bytes, well formed. A string with lone surrogates is rejected (`bad_length`) instead of being encoded as U+FFFD. |
| AEAD | XChaCha20-Poly1305-IETF. `box = nonce(24, random) ‖ ciphertext ‖ tag(16)`, so a box is at least 40 bytes. Any failure throws `decrypt_failed`. |
| HKDF | RFC 5869 over HMAC-SHA-256. An empty salt means 32 zero bytes. Written `HKDF(ikm, salt, info, L)`. |
| Signatures | Ed25519, detached, 64 bytes. The signing private key is libsodium's 64-byte secret key (`seed ‖ public`). |
| DH | X25519. An all-zero shared secret or a point libsodium rejects throws `weak_key`. |
| Randomness | Only `randombytes_buf`. |
| State | Inputs are never mutated. State-advancing calls return `{ state, … }` or `{ session, … }`. They work on a copy, so the caller's state is unchanged when they throw. |
| Encodings | base64url without padding (`toBase64Url`) and lowercase hex. |

## 2. Domain-separation labels

All of these are used exactly as written.

| Use | String | Where |
|---|---|---|
| X3DH HKDF info | `Orbit_X3DH_v1` | x3dh.ts |
| Root ratchet HKDF info | `Orbit_Ratchet_v1` | ratchet.ts |
| Message-key HKDF info | `Orbit_MessageKeys_v1` | ratchet.ts |
| Sender-key message-key HKDF info | `Orbit_SenderKey_v1` | senderkeys.ts |
| Seal HKDF info | `Orbit_Seal_v1:` + context | sealed.ts |
| Sealed-sender seal context | `sealed_sender`, so the info is `Orbit_Seal_v1:sealed_sender` | sealed.ts |
| Recovery auth key HKDF info | `Orbit_RecoveryAuth_v1` | secrets.ts |
| Backup key HKDF info | `Orbit_BackupKey_v1` | secrets.ts |
| Delivery token HKDF info | `Orbit_DeliveryToken_v1` | secrets.ts |
| Backup AEAD associated data | `Orbit_Backup_v1` | secrets.ts |
| Profile AEAD associated data | `Orbit_Profile_v1` | secrets.ts |
| Link code HKDF info | `Orbit_LinkCode_v1` | link.ts |
| Link request MAC prefix | `Orbit_LinkRequest_v1` | link.ts |
| Link bundle HKDF info | `Orbit_LinkBundle_v1` | link.ts |
| Attachment AEAD associated data | `Orbit_Attachment_v1` | attachment.ts |
| Signed-prekey signature prefix | `Orbit_SignedPreKey_v1` | identity.ts |
| Device-list signature prefix | `Orbit_DeviceList_v1` | devicelist.ts |

Other fixed domain-separation bytes:

| Use | Bytes |
|---|---|
| X3DH IKM prefix | `0xFF` × 32 |
| Chain KDF message-key input | `0x01` |
| Chain KDF next-chain-key input | `0x02` |
| Safety fingerprint version prefix | `0x00 0x00` |

## 3. Constants

| Name | Value | Exported | Meaning |
|---|---|---|---|
| `MAX_SKIP` | 1000 | yes | Most message keys one message may skip in a ratchet or sender-key chain |
| `MAX_STORED_SKIPPED` | 2000 | yes | Most skipped keys kept per ratchet or sender-key state. The oldest is dropped first. |
| previous remote ratchet keys | 32 | no | Remote ratchet keys remembered for duplicate detection (`RatchetState.previousRemoteDh`) |
| `MessageType` | `{ Normal: 1, PreKey: 2, SenderKey: 3 }` | yes | Message type carried in the sealed-sender envelope |
| `MAX_GROUP_MEMBERS` | 256 | yes | Spec limit. Not enforced here; client-core enforces it. |
| `MAX_ATTACHMENT_BYTES` | 104 857 600 (100 MiB) | yes | Largest attachment plaintext |
| `PASSWORD_KDF` | `{ opsLimit: 3, memLimitBytes: 67108864, saltBytes: 16 }` | yes | Argon2id13 with opslimit 3, 64 MiB, a 16-byte salt and a 32-byte output |
| `RECOVERY_ALPHABET` | `0123456789ABCDEFGHJKMNPQRSTVWXYZ` | yes | Crockford base32 |
| recovery code length | 24 characters (120 bits) | no | Shown as 6 groups of 4 joined by `-` |
| device-list size | 1–64 ids | no | |
| username length | 1–255 UTF-8 bytes | no | Sealed sender, safety numbers, device lists |
| safety-number hash iterations | 5200 | no | |
| attachment padding | min 541, ratio 1.05 | no | §4.12 |
| `groupId` length | 16 | no | |
| delivery token length | 16 | no | |
| PoW difficulty | 0–256 bits | no | |

## 4. Wire formats and constructions

### 4.1 Identity keys (identity.ts)

- The identity is an Ed25519 key pair made from a random 32-byte seed. The **identity key** on the wire is its
  32-byte public key, written `IK`.
- The DH identity key is the birational map of the Ed25519 key (`crypto_sign_ed25519_{pk,sk}_to_curve25519`).
- A backup or restore uses the 64-byte libsodium secret key. `identityFromPrivateKey` rebuilds the key pair from the
  seed (the first 32 bytes). If the embedded public key differs, it throws `weak_key`.

### 4.2 Signed prekey signature

```
signed message = "Orbit_SignedPreKey_v1" (21) ‖ u32be(signedPreKeyId) ‖ SPK public (32)
signature      = Ed25519(identity signing key, signed message)       (64)
```

This is a signature input, not a stored structure, so it has no version byte. `createdAt` is local metadata and
isn't signed.

`PreKeyBundle` is a JS object; plan 02 defines how it travels. Its fields are `identityKey` (32), `signedPreKeyId`
(u32), `signedPreKey` (32), `signedPreKeySignature` (64), and optionally `oneTimePreKeyId` and `oneTimePreKey` (32),
which come as a pair. One-time prekey ids are 1 … 2^32−1, because 0 means "none" on the wire.

### 4.3 X3DH (x3dh.ts)

Here A is the initiator and B the responder. `IK·dh` is the X25519 form of an identity key, and `EK_A` is A's
ephemeral key, which is discarded after use.

```
DH1 = X25519(IK_A·dh, SPK_B)    DH2 = X25519(EK_A, IK_B·dh)
DH3 = X25519(EK_A, SPK_B)       DH4 = X25519(EK_A, OPK_B)   (only with a one-time prekey)
SK  = HKDF(ikm = 0xFF×32 ‖ DH1 ‖ DH2 ‖ DH3 [‖ DH4], salt = 0×32, info = "Orbit_X3DH_v1", L = 32)
AD  = IK_A (32, Ed25519) ‖ IK_B (32, Ed25519)               (64)
```

The initiator verifies the bundle before it does any DH.

### 4.4 Double Ratchet (ratchet.ts)

```
KDF_RK(rk, dhOut) = HKDF(ikm = dhOut, salt = rk, info = "Orbit_Ratchet_v1", L = 64) → rk' = [0,32), ck = [32,64)
KDF_CK(ck)        = mk = HMAC-SHA256(ck, 0x01), ck' = HMAC-SHA256(ck, 0x02)
AEAD key          = HKDF(ikm = mk, salt = empty, info = "Orbit_MessageKeys_v1", L = 32)
```

- **Initiator:** makes a fresh `dhSelf`, then `(rk, CKs) = KDF_RK(SK, X25519(dhSelf, SPK_B))`, and sets
  `dhRemote = SPK_B`.
- **Responder:** sets `rk = SK` and uses `dhSelf = SPK_B`. It has no chains until it receives a message, so sending
  first throws `not_initialized`.

**Ratchet message**, 41-byte header plus a box (at least 81 bytes):

```
0      1   version 0x01
1     32   dh   sender's current ratchet public key
33     4   pn   u32be, length of the sender's previous sending chain
37     4   n    u32be, message number in the current chain
41     …   AEAD box (nonce 24 ‖ ct ‖ tag 16), AD = session AD (64) ‖ header (41)
```

Decryption works in this order, on a copy of the state:
1. Parse the message: `bad_version`, then `bad_length` if it's shorter than 41 bytes.
2. Look for a stored skipped key matching `(dh, n)`. If one matches, decrypt with it and delete it.
3. If `dh` is the current `dhRemote` and `n < nr`, throw `duplicate_message`.
4. If `dh` is one of the last 32 previous remote keys, throw `duplicate_message`.
5. Otherwise, skip the current receiving chain up to `pn`, then do a DH ratchet step. The step does X25519 with the
   header's `dh`, so a hostile key throws `weak_key`.
6. Skip up to `n`. Any skip of more than `MAX_SKIP` throws `too_many_skipped`. Skipped keys are stored, capped at
   `MAX_STORED_SKIPPED` with the oldest dropped first.
7. Derive the key and decrypt with the AEAD (`decrypt_failed`).

On sending, once the message with `n = 2^32−1` has been sent, the next `ratchetEncrypt` throws `too_many_skipped`.

### 4.5 Sessions and message types (session.ts)

The message type isn't in the body. It travels in the sealed-sender envelope (§4.9).

**Type 1, Normal:** the body is a ratchet message (§4.4).

**Type 2, PreKey:** a 73-byte header, then a ratchet message.

```
0      1   version 0x01
1     32   IK_A   initiator's Ed25519 identity key
33    32   EK_A   initiator's X3DH ephemeral key (the session's "base key")
65     4   signedPreKeyId     u32be
69     4   oneTimePreKeyId    u32be, 0 = none
73     …   ratchet message
```

- The initiator sends every message as type 2 until it receives any message on the session. `sessionDecrypt` then
  clears `pending`. `pending` also stores `identityKey` (IK_A), because `sessionEncrypt` takes no identity
  argument (ruling R3).
- `createInitiatorSession` rejects a bundle `oneTimePreKeyId` that is 0 or not a u32 with `bad_length` (R4).
- `decryptPreKeyMessage(ours, lookup, body, existing?)` has two paths.
  - If `existing.baseKey == EK_A`, the inner message is decrypted with `existing`, so a replay throws
    `duplicate_message`. On this path the body's `IK_A` and prekey ids aren't authenticated. `IK_A` must equal
    `existing.remoteIdentityKey`, or the call throws `decrypt_failed` (R4). `usedOneTimePreKeyId` is always 0.
  - Otherwise it looks up the signed prekey and, if the id isn't 0, the one-time prekey. A missing one throws
    `unknown_prekey`. It then runs `x3dhRespond`, initialises the responder ratchet and decrypts. It returns a new
    session and `usedOneTimePreKeyId` (the body's id).
- The caller deletes the used one-time prekey only after a successful decrypt. The caller also decides whether a new
  session replaces an existing one.

**Serialized session.** `serializeSession` writes JSON with byte fields in base64url. The JSON holds private keys
in the clear, so the client must encrypt it at rest.

```
{ version: 1, remoteIdentityKey, baseKey,
  ratchet: { rootKey, sendChainKey|null, recvChainKey|null, dhSelf: { publicKey, privateKey }, dhRemote|null,
             ns, nr, pn, skipped: [{ dh, n, mk }], ad, previousRemoteDh: [..] },
  pending: null | { signedPreKeyId, oneTimePreKeyId, ephemeralPublic, identityKey } }
```

`deserializeSession` enforces these bounds:
- `version` must be 1, otherwise `bad_version`.
- Every key is 32 bytes.
- `ns`, `nr` and `pn` are at most 2^32. Skipped `n` and the prekey ids are at most 2^32−1.
- `skipped` holds at most 2000 entries.

Anything else that is malformed throws `bad_length`. `previousRemoteDh` length and `ad` length aren't bounded (§7).

### 4.6 Sender-key distribution (senderkeys.ts), 73 bytes

```
0      1   version 0x01
1      4   keyId       u32be (random)
5      4   iteration   u32be, next iteration the sender will use
9     32   chainKey    chain key for that iteration
41    32   signingPublic   Ed25519
```

Send it only over pairwise sessions. A receiver can decrypt messages from `iteration` onward. `createSenderKey`
picks a random `keyId`, a random chain key, a fresh Ed25519 key pair and `iteration = 0`. An imported state has
`signingPrivate = null` and can only receive.

### 4.7 Sender-key message (type 3)

The message is at least 113 bytes: a 9-byte header, a box of at least 40 bytes, and a 64-byte signature.

```
0      1   version 0x01
1      4   keyId       u32be
5      4   iteration   u32be
9      …   AEAD box, key = HKDF(mk, empty, "Orbit_SenderKey_v1", 32) with (mk, ck') = KDF_CK(ck);
           AD = groupId (16) ‖ header (9)
end-64 64  Ed25519 signature over bytes [0, end-64)
```

Decryption checks in this order:
1. `groupId` isn't 16 bytes → `bad_length`.
2. The message is under 113 bytes → `bad_length`.
3. The version byte → `bad_version`.
4. `keyId` doesn't match the state's → `wrong_sender_key`.
5. The signature → `bad_signature`.
6. `iteration` is below the state's: use the stored skipped key, or throw `duplicate_message`.
7. The gap is over `MAX_SKIP` → `too_many_skipped`. Skipped keys are capped at `MAX_STORED_SKIPPED`.
8. The AEAD → `decrypt_failed`.

Encryption checks these:
- `groupId` must be 16 bytes (`bad_length`).
- The state needs `signingPrivate` (`not_initialized`).
- `iteration ≥ 2^32−1` throws `too_many_skipped`, so the last iteration value is never used.

### 4.8 Seal (sealed.ts)

```
seal(R = recipient X25519 public key, pt, context):
  E      = fresh X25519 key pair
  key    = HKDF(ikm = X25519(E, R), salt = E.pub ‖ R, info = "Orbit_Seal_v1:" + context, L = 32)
  output = 0x01 ‖ E.pub (32) ‖ AEAD box(key, pt, AD = E.pub ‖ R)       (at least 73 bytes)
```

`openSeal` checks in this order:
1. The recipient keys aren't 32 bytes → `bad_length`.
2. The input is under 73 bytes → `decrypt_failed`, so a truncated envelope reveals no structure.
3. The version byte → `bad_version`.
4. A weak `E.pub` → `decrypt_failed`.
5. The AEAD → `decrypt_failed`.

### 4.9 Sealed-sender envelope

This is `seal(identityDhPublic(recipient IK), inner, "sealed_sender")` with:

```
0      1   version 0x01
1      1   L = username length, 1..255
2      L   sender username, UTF-8
2+L    4   senderDeviceId  u32be
6+L    1   type  1 | 2 | 3   (MessageType)
7+L    …   body  (§4.4, §4.5 or §4.7)
```

- **`sealSender`** throws `bad_length` for a malformed username (wrong length, lone surrogates, or a leading
  U+FEFF), a type outside 1–3, a `deviceId` that isn't a u32, or a recipient key that isn't 32 bytes.
- **`openSealedSender`** returns `bad_version` for an inner version that isn't 1 or a type outside 1–3. It returns
  `bad_length` for `L = 0`, malformed UTF-8, or a short read.
- The claimed sender isn't authenticated (§7).

### 4.10 Safety numbers and QR payload (safety.ts)

```
fp(user, IK):  h = SHA-512(0x00 0x00 ‖ IK (32) ‖ utf8(user));  repeat 5199×: h = SHA-512(h ‖ IK);  fp = h[0,32)
digits(fp):    for c in 0..5: (fp[5c, 5c+5) as a 40-bit big-endian integer) mod 100000, as 5 zero-padded digits
               → 30 digits
safetyNumber = the two 30-digit strings sorted lexicographically, then concatenated (60 digits);
               it is the same on both sides
format       = 12 groups of 5 digits separated by single spaces
QR payload   = 0x01 ‖ fp(local) ‖ fp(remote)                         (65 bytes, from the generating side's view)
```

`verifySafetyQr(scanned, local…, remote…)` is true only when `scanned[1,33) = fp(remote)` and
`scanned[33,65) = fp(local)`. It compares with `sodium.memcmp`. Malformed scanned bytes give `false`, but malformed
local or remote inputs throw `bad_length` (R5). The username decoder keeps a leading BOM.

### 4.11 Recovery code, password key, backup, profile (secrets.ts)

- **Recovery code:** 24 characters, each `RECOVERY_ALPHABET[randomByte & 31]` (no bias), displayed as six groups of
  four joined by `-`.
- **Normalisation:** uppercase, remove whitespace and `-`, then map `O→0`, `I→1` and `L→1`. The result must be 24
  characters from the alphabet, or it throws `invalid_recovery_code`.
- **Keys:** with `ikm = utf8(normalised code)`, `recoveryAuthKey = HKDF(ikm, empty, "Orbit_RecoveryAuth_v1", 32)`
  and `backupKey = HKDF(ikm, empty, "Orbit_BackupKey_v1", 32)`.
- **Password auth key:** `Argon2id13(utf8(NFKC(password)), salt16, ops 3, mem 64 MiB, 32)`. A salt that isn't 16
  bytes, or a password that isn't well-formed text, throws `bad_length`.
- **Profile key:** 32 random bytes. The **delivery token** is `HKDF(profileKey, empty, "Orbit_DeliveryToken_v1", 16)`.

**Backup and profile box** (ruling R6), at least 41 bytes:

```
0      1   version 0x01
1      …   AEAD box (nonce 24 ‖ ct ‖ tag 16), AD = "Orbit_Backup_v1" (backup) | "Orbit_Profile_v1" (profile)
```

Decryption checks in this order: a key that isn't 32 bytes → `bad_length`; an empty box → `decrypt_failed`; the
version byte → `bad_version`; the AEAD → `decrypt_failed`. The version byte isn't part of the AD.

### 4.12 Device list (devicelist.ts)

```
encoding  = 0x01 ‖ u8 L ‖ username (L) ‖ u64be version ‖ u16be count ‖ count × u32be deviceId (ascending)
signature = Ed25519(identity signing key, "Orbit_DeviceList_v1" ‖ encoding)
```

- **Rules** (R7): the username follows §1. `version` and `minVersion` are safe integers ≥ 0. There are 1–64 ids,
  each a u32 (0 is allowed), with no duplicates. Breaking any of these throws `bad_length`. The caller's order of
  ids doesn't matter, because the code sorts them before encoding.
- **`SignedDeviceList`** is a `{ list, signature }` JS object. No decode function exists.
- **`verifyDeviceList`** checks in this order: an identity key that isn't 32 bytes → `bad_length`; `minVersion` and
  the list shape → `bad_length`; a signature that isn't 64 bytes or doesn't verify → `bad_signature`;
  `version < minVersion` → `stale_device_list`. It returns a fresh sorted copy.

### 4.13 Attachment (attachment.ts), ruling R8

```
padded     = u32be(len) ‖ plaintext ‖ zero bytes up to paddedSize(len + 4)
paddedSize(n) = 541 if n ≤ 541, else the smallest floor(1.05^k) ≥ n
key        = 32 random bytes
ciphertext = 0x01 ‖ AEAD box(key, padded, AD = "Orbit_Attachment_v1")
digest     = SHA-256(ciphertext)          (covers the version byte)
```

- **Encryption:** a plaintext over `MAX_ATTACHMENT_BYTES` throws `too_large` before anything is allocated.
- **Decryption** checks in this order:
  1. A key that isn't 32 bytes → `bad_length`.
  2. The digest, compared with `memcmp`. Any mismatch, including a different length, → `digest_mismatch`.
  3. An empty ciphertext → `decrypt_failed`.
  4. The version byte → `bad_version`.
  5. The AEAD → `decrypt_failed`.
  6. A padded body under 4 bytes, or a length prefix larger than the body → `bad_length`.
- The padding bytes aren't checked, because the AEAD authenticates them.

### 4.14 Sign-up proof of work (pow.ts), ruling R9

`solvePow` returns the smallest `nonce ≥ 0` with
`leadingZeroBits(SHA-256(challenge ‖ u64be(nonce))) ≥ difficultyBits`.

- `difficultyBits` must be an integer from 0 to 256, and `challenge` must not be empty. Otherwise both functions
  throw `bad_length`.
- `verifyPow` returns `false` for a nonce that isn't a safe integer ≥ 0.

### 4.15 Link (link.ts)

```
code     = 12 characters, each RECOVERY_ALPHABET[randomByte & 31] (60 bits), shown as XXXX-XXXX-XXXX
codeKey  = HKDF(ikm = utf8(normalised code), salt = empty, info = "Orbit_LinkCode_v1", L = 32)
mac      = HMAC-SHA-256(codeKey, utf8("Orbit_LinkRequest_v1") ‖ u8 L ‖ username (L) ‖ u32be deviceId ‖ publicKey (32))
bundle   = 0x01 ‖ E.pub (32) ‖ AEAD box(key, pt, AD = E.pub ‖ R)       (at least 73 bytes)
  key    = HKDF(ikm = X25519(E, R) ‖ codeKey, salt = E.pub ‖ R, info = "Orbit_LinkBundle_v1", L = 32)
```

- **Normalisation:** the same rules as the recovery code (§4.11), but the result must be 12 characters, or it
  throws `invalid_link_code`. The code is never stored.
- **MAC:** `verifyLinkRequestMac` compares in constant time and returns `false`, never a throw, for a mac of the
  wrong length. A username outside 1–255 bytes or a public key that isn't 32 bytes throws `bad_length`.
- **Bundle:** `R` is the new device's one-off X25519 public key. `openLinkBundle` checks in the order of §4.8:
  1. The recipient keys aren't 32 bytes → `bad_length`.
  2. The input is under 73 bytes → `decrypt_failed`.
  3. The version byte → `bad_version`.
  4. A weak `E.pub` → `decrypt_failed`.
  5. The AEAD (which also fails for a wrong code) → `decrypt_failed`.
- **Test vector:** code `0123456789AB`, username `alice`, device id 7, public key `0x09` × 32 give
  `mac = b6897e2d7ae054500ad849da7e3bac3814a7e6310e910b3d71d8cf8a8469c479`.

## 5. Public API

`index.ts` re-exports every module (`export *`).

| Module | Function | Purpose |
|---|---|---|
| errors | `CryptoError` | `Error` with a `code: CryptoErrorCode` field. The message never contains key material. |
| sodium | `initCrypto()` | Awaits libsodium; idempotent |
| | `sodium()` | The ready libsodium instance, or `not_initialized` |
| bytes | `concat(...parts)` | Concatenate byte arrays |
| | `equal(a, b)` | Constant-time compare; different lengths give false |
| | `u8`, `u16be`, `u32be`, `u64be` | Encode an integer. Out of range → `bad_length`. `u64be` takes 0 … 2^53−1. |
| | `utf8`, `fromUtf8` | UTF-8 encode and decode. The decode is lenient: it substitutes U+FFFD. |
| | `toBase64Url`, `fromBase64Url` | base64url without padding |
| | `toHex`, `fromHex` | Hex |
| | `ByteReader` | `u8 u16 u32 u64 bytes(n) rest() end()`. A short read or trailing bytes → `bad_length`. |
| primitives | `randomBytes(n)` | CSPRNG |
| | `sha256`, `sha512` | Hashes |
| | `hmacSha256(key, data)` | HMAC with a key of any length |
| | `hkdf(ikm, salt, info, L)` | RFC 5869. `L` must be 0–8160, otherwise `bad_length`. |
| | `x25519KeyPair()`, `x25519PublicFromPrivate(priv)` | X25519 keys |
| | `x25519(priv, pub)` | DH. Weak or invalid input → `weak_key`. |
| | `ed25519KeyPair()`, `ed25519KeyPairFromSeed(seed32)` | Ed25519 keys |
| | `sign(priv64, msg)`, `verify(pub, msg, sig)` | Detached signatures. `verify` never throws. |
| | `aeadEncrypt(key32, pt, ad)`, `aeadDecrypt(key32, box, ad)` | XChaCha20-Poly1305 box (§1) |
| | `argon2id(pw, salt16, ops, mem, len)` | Argon2id13 |
| identity | `generateIdentityKeyPair()` | A new identity (§4.1) |
| | `identityFromPrivateKey(priv64)` | Restore an identity from the 64-byte signing private key |
| | `identityDhPublic(IK)` | The X25519 form of an Ed25519 identity key |
| | `generateSignedPreKey(identity, id, now?)` | X25519 signed prekey with its signature (§4.2) |
| | `generateOneTimePreKeys(startId ≥ 1, count)` | One-time prekeys with ids `startId` … `startId+count−1` |
| | `verifyPreKeyBundle(bundle)` | Check lengths and the signature (`bad_length`, `bad_signature`) |
| x3dh | `x3dhInitiate(ours, bundle)` | Initiator side: `{ sharedSecret, associatedData, ephemeralPublic, signedPreKeyId, oneTimePreKeyId? }` |
| | `x3dhRespond(ours, spk, opk?, theirIK, theirEK)` | Responder side: `{ sharedSecret, associatedData }` |
| ratchet | `initRatchetAsInitiator(SK, theirSPK, ad)` | Initiator ratchet state |
| | `initRatchetAsResponder(SK, ourSPK, ad)` | Responder ratchet state |
| | `ratchetEncrypt(state, pt)` | Returns `{ state, message }` |
| | `ratchetDecrypt(state, message)` | Returns `{ state, plaintext }` |
| | `kdfChain(ck)` | Returns `{ mk, nextCk }` (§4.4) |
| session | `createInitiatorSession(ours, bundle)` | A session with `pending` set |
| | `sessionEncrypt(session, pt)` | Returns `{ session, type: 1 \| 2, body }` |
| | `decryptPreKeyMessage(ours, lookup, body, existing?)` | Returns `{ session, plaintext, remoteIdentityKey, usedOneTimePreKeyId }` (§4.5) |
| | `sessionDecrypt(session, body)` | Decrypts a type 1 message and clears `pending` |
| | `serializeSession(s)`, `deserializeSession(json)` | JSON persistence (§4.5) |
| senderkeys | `createSenderKey()` | A new sending state |
| | `encodeSenderKeyDistribution(state)`, `importSenderKeyDistribution(bytes)` | Distribution message (§4.6) |
| | `senderKeyEncrypt(state, groupId, pt)` | Returns `{ state, message }` (§4.7) |
| | `senderKeyDecrypt(state, groupId, message)` | Returns `{ state, plaintext }` |
| sealed | `seal(recipientDhPub, pt, context)`, `openSeal(recipientDhKeyPair, box, context)` | Anonymous public-key encryption (§4.8) |
| | `sealSender(recipientIK, content)`, `openSealedSender(ours, envelope)` | Sealed-sender envelope (§4.9) |
| safety | `safetyNumber(localUser, localIK, remoteUser, remoteIK)` | 60 digits |
| | `formatSafetyNumber(n)` | 12 groups of 5 digits. The input must be 60 digits, otherwise `bad_length`. |
| | `safetyQrPayload(...)`, `verifySafetyQr(scanned, ...)` | QR payload (§4.10) |
| secrets | `generateRecoveryCode()`, `normalizeRecoveryCode(input)` | Recovery code (§4.11) |
| | `deriveRecoveryKeys(code)` | Returns `{ recoveryAuthKey, backupKey }` |
| | `derivePasswordAuthKey(password, salt16)` | Argon2id password key |
| | `encryptBackup`, `decryptBackup` | Backup box |
| | `generateProfileKey()`, `deriveDeliveryToken(profileKey)` | Profile key and delivery token |
| | `encryptProfile`, `decryptProfile` | Profile box |
| devicelist | `encodeDeviceList(list)` | Canonical encoding (§4.12) |
| | `signDeviceList(identity, list)` | Returns `{ list (ids sorted), signature }` |
| | `verifyDeviceList(IK, signed, minVersion)` | Returns a verified `DeviceList` |
| attachment | `paddedSize(n)` | Bucket size |
| | `encryptAttachment(pt)` | Returns `{ ciphertext, key, digest }` |
| | `decryptAttachment(ct, key, digest)` | Returns the plaintext |
| pow | `solvePow(challenge, bits)`, `verifyPow(challenge, bits, nonce)` | Proof of work (§4.14) |
| | `leadingZeroBits(hash)` | Leading zero bits of a hash |

Exported types: `Bytes`, `CryptoErrorCode`, `KeyPair`, `IdentityKeyPair`, `SignedPreKey`, `OneTimePreKey`,
`PreKeyBundle`, `X3dhInitResult`, `RatchetState`, `SkippedKey`, `Session`, `PendingPreKey`, `PreKeyLookup`,
`SenderKeyState`, `SealedSenderContent`, `DeviceList`, `SignedDeviceList`.

## 6. Error codes

| Code | Thrown when |
|---|---|
| `not_initialized` | `sodium()` runs before `initCrypto()`; a ratchet or session tries to send with no sending chain yet (the responder before its first receive); `senderKeyEncrypt` runs on an imported, receive-only state |
| `decrypt_failed` | Any AEAD failure, or a box under 40 bytes; a seal envelope under 73 bytes or with a weak ephemeral key; an empty backup, profile or attachment box; a ratchet header naming the peer's signed prekey before the initiator has a receiving chain; a PreKey body on the existing-session path whose `IK_A` differs from the session's |
| `bad_signature` | `verifyPreKeyBundle`; `senderKeyDecrypt`; `verifyDeviceList` (also when the signature isn't 64 bytes) |
| `bad_version` | The first byte isn't `0x01` (ratchet message, PreKey body, sender-key distribution or message, seal, sealed-sender inner, backup, profile or attachment box); a sealed-sender inner type outside 1–3; a serialized session with `version ≠ 1` |
| `bad_length` | Wrong key, signature, salt or `groupId` lengths; short reads or trailing bytes; integers out of range (ids, versions, `u*be`, `hkdf` L, `paddedSize`, PoW parameters); a malformed username or password; one-time prekey id 0 in a bundle; a malformed serialized session; an attachment length prefix larger than its body; `formatSafetyNumber` input that isn't 60 digits; an exhausted PoW nonce space |
| `too_many_skipped` | A ratchet or sender-key message would skip more than `MAX_SKIP` keys; the send counter is exhausted (ratchet `n` past 2^32−1, sender-key iteration at 2^32−1) |
| `duplicate_message` | Ratchet: `n < nr` on the current chain with no stored key, or a header key among the last 32 previous remote keys. Sender key: an iteration below the state's with no stored key. |
| `unknown_prekey` | `PreKeyLookup` returns `undefined` for the signed prekey, or for a non-zero one-time prekey id |
| `wrong_sender_key` | A sender-key message's `keyId` differs from the state's, for example after a rotation |
| `invalid_recovery_code` | The normalised code isn't 24 characters from the alphabet |
| `invalid_link_code` | The normalised link code isn't 12 characters from the alphabet |
| `digest_mismatch` | `decryptAttachment` digest check fails |
| `too_large` | `encryptAttachment` plaintext is over 100 MiB |
| `stale_device_list` | `verifyDeviceList` finds a version below `minVersion` |
| `weak_key` | X25519 gives an all-zero secret, or libsodium rejects its input, including a wrong-length key passed straight to `x25519` (X3DH, session creation, `decryptPreKeyMessage`, `ratchetDecrypt` on a hostile header key, `seal`/`sealSender`); Ed25519-to-X25519 conversion fails; `identityFromPrivateKey` gets a mismatched public half |

## 7. Known limitations

These are for auditors and for the implementers of plans 02–03.

1. **No post-quantum key agreement.** It is deferred per spec §2. Every structure carries a version byte, so PQXDH
   (ML-KEM) can be added as version 2.
2. **Attachments are encrypted in memory, not streamed.** Up to 100 MiB plus padding sits in memory at once.
3. **The sealed-sender claimed sender is not authenticated by the seal.** Anyone who knows a recipient's identity key
   can seal any `(username, deviceId)`. The recipient must trust the claim only after the inner session decrypt has
   succeeded, and only if that session's `remoteIdentityKey` is the claimed user's identity key. For type 3, trust
   comes from the sender-key signature of a state received over an authenticated pairwise session.
4. **`ratchetDecrypt` can throw `weak_key`.** A hostile header DH key fails the X25519 in the DH ratchet step, so
   `sessionDecrypt` and `decryptPreKeyMessage` can throw it too. Treat it like `decrypt_failed`. The state is
   unchanged.
5. **Replay protection for a first message without a one-time prekey depends on the caller.** Such a message can be
   decrypted again as a fresh session. client-core must check every retained session whose `baseKey` equals the
   message's `EK_A` and pass it as `existing`. A one-time prekey stops replay once the caller deletes it.
6. **`PreKeyLookup` implementations must be pure getters.** Consuming a one-time prekey is the caller's job, after a
   successful decrypt and only when `usedOneTimePreKeyId ≠ 0`. A lookup that consumes would let a forged message
   burn prekeys.
7. **Keep several old sender-key states per sender.** Signal keeps up to 5. Group messages that are in flight during
   a rotation still need the old state. Choose the state by `keyId`: bytes 1–4 of the message, or try each and skip
   `wrong_sender_key`.
8. **Key material isn't zeroed in memory.** This is a JS limitation: buffers are garbage-collected, and copies come
   from the immutable-state design.
9. **Serialized sessions and `SenderKeyState`s hold private keys in the clear.** Client storage must encrypt them.
   `deserializeSession` doesn't bound `previousRemoteDh` (32 in practice) or the length of `ad` (64 in practice),
   and doesn't check the ratchet fields for consistency with each other.
10. **The backup, profile and attachment boxes don't put the version byte in the AD.** It is only checked. A future
    version 2 must bind it.
11. **Untyped runtime input isn't validated.** `null` or missing fields (for example from parsed JSON) reach the
    functions as a `TypeError`, not a `CryptoError`. `fromBase64Url` and `fromHex` throw libsodium's raw `Error` on
    malformed text. Some low-level primitives throw raw libsodium errors on wrong-length keys: `sign`,
    `x25519PublicFromPrivate`, `ed25519KeyPairFromSeed`, `aeadEncrypt` and `argon2id`. The higher-level functions
    check lengths first.
12. **These behaviours are parked for the final fix wave:**
    - `openSealedSender` silently strips a leading U+FEFF from the username. A hostile sender's `EF BB BF 61` reads
      as `a`. `sealSender` rejects such names.
    - `normalizeRecoveryCode` uppercases with Unicode rules before it checks for ASCII, so `ß→SS` and dotless
      `ı→I→1` are accepted.
    - `senderKeyDecrypt` accepts iteration `0xFFFFFFFF`.
    - No known-answer vectors pin the HKDF labels, ADs or a 60-digit safety number yet.
13. **`MAX_GROUP_MEMBERS` isn't enforced here.** client-core enforces it.

## 8. HTTP API (plan 02)

The server is `apps/server` (Fastify and plain `pg`). The wire types, JSON Schemas, limits and error codes are in
`packages/protocol` (`schemas`, `LIMITS`, `ERROR_STATUS`). Everything in §1 still applies to the values the client
signs and hashes. This section gives the HTTP rules around them.

### 8.1 Conventions

| Item | Rule |
|---|---|
| Transport | JSON over HTTPS, all paths under `/v1`. Only `application/json` bodies are accepted. Other media types, malformed JSON and a body that is empty where one is required are `400 invalid_request`. |
| Binary values | base64url without padding, in the canonical spelling (trailing bits zero). Padding, `+` or `/`, a wrong length and a non-canonical spelling are `400 invalid_request`. Fixed sizes: salt 16 bytes (22 characters), keys 32 (43), signatures 64 (86). |
| Validation | Strict: no unknown fields (`additionalProperties: false`), no type coercion, no defaults. Numbers are JSON integers. |
| Usernames | `^[A-Za-z0-9_]{3,32}$`, then ASCII-lowercased. Only the lowercase form is stored, signed in device lists and compared. Routes that must not reveal which names exist (`salt`, `login`, `accounts/confirm`, `recovery/start`, `recovery/finish`) treat any other string as an unknown account, not a `400`. `POST /v1/accounts` answers `400`. |
| Authentication | `Authorization: Bearer <token>`: 32 random bytes, 43 base64url characters, stored only as SHA-256. No cookies. A missing, malformed or unknown token is `401 invalid_credentials`. Tokens never expire. A token is checked before the body is read, so every write re-checks it under the account row lock (below); a token revoked in between is also `401 invalid_credentials` and changes nothing. |
| Authenticator code | Exactly six ASCII digits as a JSON string (`"007890"`). Anything else is `400`. |
| Errors | `{ "error": "<code>" }` with the status from §8.3. Messages never echo input. `429` carries `Retry-After` (whole seconds). |
| Success | `204` with no body when there is no data, otherwise `200` with JSON. |
| Unknown routes | `404 {"error":"invalid_request"}`. A URL that cannot be parsed (for example malformed percent-encoding) is `400 invalid_request`. Neither echoes the path. |
| Body limits | 64 KiB (65 536 bytes) by default. 6 MiB (6 291 456 bytes) for `PUT /v1/backup`, `PUT /v1/recovery` and `POST /v1/recovery/finish`, because a backup of up to 4 MiB (5 592 406 base64url characters) travels in them, and for `POST /v1/messages/:username` (§9.3). Over the limit is `413 too_large`. |
| Client address | The socket address, or, when `ORBIT_TRUST_PROXY` is a hop count N (1 to 8), the `X-Forwarded-For` entry N hops from the right: the socket address and the N−1 rightmost entries are trusted proxies. N is the number of reverse proxies in front of the server that append to the header; the proxy nearest the client must overwrite or append. Entries further left are chosen by the client and never used. Limits use a prefix: the first three octets of an IPv4 address (an IPv4-mapped IPv6 address counts as IPv4), the first three 16-bit groups of an IPv6 address. |
| Time | Milliseconds since the epoch from the server clock. |
| CORS | Only the origins in `ORBIT_CORS_ORIGINS` (default none); methods `GET, POST, PUT, DELETE`; headers `Authorization, Content-Type, Orbit-Delivery-Token`. |
| Logs | One line per request: `requestId`, method, route template, status, latency. Never an address, username, token, header, query string or body. |

### 8.2 Routes

18 routes (plan 03 adds three, §9.1; plan 07 adds four, §8.2.1). "Bearer" means a device token is required. Request and response types are the `@orbit/protocol` names.
Errors lists the codes the route can answer beyond the ones every route can: `invalid_request` for a body that
fails validation, `too_large` over the body limit, and `internal` for a server fault (garbage input never causes
one). A route marked hashing can also answer `busy` (§8.7), and a route marked limited can answer `rate_limited`.

| Method and path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /v1/health` | none | none | `200 {ok: true}` | none |
| `GET /v1/signup/challenge` | none | none | `200 SignupChallengeResponse` (`challenge`, `difficultyBits`, `expiresAt`) | none |
| `POST /v1/accounts` | none | `CreateAccountRequest` (`username`, `salt`, `authKey`, `recoveryAuthKey`, `identityKey`, `pow {challenge, nonce}`) | `200 {totp: {secret, otpauthUri}}` | `invalid_pow` 400, `username_unavailable` 409, `rate_limited`, `busy` |
| `POST /v1/accounts/confirm` | none | `ConfirmAccountRequest` (`username`, `authKey`, `code`, `signedPreKey`, `oneTimePreKeys`, `signedDeviceList`, `backup`) | `200 {token, deviceId}` (`deviceId` is 1) | `invalid_credentials` (unknown, active or expired name, wrong `authKey` or code), `bad_signature` 422, `rate_limited`, `busy` |
| `POST /v1/auth/salt` | none | `{username}` | `200 {salt}`: the stored salt of an active account, otherwise the fake salt | `rate_limited` (60 a minute per IP prefix) |
| `POST /v1/login` | none | `{username, authKey, code}` | `200 {token, deviceId}` | `invalid_credentials` (every failure alike), `too_many_devices` 409, `rate_limited`, `busy` |
| `GET /v1/devices` | Bearer | none | `200 {devices: [{id, createdAt}], deviceList: SignedDeviceListWire or null, deviceListVersion}` | `invalid_credentials` |
| `DELETE /v1/devices/:id` | Bearer | `:id` is a canonical decimal in 0 … 2^32−1 | `204`, also when the account has no such device | `invalid_credentials`, `invalid_request` (bad id) |
| `PUT /v1/device-list` | Bearer | `SignedDeviceListWire` (`username`, `version`, `deviceIds`, `signature`) | `200 {version}` | `invalid_credentials`, `bad_signature` 422 (also a `username` that is not the account's), `stale_device_list` 409, `unknown_device` 422 |
| `PUT /v1/keys` | Bearer | `{signedPreKey?, oneTimePreKeys?}` for the calling device | `200 {oneTimePreKeys: n}`, the stored count | `invalid_credentials`, `bad_signature` 422, `duplicate_prekey` 409; `invalid_request` also when the device would hold more than 200 |
| `GET /v1/keys/count` | Bearer | none | `200 {oneTimePreKeys: n}` | `invalid_credentials` |
| `PUT /v1/backup` | Bearer | `{backup, baseVersion}` | `200 {version}` | `invalid_credentials`, `version_conflict` 409; 6 MiB limit |
| `GET /v1/backup` | Bearer | none | `200 {backup, version}` | `invalid_credentials` |
| `PUT /v1/password` | Bearer | `{currentAuthKey, newSalt, newAuthKey}` | `204` | `invalid_credentials` (wrong `currentAuthKey`), `rate_limited`, `busy` |
| `PUT /v1/recovery` | Bearer | `{currentAuthKey, newRecoveryAuthKey, backup, baseVersion}` | `200 {version}` | `invalid_credentials`, `version_conflict` 409, `rate_limited`, `busy`; 6 MiB limit |
| `POST /v1/recovery/start` | none | `{username, recoveryAuthKey}` | `200 {totp: {secret, otpauthUri}, backup, backupVersion, deviceListVersion, nextDeviceId}` | `invalid_credentials` (every failure alike), `rate_limited` |
| `POST /v1/recovery/finish` | none | `RecoveryFinishRequest` (`username`, `recoveryAuthKey`, `newSalt`, `newAuthKey`, `code`, `signedPreKey`, `oneTimePreKeys`, `signedDeviceList`, `backup`, `backupBaseVersion`) | `200 {token, deviceId}` | `invalid_credentials`, `bad_signature` 422, `stale_device_list` 409, `version_conflict` 409, `rate_limited`, `busy`; 6 MiB limit |
| `DELETE /v1/account` | Bearer | `{authKey, code}` | `204` | `invalid_credentials`, `rate_limited`, `busy` |
| `POST /v1/link/requests` | Bearer, unlisted device | `LinkRequestWire` (`publicKey`, `mac`) | `204` | `invalid_credentials`, `forbidden` 403 (caller is in the device list), `rate_limited` |
| `GET /v1/link/requests` | Bearer, listed device | none | `200 LinkRequestsResponse` (`requests: [{deviceId, publicKey, mac, createdAt}]`) | `invalid_credentials`, `forbidden` 403 (caller is not in the device list) |
| `PUT /v1/link/requests/:deviceId/bundle` | Bearer, listed device | `PutLinkBundleRequest` (`bundle`, at most 1 MiB) | `204` | `invalid_credentials`, `forbidden` 403, `not_found` 404 (no unexpired request for that device), `too_large` 413 |
| `GET /v1/link/bundle` | Bearer, the requesting device | none | `200 LinkBundleResponse` (`bundle`) | `invalid_credentials`, `not_found` 404 (no unexpired request, or no bundle yet) |

#### 8.2.1 Plan 07 routes: delivery token, sealed routes, identity

| Method and path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `PUT /v1/account/delivery-token` | Bearer | `PutDeliveryTokenRequest` (`token`: unpadded base64url of 16 bytes) | `204`; stores `SHA-256(token)` and replaces any earlier one at once | `invalid_credentials`, `rate_limited` (10 an hour per account) |
| `POST /v1/sealed/messages/:username` | header `Orbit-Delivery-Token`, no `Authorization` | `SendMessagesRequest`, as `POST /v1/messages/:username` | `204` | `invalid_request` 400 (also any `Authorization` header), `bad_delivery_token` 401, `too_large` 413, `stale_device_list` 409, `queue_full` 429, `rate_limited` 429 |
| `GET /v1/sealed/bundles/:username` | header `Orbit-Delivery-Token`, no `Authorization` | none | `200 BundleResponse`, consuming one-time prekeys as `GET /v1/bundles/:username` does | `invalid_request` 400, `bad_delivery_token` 401, `rate_limited` 429 |
| `GET /v1/identity/:username` | Bearer | none | `200 IdentityResponse` (`identityKey`, `deviceList`): the key and signed list a bundle carries, with no prekey taken | `not_found` 404 (unknown, pending, retired or invalid name), `rate_limited` 429 |

- The delivery token is derived by the client from its profile key (§4.11) and travels only in the
  `Orbit-Delivery-Token` header, never in a URL. The server stores only its SHA-256 and never a sender for any send.
  Deleting the account or a recovery reset clears the stored hash.
- A sealed route refuses any request that carries an `Authorization` header with `400 invalid_request`, so a client
  bug cannot link the two. A wrong, missing or malformed token, an unknown or invalid username and an account without
  a token all answer the same `401 bad_delivery_token`; the hash is compared in constant time and the work is the same
  whether or not the name exists.
- Sealed limits key on the client address prefix and on the recipient account, never on a sender (§8.7). A wrong token
  costs 10 units of the route's per-IP limit.
- `GET /v1/identity/:username` charges the same buckets as `GET /v1/bundles/:username` (per account, per distinct
  target, per IP prefix), so it cannot enumerate faster than bundle fetches; it is the check a client makes on a
  stranger's first message. The client verifies the list as it verifies a bundle's (§10.3 steps 1 and 2).
- The authenticated `POST /v1/messages/:username` also enforces a daily limit of distinct recipients (§8.7). A send
  that would be a 21st distinct recipient in 24 hours is `429 rate_limited` with `Retry-After`.

Notes on single routes:

- Every Bearer route that writes (`PUT /v1/backup`, `PUT /v1/password`, `PUT /v1/recovery`, `PUT /v1/device-list`,
  `DELETE /v1/devices/:id`, `DELETE /v1/account`) runs in a transaction that first locks the account row and then
  checks, in a new statement, that the caller's device still exists; `PUT /v1/keys` locks the caller's device row
  instead. A token whose device was removed, or whose account was reset by recovery or deleted, after the token was
  checked but before the write took the lock gets `401 invalid_credentials` and changes nothing, even when its
  `baseVersion` or list version would now match. That `401` is not a credential failure and does not count toward
  the limits. `DELETE /v1/devices/:id` stays `204` for a target that is already gone, as long as the caller's own
  device exists.
- `version_conflict` and `stale_device_list` carry no current version, only the code. The client re-reads
  `GET /v1/backup` or `GET /v1/devices`.
- `PUT /v1/keys`: a signed prekey is `{id, publicKey, signature}` with `id` in 0 … 2^32−1, and its signature is
  checked against the account's identity key (§4.2). It replaces the device's current one. One-time prekeys are at
  most 100 per request and 200 stored per device, with ids in 1 … 2^32−1, unique per device.
- `PUT /v1/backup`, `PUT /v1/recovery`: the box must start `0x01` and be 41 bytes to 4 MiB (4 194 304). The server
  cannot decrypt it. `baseVersion` must equal the stored version; the stored version then increases by one.
  `PUT /v1/recovery` replaces the recovery verifier and the backup in one statement.
- `PUT /v1/password`: the current `authKey` is required, so a stolen token alone cannot change the password. No
  other device is signed out.
- `POST /v1/accounts`: the `totp.secret` is 20 random bytes in unpadded base32 (32 characters), and `otpauthUri` is
  `otpauth://totp/Orbit:<username>?secret=<secret>&issuer=Orbit&algorithm=SHA1&digits=6&period=30`. The secret is
  shown here and by `recovery/start` only. A pending account expires after 3 600 000 ms.
- `POST /v1/accounts/confirm` is `401` for a name that is unknown, already active, deleted or past its expiry, so a
  client cannot learn which. It needs `version` 1 and `deviceIds` exactly `[1]` in the list, for the account's own
  name, a signed prekey signed by the identity key, and a backup.
- `DELETE /v1/account` retires the name: its `HMAC-SHA-256` under the retired-name subkey goes into
  `retired_usernames`, and `POST /v1/accounts` answers `409 username_unavailable` for it from then on.

- Link mailbox (`/v1/link/...`): "listed" means the caller's device id is in the account's current signed device
  list; a device logged in but not yet named by a published list is unlisted. A request holds the new device's
  `publicKey` and `mac` (32 bytes each, opaque to the server) and lives 600 000 ms from the time it is posted;
  an expired request is gone from every route at once and its row is deleted by the sweep. `POST` replaces the
  device's own open request and drops any bundle for it. `PUT .../bundle` stores the bundle (at most 1 048 576
  bytes; the body limit is that bundle in base64url plus the JSON around it) for the named device, replacing an
  earlier one; `GET /v1/link/bundle` returns it as often as asked until the request expires. Writes lock the
  account row like the other Bearer writes. Rows go with their device (`ON DELETE CASCADE`). `recovery/start`
  also answers `nextDeviceId`, the id the account's counter hands out next.

### 8.3 Error codes

Statuses are `ERROR_STATUS` in `packages/protocol/src/errors.ts`.

| Code | Status | Meaning |
|---|---|---|
| `invalid_request` | 400 | Body fails the schema, wrong length or encoding, malformed URL, unsupported media type. Also an unknown route, with status 404. |
| `invalid_credentials` | 401 | Any wrong or unknown username, password, code or recovery key. Also a missing or unknown token, or one revoked before its write took the account lock. |
| `invalid_pow` | 400 | Bad, forged, expired or already used challenge, or a wrong nonce. |
| `username_unavailable` | 409 | Taken, pending or retired. The three cases are indistinguishable. |
| `version_conflict` | 409 | Backup `baseVersion` (or `backupBaseVersion`) differs from the stored version. |
| `stale_device_list` | 409 | List version is not the stored version + 1. For a send (§9.3): the request's `deviceListVersion` or its set of envelopes does not match the recipient's current deliverable devices. |
| `duplicate_prekey` | 409 | A one-time prekey id is already stored for the device. |
| `too_many_devices` | 409 | The account already has 64 device rows. |
| `unknown_device` | 422 | A listed device id is not a device of this account. |
| `bad_signature` | 422 | A prekey or device-list signature does not verify. |
| `too_large` | 413 | Body over the limit. |
| `rate_limited` | 429 | A limiter tripped. `Retry-After` is set. |
| `bad_delivery_token` | 401 | Plan 07: a sealed route's token is wrong, missing or malformed, the name is unknown or invalid, or the account has no token. One answer for all of them (§8.2.1). |
| `not_found` | 404 | Plan 03: no active account has this name (§9). Unknown, pending, retired and invalid names are the same answer. |
| `queue_full` | 429 | Plan 03: a target device already holds the per-device maximum of queued envelopes (§9.3). No `Retry-After`. |
| `busy` | 503 | The password-hashing queue is full, or its workers cannot start. |
| `internal` | 500 | An unexpected server fault. Not caused by malformed input; the hardening tests send garbage to every route and expect none. |

### 8.4 Sign-up challenge

`GET /v1/signup/challenge` returns a stateless, MAC-signed challenge. The server stores nothing when it issues one.

```
challenge = 0x01 ‖ u64be(expiresAt) ‖ random16 ‖ HMAC-SHA-256(powKey, 0x01 ‖ u64be(expiresAt) ‖ random16)
```

That is 57 bytes, 76 base64url characters. `powKey` is the PoW subkey (§8.6), `expiresAt` is the server time in ms plus
300 000. The solver finds an integer `nonce ≥ 0` such that
`leadingZeroBits(SHA-256(challenge bytes ‖ u64be(nonce))) ≥ difficultyBits` (default 20), as in §4.14, over the 57
decoded bytes. `POST /v1/accounts` redeems it. Redeeming fails (`invalid_pow`) unless, in this order: the text is
the canonical encoding of 57 bytes, the MAC verifies, the version byte is `0x01`, `now < expiresAt`, the challenge is
not in the spent set, and the nonce solves it. A redeemed challenge stays in an in-memory spent set until it expires.

### 8.5 Sequences

**Sign-up.** The client picks a username, a 16-byte salt and a recovery code, derives `authKey`
(`Argon2id(password, salt)`, §4.11), `recoveryAuthKey` and the backup key, and generates its identity key.

1. `GET /v1/signup/challenge`, solve it.
2. `POST /v1/accounts`. Checks in order: the per-IP-prefix sign-up limit (every request that reaches the route
   counts), body shape, challenge, then one server-side password hash (so a taken name costs the same work as a free
   one), then the insert. The retired-name table is checked before and again after the insert (an insert that waited
   behind an account deletion of the same name sees the committed retirement and is rolled back as
   `409 username_unavailable`). The account is `pending`.
3. The user adds the authenticator secret and reads a code. `POST /v1/accounts/confirm` checks `authKey`, then the
   code (read-only), then the shapes and signatures, and only then in one transaction consumes the code's step,
   activates the account, creates device 1 with its prekeys, stores list version 1 `[1]` and backup version 1, and
   returns the token. A request with a wrong code or a bad signature changes nothing.

**Login (one request).**

1. `POST /v1/auth/salt` gives the 16-byte salt (real or fake, same shape) and the client derives `authKey`.
2. `POST /v1/login {username, authKey, code}`. In order: the failure guard reserves an attempt (limited is `429`,
   the same for known and unknown names); one server-side hash runs against the stored verifier, or against a
   fixed dummy for an unknown, pending, deleted or invalid name; then the code is checked read-only against the
   decrypted secret; any failure is `401 invalid_credentials`. On success one transaction locks the account row,
   re-reads the password verifier, its KDF parameters and the TOTP secret (if a recovery reset or password change
   replaced any of them since the checks above, the login fails as a wrong password would, counted), consumes the
   TOTP step (a code is accepted only for a step above `last_totp_step`), enforces the 64-device limit
   and creates the device and token.
3. The new device has no prekeys and is not in the signed device list. An existing device publishes a new signed
   list that names it (`PUT /v1/device-list`).

**Recovery.** A user with the recovery code but not the password or the authenticator.

1. `POST /v1/recovery/start {username, recoveryAuthKey}`. If the verifier matches, the server stores a fresh pending
   TOTP secret (overwriting an earlier one) and returns it with the backup, `backupVersion` and `deviceListVersion`.
   The client decrypts the backup with the key derived from the recovery code to get the identity key.
2. `POST /v1/recovery/finish`. The server runs, in this order:
   1. cheap shape checks (field decoding, versions, the list's username), each a `400` for every account;
   2. the failure ticket (`429` when limited);
   3. the recovery-key comparison, run for every username, against a dummy for any name that is not an active
      account;
   4. the pending secret (none, for example before any `start`, is `401`);
   5. a read-only check of the code against the pending secret;
   6. the heavy decoding (prekeys, backup) and the signature checks on the signed prekey and device list, then the
      list version (stored + 1), the list's single id (the id the account's counter hands out next) and
      `backupBaseVersion`;
   7. the Argon2 hash of the new `authKey`;
   8. one transaction under the account row lock that re-checks the recovery key and the pending secret, consumes the
      TOTP step against the pending secret, deletes every device (tokens and prekeys go with them), creates the new
      device, and stores the new salt and verifier, the promoted TOTP secret, the new list and the new backup
      (version + 1). A failure anywhere rolls all of it back.
3. Old tokens, the old password and the old authenticator are dead. The recovery code stays valid; the client should
   offer `PUT /v1/recovery` to replace it.

**Password change, recovery-code regeneration, account deletion** need a token and also the current `authKey`
(deletion also needs a fresh code). They share the failure guard keyed by the account's username, and deletion removes
the account, its devices and prekeys in one transaction.

### 8.6 Server secrets and subkeys

`ORBIT_MASTER_KEY` is 32 bytes (base64url). Subkeys are `HKDF(master, empty salt, info, 32)` (§1).

| Subkey | Info label | Used for |
|---|---|---|
| fake-salt key | `Orbit_Server_FakeSalt_v1` | `HMAC-SHA-256(key, utf8(name))[0..16]`: the salt returned for any name without an active account. `name` is the normalised username, or for input that is not a valid username its raw spelling with only ASCII `A–Z` lowercased (a Unicode lowercase would map U+212A to `k` and collide with a real name). |
| PoW key | `Orbit_Server_PowChallenge_v1` | The MAC on sign-up challenges (§8.4) |
| retired-name key | `Orbit_Server_RetiredName_v1` | `HMAC-SHA-256(key, utf8(username))`, the only trace of a deleted username |
| TOTP key | `Orbit_Server_TotpKey_v1` | Encrypts TOTP secrets at rest |

Other stored values:

| Value | Construction |
|---|---|
| TOTP secret at rest | XChaCha20-Poly1305 box (§1) under the TOTP key, associated data `Orbit_Server_Totp_v1` ‖ utf8(accountId) |
| TOTP | RFC 6238: HMAC-SHA-1 (from `node:crypto`), 6 digits, 30 s step, 20-byte secret. Steps `t-1`, `t`, `t+1` are accepted, all three compared in constant time. The step used must be above the account's `last_totp_step`, and the row is updated in the same statement, so one code works once and codes cannot go backwards. |
| Password verifier | `Argon2id(authKey, kdfSalt)` with a random 16-byte `kdfSalt`, ops 2, 19 922 944 bytes (19 MiB) by default, stored per row with its parameters. It runs in a worker thread. |
| Recovery verifier | `SHA-256(utf8("Orbit_Server_RecoveryVerifier_v1") ‖ recoveryAuthKey)`, compared by hashing both sides and using `timingSafeEqual` |
| Session token | 32 random bytes; the database holds `SHA-256(token)` |

### 8.7 Limits

| Item | Value |
|---|---|
| Devices per account | 64 (a 65th login is `409 too_many_devices`). Device ids come from a counter and are never reused. |
| One-time prekeys | 100 per request, 200 stored per device |
| Backup box | starts `0x01`, 41 bytes to 4 194 304 |
| Sign-up | 5 per hour per IP prefix. Counted before the body is read, so malformed and oversized requests count. A request that is turned away is not counted again. |
| Failures | 10 per rolling hour per username key and 30 per rolling hour per IP prefix. The attempt is reserved before hashing, so attempts still in flight count toward the limits. `ticket.fail()` records a failure, anything else releases the reservation. Used by login, sign-up confirm, password change, recovery-code regeneration, recovery start and finish, and account deletion. The username key is the normalised name, or the ASCII-lowercased raw string for an invalid name; it exists for unknown names too. While limited, correct credentials also get `429`. |
| Salt lookups | 60 per minute per IP prefix, counted for every request that reaches the route |
| Limiter memory | Each limiter holds at most 10 000 keys (§8.9 on eviction) |
| Password hashing | Pool of `worker_threads` (default the available parallelism capped at 4, at least 1), queue of 64. A full queue, or workers that cannot start, is `503 busy`. |
| Pending account lifetime | 3 600 000 ms |
| Link requests | 600 000 ms lifetime; at most 5 open per account (replacing a device's own request does not count, nor does the request of a device the signed list already names, which is also left out of `GET /v1/link/requests`) and 30 posted per rolling hour per account (`ORBIT_LIMIT_LINK_PER_ACCOUNT_PER_HOUR`), both `429 rate_limited` with `Retry-After`. Bundle at most 1 048 576 bytes. |
| Delivery token registration | 10 an hour per account (`ORBIT_LIMIT_DELIVERY_TOKEN_PER_ACCOUNT_PER_HOUR`) |
| Sealed sends | 600 an hour per IP prefix (`ORBIT_LIMIT_SEALED_SENDS_PER_IP_PER_HOUR`); 1 000 an hour per recipient account (`ORBIT_LIMIT_SEALED_SENDS_PER_RECIPIENT_PER_HOUR`). A wrong token costs 10 units of the per-IP limit. |
| Sealed bundle fetches | 120 an hour per IP prefix (`ORBIT_LIMIT_SEALED_BUNDLES_PER_IP_PER_HOUR`); a wrong token costs 10 units |
| Identity lookups | Share the bundle fetch limits above (60 an hour and 30 distinct names an hour per account, 300 an hour per IP prefix) |
| First-contact sends | 20 distinct recipient names in 24 hours per sender account on `POST /v1/messages/:username` (`ORBIT_LIMIT_SEND_TARGETS_PER_ACCOUNT_PER_DAY`), counted like the hourly distinct-recipient limit (a recipient already counted is free; a refused one records nothing). Sealed sends are not subject to it. |
| Sign-up challenge | lifetime 300 000 ms, difficulty 20 bits |

### 8.8 Device list semantics

- The signed list is the only source of device membership. The server stores and serves it; it holds no key to sign
  one and cannot add a device to it.
- `PUT /v1/device-list` accepts a list only when its username is the account's, its signature verifies under the
  stored identity key, its version is exactly the stored version + 1 (the first list is version 1), and every listed
  id is a device row of this account. The version check and the write are one compare-and-set, so of two writers
  with the same version one gets `409`. A rejected list does not use up its version.
- `DELETE /v1/devices/:id` removes the device row, its token and its prekeys, and nothing else. It works on the
  caller's own device (that is logout). The signed list is unchanged, so a deleted device can stay named in the list
  until the owner signs a new one.
- A login creates a device that has no prekeys and is not in the list until an existing device publishes a list that
  names it.
- **Unlisted devices expire.** A server sweep (every 60 s) deletes each device that is created at least
  `ORBIT_UNLISTED_DEVICE_TTL_MS` ago (default 3 600 000 ms, 60 minutes) and is not named in its account's current
  signed list. That includes a device that was listed once and later dropped from the list but whose row remains.
  The delete is the one `DELETE /v1/devices/:id` makes (token, prekeys, queued envelopes and link request go with
  it) and the device's WebSocket is closed with `4001 revoked`. A listed device is never swept.
- Device ids repeat across accounts. Every device query is keyed by `(account, id)`.

### 8.9 Known limitations (plan 02)

1. **Per-account lockout can be used against the owner.** The failure counters are keyed by username, so anyone who
   knows a name can fail on purpose and lock that account out of login, recovery start and finish, password change,
   recovery-code regeneration and account deletion (all share the counter) for up to an hour per limit window. The
   per-IP limit and the one-hour window bound it. Devices that are already signed in keep working for everything
   that does not need the counter (messages in later plans, backup, keys, device list). In-flight attempts count
   toward the limits, so a burst can trip them before any failure is recorded.
2. **No master-key rotation.** Changing `ORBIT_MASTER_KEY` changes every fake salt, makes stored TOTP secrets
   undecryptable and makes every retired username available again. Back the key up; losing it loses all accounts.
3. **Tokens never expire.** The server keeps no last-seen data. A token ends only when its device is removed, after a
   recovery reset, or when the account is deleted.
4. **TOTP step monotonicity rejects a second login in the same step.** A code is accepted only for a step above the
   last one used, so two sign-ins or a sign-in and a deletion within one 30 s window (or a code from step `t`
   after one from `t+1`) fail. The client must wait for the next code.
5. **The username counter map evicts the oldest keys under a flood.** At 10 000 keys a limiter makes room by dropping
   expired keys, then the oldest key that is not limited, and only then the oldest key. An attacker who fills the
   map with limited keys (10 failures each for usernames) can push one out.
6. **`POST /v1/recovery/finish` takes up to 6 MiB without authentication.** The body is read and schema-validated
   before the failure guard runs, so this is a bandwidth-bounded resource exposure. The same limit applies to
   `PUT /v1/backup` and `PUT /v1/recovery`, which need a token.
7. **A deleted device can stay named in the signed list** until the owner re-signs it (§8.8).
   The reverse case is closed: a device that logged in but was never named in a signed list (for example, a login
   whose reply was lost, so the client never learned its token) is deleted by the unlisted-device sweep one hour
   after it was created (§8.8). It is no longer an orphan that lives forever.
8. **Rate limiters are in memory and per process.** A restart resets them, and several instances do not share them.
   The pending-sign-up sweeper and the spent-challenge set are per process too, so with several instances a solved
   challenge can be redeemed once on each.
9. **A pending sign-up holds its username for an hour**, so a name can be reserved briefly without ever being
   confirmed. The per-IP sign-up limit bounds how many.
10. **`version_conflict` carries no current version** (design §5.9); the client re-reads it with a `GET`.
11. **`ORBIT_TRUST_PROXY` relies on a correct hop count and a closed network.** The address used for the IP limits is
    the `X-Forwarded-For` entry N hops from the right. That is unforgeable only if exactly N proxies append to the
    header and the server cannot be reached around them; with N too high, or a client talking to the server
    directly, the client chooses the address and the IP limits (not the per-username ones) can be sidestepped. With
    N too low, every client behind one proxy shares a prefix.
12. **One account holder can fill the hashing queue.** Whoever holds a token and the current password can send
    `PUT /v1/password` or `PUT /v1/recovery` over and over: each runs a password hash, and the failure ticket is
    released on success and on `409`, so nothing throttles them. That can keep the shared queue full and give other
    users `503 busy`. It is limited to account holders (a token and the password are needed); a per-account cap on
    hashing is deferred.

## 9. Message relay (plan 03)

Plan 03 adds the part of the server that moves messages: prekey bundles, sending, a per-device queue and a WebSocket
that delivers queued envelopes. Fetch and send are HTTP; the WebSocket is only for receiving and acknowledging. The
code is `apps/server/src/routes/bundles.ts`, `routes/messages.ts`, `routes/ws.ts`, `queue.ts` and `delivery.ts`; the
wire types, schemas, limits and close codes are in `packages/protocol` (`BundleResponse`, `SendMessagesRequest`,
`WsClientFrame`, `WsServerFrame`, `LIMITS`, `WS_CLOSE`). Everything in §8.1 still applies (JSON, canonical base64url,
Bearer tokens, error bodies, `Retry-After`, no input in logs). The server never parses an envelope: it stores the
decoded bytes of the sealed-sender envelope (§4.9) and hands them back. A row holds only the recipient account and
device, the bytes and an expiry, never a sender.

### 9.1 Routes

"Bearer" means a device token is required (the WebSocket authenticates with its first frame instead). Errors lists
codes beyond `invalid_credentials` (a bad token on a Bearer route) and `internal`.

| Method and path | Auth | Request | Response | Errors |
|---|---|---|---|---|
| `GET /v1/bundles/:username` | Bearer | none | `200 BundleResponse` (`identityKey`, `deviceList`, `devices`) | `not_found` 404, `rate_limited` 429 |
| `POST /v1/messages/:username` | Bearer | `SendMessagesRequest` (`deviceListVersion`, `messages: [{deviceId, envelope}]`, optional `ephemeral: true`) | `204` | `invalid_request` 400, `too_large` 413, `not_found` 404, `stale_device_list` 409, `queue_full` 429, `rate_limited` 429 |
| `GET /v1/messages/ws` | first frame | WebSocket upgrade, then `WsClientFrame` | `WsServerFrame` frames (§9.5) | `rate_limited` 429 before the upgrade; a request that is not an upgrade is `404 invalid_request` |

`ephemeral` (only the value `true`; `false` or any other value is `invalid_request`) makes the server store the envelopes
with a lifetime of `LIMITS.ephemeralTtlMs` (10 000 ms) instead of `LIMITS.envelopeTtlMs` (30 days). It is delivered at
once to a connected device; otherwise it is never fetched after that time. Its row carries `ephemeral = true`
(migration `0005_ephemeral.sql`, with a partial index on `expires_at`), and a sweep of its own deletes expired ephemeral rows
every 5 000 ms, so one is gone within about 15 s of the send, not at the 60 s sweep. Everything else
(validation, limits, rate limiting, the sealed route `POST /v1/sealed/messages/:username`) is as for any send.

With 18 routes from plan 02 (§8.2) the server has 21. `:username` is matched case-insensitively on its ASCII
letters (`Bob` finds `bob`). Any value that is not a valid username (`^[A-Za-z0-9_]{3,32}$`), including one thousands
of characters long or with a NUL, is the same `404 not_found` as a name nobody holds. Fastify's `maxParamLength` is
raised to 16 384 so that such names reach the handler and are counted by the limiters. Node's own limit on the request
line and headers (16 KiB) is the real ceiling over HTTP: a request beyond it is rejected by the HTTP server itself with
`431` (its own body, not the uniform `{error}`) before any routing, for every route alike, and counts against nothing.
An `app.inject` call has no such limit; a path parameter over 16 384 characters there is `400 invalid_request`.

### 9.2 Prekey bundles

`GET /v1/bundles/:username` returns what a sender needs to start a session with every device of an account:

```
BundleResponse = {
  identityKey,                                   // the account's identity public key
  deviceList: {username, version, deviceIds, signature},   // the signed list as stored (§8.8)
  devices: [{deviceId, signedPreKey: {id, publicKey, signature}, oneTimePreKey?: {id, publicKey}}]   // ascending deviceId
}
```

- `devices` holds each device that is both named in the stored signed list and has a signed prekey. A device that is
  listed but has not uploaded a signed prekey, or that has a row but is not listed, is absent. The client verifies the
  list and every signed prekey itself (§4.2, §4.12); the server only selects and consumes.
- One one-time prekey per listed device is consumed by every fetch, in one `DELETE … RETURNING` statement that takes
  the oldest key with `FOR UPDATE SKIP LOCKED`, so concurrent fetches never receive the same key. A device with none
  left gets no `oneTimePreKey` (the X3DH variant without one-time key). Devices that are not returned are never
  touched.
- A fetch of your own username returns your other devices: the calling device is excluded.
- A name that is unknown, pending, deleted or retired, or that is not a valid username, is `404 not_found` with the
  same body in every case. An account whose signed list is missing is the same `404`.
- The fetch changes only the one-time prekey table, so it takes no account lock.

Limits (in memory, §9.7). They run before the name is looked at, so every request costs the same whatever the name:
the per-account limit of 60 an hour and the per-IP-prefix limit of 300 an hour are checked first, then the limit of 30
distinct target names an hour per account. The distinct-target key is the caller's account id plus a SHA-256 digest of
the ASCII-lowercased name (`nameKey`), so a very long name does not grow limiter memory, and fetching a name the
caller has already fetched this hour is not a new target. A request turned away by any of the three records nothing
more. A request that passes counts toward the 60 and the 300 whether the answer is `200` or `404`.

### 9.3 Sending

`POST /v1/messages/:username` carries `{deviceListVersion, messages: [{deviceId, envelope}]}`. One request addresses
one account. Copies for the sender's own other devices are a second request to the sender's own username.

**Deliverable set.** The listed devices of the recipient's stored signed list that exist as device rows and have a
signed prekey, minus the calling device when the recipient is the caller's own account. By construction it equals the
`devices` of a bundle fetched at the same list version. The request is accepted only if `deviceListVersion` equals
the stored list version and `messages` holds exactly one envelope for every device of the deliverable set, no more
and no fewer. Anything else is `409 stale_device_list` and nothing is stored. The client procedure is: fetch the
bundle again, verify it, create or reuse sessions and encrypt again for exactly the devices it lists, and resend with
the bundle's `deviceList.version`. A 409 also happens when a device uploaded its first signed prekey, was removed or
a new list was published between the bundle fetch and the send.

**Empty set.** If the deliverable set is empty (for example sending to yourself from your only device) and
`messages` is `[]`, the send is a `204` no-op and nothing is stored. With an empty set and a non-empty `messages`, or
the reverse, the answer is `409 stale_device_list`.

**Envelopes.** `envelope` is unpadded canonical base64url that decodes to 73 to 65 536 bytes
(`LIMITS.minEnvelopeBytes`, `maxEnvelopeBytes`); at most 64 messages (`LIMITS.maxMessagesPerSend`, the device limit);
the same `deviceId` twice is `400 invalid_request`, as is an envelope outside the size window or a body that fails
the schema (unknown fields, wrong types). The body limit is 6 291 456 bytes, the same constant as `PUT /v1/backup`;
over it is `413 too_large`. A `deviceId` is an integer in 0 … 2^32−1; one that is not in the deliverable set is
`409 stale_device_list`.

**Storage.** One transaction inserts every envelope or none (all-or-nothing). `expires_at` is the injected clock plus
30 days (2 592 000 000 ms). The transaction locks the deliverable device rows `FOR UPDATE` in id order in the same
statement that selects them, then re-reads the account's list version in a new statement; a device removal, a
device-list update or a signed-prekey change either committed before that read, in which case the send sees it, or
waits for the send. The send takes no lock on the account row, so a stream of sends cannot starve the recipient's own
writes. Because concurrent sends to one device take turns on its row, the queue bound below is checked and filled
exactly, and one device's envelope ids commit in id order (§9.5 relies on that). A foreign-key violation, which the
locks should make impossible, is `409 stale_device_list`, never a `500`. Id order only prevents deadlocks if every
writer that locks several device rows takes them in id order, so the device-list update, the recovery reset and the
account deletion do too. A deadlock the database still detects (`40P01`) rolls the send back and is also
`409 stale_device_list`: the client fetches the list again and retries.

**Queue bound.** If any target device already holds `ORBIT_QUEUE_MAX_PER_DEVICE` envelopes (default 5 000; expired
rows that the sweeper has not yet deleted still count), the whole send is `429 queue_full`, nothing is stored, and no
`Retry-After` is sent: the queue empties when the device acknowledges.

**Notification.** After the transaction commits, `notifier.notify(accountId, deviceId)` is called for each device. A
notifier that throws cannot undo the send; the failure is logged (§9.9) and the answer is still `204`. A `204`
means the envelopes are in Postgres, not that any device has read them.

**Limits** (§9.7). The 120 a minute per sender account limit runs first, for every request that reaches the handler;
requests rejected by schema validation or the body limit never reach it. The 50 distinct recipients an hour limit
(key: sender account id plus the digest of the lowercased name) is applied at each point where the outcome is not an
empty no-op: an invalid name, an unknown recipient, a stale version, a stale or mismatching set, `queue_full` and a
successful send all count the recipient and can answer `429 rate_limited` instead. Not counted against the
recipient limit: an empty no-op, and `400` for an envelope size or a duplicate `deviceId` with a valid name (those
are rejected before the recipient is looked up). A request refused by the recipient limit records no new recipient (the 120 a minute counter has already counted it). Because every send is
authenticated until plan 07, these two limits are what stand in for the first-contact rate limit of the parent spec
(§5.6).

**Duplicates.** There are no idempotency keys. A send whose answer was lost and that is retried can store a second
copy of an envelope; the Double Ratchet rejects it at the receiver (`duplicate_message`, §6).

### 9.4 Storage and expiry

`envelopes (id bigserial primary key, account_id, device_id, body bytea, expires_at bigint)`, with a foreign key
`(account_id, device_id)` to `devices` `ON DELETE CASCADE` and an index on `(account_id, device_id, id)`. Deleting a
device, recovery (which deletes every device) and deleting the account all remove the queue by cascade. An envelope
leaves the queue when its device acknowledges it (§9.5) or after 30 days: delivery skips rows with
`expires_at <= now`, and a sweeper deletes them once a minute (the same pattern as the pending-sign-up sweeper).
`id` is a counter of the database, so it is ordered per device but not a timestamp and not comparable across
databases.

### 9.5 WebSocket

`GET /v1/messages/ws` upgrades to a WebSocket. Frames are JSON text; bytes are unpadded base64url. A binary frame is a
protocol error.

**Connecting.** Browsers cannot set headers on a WebSocket and a token in the URL would reach logs, so the client's
first frame is `{"type":"auth","token":"<43-character session token>"}`. If it does not arrive within 5 000 ms
(`ORBIT_WS_AUTH_TIMEOUT_MS`), the socket closes with 4002. A socket that is not yet authenticated costs a slot: at
most 256 in total and 8 per IP prefix; beyond that the upgrade request gets `429 rate_limited` (`Retry-After` the
timeout in whole seconds, 5 by default) before the upgrade. A slot is taken when the request arrives and released when
the socket authenticates or when its TCP connection is gone, whichever is first. A socket that is closing but whose
peer has not completed the close handshake therefore still counts; the handshake is given 5 000 ms
(`WS_CLOSE_TIMEOUT_MS`) before the connection is destroyed.

**Frames.**

| Direction | Frame | Meaning |
|---|---|---|
| client → server | `{"type":"auth","token"}` | Must be first. A token that is malformed, unknown or of a deleted account closes with 4002, as does a first frame of type `auth` whose `token` is not a string. |
| server → client | `{"type":"ready"}` | Authentication succeeded and this socket is the device's one live socket. |
| server → client | `{"type":"envelope","id","envelope"}` | A queued envelope. `id` is the queue id (a positive integer), `envelope` the base64url bytes. |
| server → client | `{"type":"queue_empty"}` | The backlog is drained: every envelope that was queued has been sent on this connection. Sent once per connection; later arrivals follow as `envelope` frames without another `queue_empty`. |
| client → server | `{"type":"ack","ids":[…]}` | 1 to 100 (`LIMITS.maxAckIds`) integers of at least 1 (`Number.isSafeInteger`); deletes those envelopes. |

**Close codes.**

| Code | Name | When |
|---|---|---|
| 4000 | replaced | Another socket of the same device authenticated. The older socket is closed. |
| 4001 | revoked | The device was removed, the account's devices were reset by recovery, or the account was deleted (§9.6). |
| 4002 | unauthorized | No auth frame within the timeout, an unknown or malformed token, or a first auth frame without a string `token`. |
| 4003 | protocol | Invalid JSON or a JSON value that is not an object, a binary frame, an unknown `type`, any frame other than `ack` after `ready` (including a second `auth`), a first frame that is not `auth`, a second `auth` while the first is being checked, an `ack` with `ids` that is not an array of 1 to 100 safe integers of at least 1. |
| 4004 | slow consumer | The socket's outbound buffer stayed above 1 048 576 bytes for a whole ping interval (see back-pressure below). |
| 1009 | (protocol level) | A frame over 8 192 bytes (the `ws` library's `maxPayload`). The plugin's error handler then terminates the socket, so a client may see 1009 or 1006. |
| 1011 | internal error | A database error while authenticating, delivering or acknowledging. The socket closes and the envelopes are delivered again on reconnect. |
| 1006 | (no close frame) | Never sent by the server: it is what a client reports when the server terminated the connection. This happens when a ping goes unanswered, when a write to the socket fails, possibly on a frame over the size limit, and on server shutdown, which terminates every socket instead of asking it to close. |

Close reasons are fixed words (`replaced`, `revoked`, `unauthorized`, `protocol`, `slow_consumer`, `internal`) and
never depend on the client.

**Delivery.** After `ready` the server sends the device's queued envelopes in ascending `id` order, never more than
a window of unacknowledged ones (`ORBIT_WS_ACK_WINDOW`, default 100) on one connection. When the window is full the
server waits for acknowledgements and sends more as they free room. `queue_empty` follows the last backlog
envelope, or `ready` if there was none. The server reads the queue from Postgres with an `id > lastSentId` cursor;
this is correct because one device's ids commit in id order (§9.3). Envelopes whose `expires_at` has passed are not
sent.

**Acknowledgement.** An `ack` deletes the named envelopes of this device and frees window. It only counts for ids that
were sent on the current connection and are still unacknowledged. An id that is unknown, belongs to another device,
repeats an earlier ack, or has not been delivered on this connection is silently ignored: it deletes nothing and does
not close the socket. This includes an ack sent right after `ready` for an envelope that the new connection has not
yet re-sent: it is ignored, and the envelope will arrive again. Unacknowledged envelopes are sent again, in id order,
on the next connection. Clients must therefore deduplicate by `id` (and the ratchet rejects true duplicates), and
acknowledge again whatever arrives again. Acks may name ids in any order; if the delete fails the socket closes (1011).

**One socket per device.** A new authenticated socket for a device closes the older one with 4000.

**Keep-alive and back-pressure.** The server pings every 30 000 ms (`ORBIT_WS_PING_INTERVAL_MS`); a socket that has
not answered the previous ping when the next one is due is terminated, so a silent peer is gone within two intervals.
1 048 576 bytes is a high-water mark for the socket's outbound buffer, not a limit that closes: the server reads
envelopes in batches of at most 16 and checks `bufferedAmount` after each one it writes. Once it is above the mark the
server writes nothing more until everything written so far has been flushed to the network, then pumps again (once;
acknowledgements and notifications that arrive meanwhile are still read and applied, they just do not start a second
pump). So a client that reads and acknowledges, however large its backlog, is never closed for this. If the buffer has
not drained for one ping interval the socket is a slow consumer and closes with 4004. A buffer holds at most the mark
plus the one envelope that crossed it (the last envelope can overshoot). Once the server has started closing a socket,
frames from the client, an `ack` included, are dropped; the envelopes it named are delivered again on the next
connection. A socket that has also stopped answering pings is terminated by the ping rule first or soon after.

### 9.6 Revocation

After the transaction commits (never before), the routes tell the notifier to close sockets with 4001:
`DELETE /v1/devices/:id` closes that device's socket, and only if a row was deleted (a repeat of a removal closes
nothing); a completed `POST /v1/recovery/finish` closes every socket of the account (all belonged to devices that were
deleted); `DELETE /v1/account` closes every socket of the account. The last two always do so after their commit. The queues of the removed devices go by cascade (§9.4).

### 9.7 Limits

| Item | Value |
|---|---|
| Envelope size (decoded) | 73 to 65 536 bytes |
| Envelopes per send | at most 64, exactly one per deliverable device |
| Send body | 6 291 456 bytes, over it `413 too_large` |
| Envelope lifetime | 30 days (2 592 000 000 ms) from receipt on the server clock |
| Queue per device | 5 000 envelopes (`ORBIT_QUEUE_MAX_PER_DEVICE`), then `429 queue_full` |
| Bundle fetches | 60 an hour per caller account (`ORBIT_LIMIT_BUNDLES_PER_ACCOUNT_PER_HOUR`); 30 distinct target names an hour per caller account (`ORBIT_LIMIT_BUNDLE_TARGETS_PER_ACCOUNT_PER_HOUR`); 300 an hour per IP prefix (`ORBIT_LIMIT_BUNDLES_PER_IP_PER_HOUR`) |
| Sends | 120 a minute per sender account (`ORBIT_LIMIT_SENDS_PER_ACCOUNT_PER_MINUTE`); 50 distinct recipient names an hour per sender account (`ORBIT_LIMIT_SEND_RECIPIENTS_PER_ACCOUNT_PER_HOUR`); 20 distinct recipient names in 24 hours per sender account (`ORBIT_LIMIT_SEND_TARGETS_PER_ACCOUNT_PER_DAY`, plan 07, §8.7) |
| WebSocket unacknowledged window | 100 (`ORBIT_WS_ACK_WINDOW`, 1 to 1000) |
| WebSocket auth timeout | 5 000 ms (`ORBIT_WS_AUTH_TIMEOUT_MS`) |
| WebSocket ping interval | 30 000 ms (`ORBIT_WS_PING_INTERVAL_MS`) |
| Unauthenticated sockets | 256 in total, 8 per IP prefix; excess is `429 rate_limited` before the upgrade |
| Inbound frame | 8 192 bytes; 100 ids per `ack` |
| Outbound buffer | high-water mark 1 048 576 bytes: sending pauses above it; 4004 if it has not drained for one ping interval |
| Close handshake timeout | 5 000 ms (not configurable from the environment) |

The limiters are the same in-memory sliding-window counters as §8.7 (at most 10 000 keys each, with the eviction of
§8.9). A limiter that trips answers `429 rate_limited` with `Retry-After`.

### 9.8 Notifier interface

`apps/server/src/delivery.ts` defines the seam for a later multi-node setup; the context holds one `DeliveryNotifier`
(`ctx.notifier`, replaceable through `AppDeps`).

```ts
type CloseReason = 'replaced' | 'revoked';
interface DeliveryListener { notify(): void; close(reason: CloseReason): void }
interface DeliveryNotifier {
  register(accountId: string, deviceId: number, listener: DeliveryListener): () => void;
  notify(accountId: string, deviceId: number): void;
  close(accountId: string, deviceId: number, reason: 'revoked'): void;
  closeAccount(accountId: string, reason: 'revoked'): void;
}
```

- `register` makes the listener the only one for the device; an existing one is closed with `'replaced'`. It returns an
  unregister function, which does nothing if the listener has since been replaced.
- `notify` is a hint without payload: the listener re-reads the queue from Postgres, which is the single source of
  truth. A lost hint delays live delivery until the next notify, acknowledgement or connection; it never loses data.
- `close` and `closeAccount` close the matching listeners with `'revoked'`.
- Implementations must never throw. The in-process one swallows listener exceptions, so one bad socket cannot break a
  send or a revocation, and has no logger by design. The send route still guards `notify` and logs a failure (§9.3).

`InProcessNotifier` keeps a map of listeners in one process. Replacing it (for example with Postgres `LISTEN/NOTIFY`)
is the only change that several server nodes need in this layer.

### 9.9 Log policy

The log line per request is as in §8.1. Relay code adds only fixed messages with a short `code` field (a SQLSTATE or
Node or Fastify error code, or `null`): `delivery notification failed`, `envelope sweep failed`, `websocket error`
(warning level, mostly client-caused), `websocket authentication failed`, `websocket delivery failed`,
`websocket acknowledgement failed`. Logs never contain usernames, IP addresses, tokens, device or account ids,
envelopes or bodies, and close reasons are fixed words.

### 9.10 Known limitations (plan 03)

1. **Authenticated sends reveal the sender to the server; closed for contacts by plan 07.** A send to a contact whose
   profile key the sender holds goes to `POST /v1/sealed/messages/:username` (§8.2.1) with no credentials, and the
   server stores no sender and keys no limiter on one. Authenticated sends remain, by design, for a first contact (a
   recipient whose profile key the sender does not hold) and as the fallback when a sealed send is refused with
   `401 bad_delivery_token`; those reveal the sender to the server, which bounds them with the daily distinct-recipient
   limit (§8.7).
   **Network correlation is not closed.** The server still sees the client address and the timing of every request. A
   sync leg (the copy for the sender's own other devices: the text copy, `profile_key`, `contact_state` and
   `backup_key`) goes on the authenticated route, because the sealed route cannot know which device sends and so
   demands an envelope for every listed device. The server therefore sees an authenticated request from the sending
   device right after a sealed send, from the same address: it learns the account and the device, and can link the
   sealed send to them. Plan 07 adds no batching or jitter, and the server keeps no IP logs.
2. **A retried send can duplicate an envelope.** There are no idempotency keys; the ratchet rejects the copy.
3. **Bundle fetch tells an authenticated caller whether a username exists** (`200` or `404`), as does a send. Both
   are rate limited (§9.7), which bounds enumeration but does not prevent it.
4. **Prekey exhaustion is limited but not impossible.** Each fetch consumes one one-time prekey per device; a caller
   can drain a victim's stock at the bundle limits (60 fetches an hour), and a device with none left falls back to
   X3DH without a one-time key. Several accounts multiply the rate.
5. **One node only.** The notifier, the limiters and the unauthenticated-socket counters are in process, so several
   instances need a new notifier (§9.8) and do not share limits (§8.9, item 8).
6. **Envelope ids are per database and ordered, not timestamps.** They say nothing about when a message was sent and
   cannot be compared across servers.
7. **A device that never reconnects loses its envelopes after 30 days.** Expiry is not signalled to sender or
   recipient.
8. **Revocation racing authentication is closed by a second check, in one process.** A socket checks its token,
   registers with the notifier, checks the token again and only then sends `ready`; if the device is gone by then
   it closes with 4001. A revocation committing after the registration closes the socket through the notifier. The
   residual is the instant between a revocation's commit and its notifier call, as for every revocation (§9.6).
9. **Shutdown and ping timeouts terminate sockets without a close frame**; clients see 1006 and reconnect. An
   oversized frame also ends in 1009 or 1006 (§9.5).
10. **Expired envelopes count toward the queue bound until the sweeper deletes them** (at most a minute after expiry).
11. **A closing unauthenticated socket holds its slot until the TCP connection is gone**, up to the 5 000 ms close
    handshake timeout, so a burst of failed authentications can briefly exhaust the caps for that IP prefix (8) or
    for everyone (256).

### 9.11 Blobs (plan 09)

Photos travel as encrypted blobs the server stores without knowing what they are.

| Route | Auth | Body | Reply |
|---|---|---|---|
| `POST /v1/blobs` | device token | raw bytes, `Content-Type: application/octet-stream` | `200 { "id": "<22-char content id>" }` |
| `GET /v1/blobs/:id` | none | none | `200` raw bytes (`Content-Type: application/octet-stream`, `Cache-Control: no-store`), or `404 { "error": "not_found" }` |

- An upload without a valid token is `401 invalid_credentials`. An empty body, or any other content type, is
  `400 invalid_request`; a body over 10 485 760 bytes (`LIMITS.maxBlobBytes`) is `413 too_large`. The server picks the id
  (16 random bytes, unpadded base64url).
- `GET` takes no token and ignores an `Authorization` header: the id is the capability and the bytes are ciphertext. A
  malformed, unknown or expired id is the same `404`.
- A blob lives 30 days (2 592 000 000 ms, `LIMITS.blobTtlMs`) from upload on the server clock. A one-minute sweep deletes
  expired blobs from the store and then their rows; a blob the store fails to delete keeps its row and is retried.
- The `blobs` table holds `id`, `size` and `expires_at` only: no account and no address. The bytes live in the blob store
  (`ORBIT_BLOB_STORE`: `disk` under `ORBIT_BLOB_DIR`, or `s3`; every S3 call has a 30 s timeout and follows no redirect).
- Limits, each `429 rate_limited` with `Retry-After`: 60 uploads an hour per account
  (`ORBIT_LIMIT_BLOB_UPLOADS_PER_ACCOUNT_PER_HOUR`); 524 288 000 bytes a day per account
  (`ORBIT_LIMIT_BLOB_BYTES_PER_ACCOUNT_PER_DAY`, counted in whole MiB, rounded up per upload); 2 000 downloads an hour per
  IP prefix (`ORBIT_LIMIT_BLOB_DOWNLOADS_PER_IP_PER_HOUR`).
- A store failure is `500 internal`; only the error code is logged, never the id, bytes or store text.

## 10. Client behaviour (plan 04)

This section describes `packages/client-core` (`@orbit/client-core`) and `packages/protocol/src/content.ts`: what the
headless client puts inside the sealed-sender envelope of §4.9, and the rules it follows around the HTTP API (§8) and
the relay (§9). It states what the code does; the package README is the usage guide. Time comes from an injected
clock. All numbers are in `packages/client-core/src/constants.ts` (`TIMING`) and `CONTENT` in `content.ts`.

### 10.1 Inner content format

The plaintext of the ratchet message inside a sealed-sender envelope is a padded JSON record.

```
{"v":1,"id":<string>,"t":<integer>,"kind":"text","body":<string>,"syncTo":<string, optional>}
```

| Field | Rule |
|---|---|
| `v` | `1`. Any other value is not a version-1 content. |
| `id` | 16 random bytes as unpadded base64url: exactly 22 characters, the last one one of `A Q g w` (canonical encoding). The message id; it names the message in the sender's outbox and in the receiver's `seen` marker (§10.2). |
| `t` | The sender's message time in milliseconds, a non-negative safe integer. It is the sender's own `at` (§10.2). The receiver does not use it for ordering. |
| `kind` | `"text"`. No other kind exists yet. |
| `body` | 1 to 8 000 UTF-16 code units (`CONTENT.maxBodyUnits`), well formed: a lone surrogate is invalid. |
| `syncTo` | Optional. A normalised (lowercase) valid username. Present only on a sync copy to the sender's own other device, and names the conversation the message belongs to (§10.2). |

Fields are written in the order `v`, `id`, `t`, `kind`, `body`, `syncTo` and checked without coercion.

Three more kinds carry no message text (`packages/protocol/src/content.ts`); they have no `body` and no `syncTo`:

| `kind` | Fields | Meaning |
|---|---|---|
| `backup_key` | `key`: 32 bytes, unpadded base64url | An own device's new backup key (§10.7). Accepted only from an own listed device. |
| `profile_key` | `key`: 32 bytes, unpadded base64url | The sender's profile key (§10.10). From a contact it is stored on the contact record; from an own listed device it replaces the account's key (a rotation). |
| `contact_state` | `username` (normalised), `identityKey` (32 bytes, base64url), `state` (`trusted`, `blocked` or `deleted`), `verified` (boolean) | A decision about one contact for one identity key, for the sender's own other devices (§10.13). |

Three more kinds (plan 08) are listed in §10.17. None of the first three is shown as a message or conversation; a `profile_key` from a name in `request` state is stored but
does not accept the request.

**Padding.** The JSON text is encoded as UTF-8, then one `0x80` byte, then `0x00` bytes up to the next multiple of 256
bytes (`CONTENT.padBucket`). The shortest result that fits is always produced, so the encoded length is
`⌈(json + 1) / 256⌉ × 256`.

**Decoding.** `decodeContent` returns `null` (and never throws) unless: the length is a non-zero multiple of 256; after
removing trailing `0x00` bytes the last byte is `0x80`; the rest is strict UTF-8 holding a JSON object; `v` is `1`; and
every field above is valid. Fields it does not know are ignored. Two non-minimal forms are accepted: more padding
blocks than needed, and a UTF-8 byte-order mark before the JSON. `encodeContent` throws `RangeError` for an invalid
field.

**Unknown `v` or `kind`**, and any other content that does not decode, is reported to the app as `undecryptable` with
reason `unsupported`, and the envelope is acknowledged and dropped (§10.2). A newer client therefore cannot crash an
older one. The body of a text message is plain text; the client does no markup.

### 10.2 Receive and send atomicity

Everything that touches ratchet state or the stored records (send, receive, identity decisions, outbox bookkeeping)
runs one job at a time through a single serial queue. Sessions are changed on in-memory copies and written back
inside a `batch` (§10.8). Network requests of the outbox run outside the queue.

**Receive.** For each `envelope` frame the client opens the sealed-sender envelope, decrypts, decodes the content and
then writes, in **one `batch`**: the updated session record, the message, the `seen/<sender>/<id>` marker, the
deletion of the consumed one-time prekey, the contact record (first-seen pin, last message) and, when the job
replays a held envelope (§10.4), the deletion of that held record. Events (`message`, `identityChanged`,
`undecryptable`) fire only after the batch has resolved. An envelope id is acknowledged only after that, on the socket
it arrived on, so:

- A crash before the batch means no acknowledgement and a redelivery.
- A crash after the batch and before the acknowledgement means a redelivery. The ratchet rejects most replays
  (`duplicate_message`), and the `seen` marker catches a message id that was already shown; both are acknowledged
  without a second copy. A `seen` hit still writes the session and deletes the one-time prekey that the envelope used.
- A store failure acknowledges nothing for that envelope; the socket is dropped and the server redelivers after the
  reconnect.
- Unreadable envelopes (not openable, not decryptable, an invalid sender name, a bad sync copy) and unsupported
  content are acknowledged and dropped, with `undecryptable` (`unreadable` or `unsupported`). Nothing is written for
  them, so the ratchet and the one-time prekey stay as they were.

Acknowledgements are coalesced: the ids of a socket are sent in `ack` frames (at most 100 ids, `LIMITS.maxAckIds`) once
that socket's queued envelopes have all been processed, or when 100 ids have been collected. A crash inside such a
window can redeliver up to about 99 envelopes that are already stored; they come back as duplicates. Events are
**not** replayed after a crash between the batch and the acknowledgement: apps read history (`conversations()`,
`messages()`) at startup and treat events as notifications.

**Sessions.** A remote device's sessions are stored as `SessionRecord { current, previous }` with at most 2 previous
sessions. Encryption always uses `current`. A type-1 message is tried against `current` and then each previous
session; a type-2 message whose base key equals a retained session's base key (bytes 33 to 64 of the body, §4.5) is
decrypted with that session, and any other type-2 message starts a responder session from the stored prekeys. The
session that decrypts becomes `current` and the old current moves to the front of `previous` (the oldest beyond 2 is
dropped). This is how two devices that start a session with each other at the same moment still read each other's
messages.

**Own devices.** An envelope whose sender is the account's own username is accepted only from another device
(never this one), only if the session's remote identity key equals the account's identity key, and only with `syncTo`
naming another user. It is stored as an outgoing message (`direction: 'out'`, status `sent`) in the `syncTo`
conversation and does not touch that contact's pin. A `syncTo` on a message from anyone else is unsupported.

**Message time.** A stored message's `at` is `max(now, lastMessage.at + 1)` for its conversation, in both directions,
so messages stored within one clock tick keep their order. The sender uses the same rule for the `t` it sends. The
message key is `message/<conversation>/<at padded to 15 digits>-<id>`.

**Send.** `send()` validates the text locally (normalised username other than the account's own, 1 to 8 000 units,
well formed: `invalid_request` otherwise), then writes in **one `batch`** the message (`queued`), its outbox entry and
the contact's last message, and returns the id. Delivery is the outbox's job:

1. For every device that has no stored envelope yet, it encrypts on an in-memory copy of the session and writes, in
   **one `batch`**, the advanced sessions, the sealed envelopes (in the outbox entry) and the contact cache. Only
   then does it `POST /v1/messages/<username>`. A ratchet counter is therefore never used twice, whatever happens to
   the request.
2. Only a `204` counts as delivered: one `batch` marks the message `sent` and drops the stored envelopes. Any other
   `2xx` proves nothing and leaves the message queued (reason `server`).
3. After a lost reply, a timeout or any transient failure the entry stays and the retry sends the **same envelope
   bytes**. A second copy that reaches the recipient is rejected by their ratchet (§9.3 "Duplicates") and the message
   id is a second guard.
4. A new session is built from a fetched bundle (consuming one of the recipient's one-time prekeys); its first
   envelope is type 2 and is stored like any other, so a retry never builds a second session.

**Sync copies.** After the main leg is delivered, a second leg for the sender's own account is added (`syncTo` set,
target the own username). It encrypts for the account's other deliverable devices (the cached set minus this device,
learnt from `GET /v1/bundles/<own username>`). While no other device is known, each send first does one
`GET /v1/devices` (verified with the account's identity key) to find out whether one has appeared; if only this device
exists the leg is dropped without a bundle fetch. Sync legs of all entries are processed after the main legs of the
pass. A `404` or other `4xx` on a sync leg drops the leg; the message is already `sent`.

### 10.3 Recipients and verification

**What is cached** per contact (`contact/<username>`): the pinned identity key, its state (`trusted` or `changed`), the
new key while `changed`, the last verified device-list version, the deliverable device ids of the last bundle, the held
envelope counters and the last message. Bundle fetches are limited (60 an hour, 30 distinct users an hour, §9.7), so a
send uses the cached version and ids when every deliverable device already has a session. A bundle is fetched only
when the contact has no pin yet, the cached set is empty, a needed device has no session, or a send got `409`.

**What is verified** in every `GET /v1/bundles/<username>` answer before anything is used. The answer is checked for
shape first (a 32-byte canonical identity key, at most 64 devices, canonical base64url, one-time prekey ids of at
least 1), then:

1. The signed list names the requested username.
2. `verifyDeviceList(identityKey, list, minVersion)` (§4.12) under the identity key the answer carries: the signature
   verifies and the version is not below the cached one (`stale_device_list` from the crypto layer is reported as
   `bad_response`). When the key differs from the pin the minimum version is 0, because a new identity starts its own
   list at version 1.
3. The identity key matches the pin (§10.4). A different key is a `changed` verdict, but only if step 2 passed: a
   `changed` answer whose list does not verify is `bad_response`. Nothing else in a `changed` answer is trusted.
4. Every device in the bundle is in the verified list and appears once (a device the server added is `bad_response`),
   and `verifyPreKeyBundle` accepts the signed prekey signature of each. A listed device without published keys is
   simply absent; the bundle's devices are the deliverable set. A device without a one-time prekey starts a session
   without one.

Any failure is `bad_response`; the message stays queued (reason `server`) and nothing reaches the store. The own
account's key is the exception to pinning: a bundle for the own username under another identity key is `bad_response`,
never `changed`. Own-device lists read for `devices.*` and `login` are verified with the account's identity key in the
same way.

**`409 stale_device_list`.** The recipient's device set changed since the cached version. Within one delivery step the
client makes up to 3 attempts in total (`TIMING.staleRetries`, so at most 2 refetches): it refetches and verifies the
bundle, keeps the stored envelopes of devices that are still deliverable, drops those of devices that are not (their
counter simply goes unused), creates the missing ones in one batch and repeats the POST with the new version. After
the third refusal the message stays `queued` with reason `stale_device_list` and the usual backoff (§10.5).

### 10.4 Identity pinning

The first identity key seen for a username is pinned: from a verified bundle when the user starts the conversation, or
from the first message received when someone writes first. A message from a pinned contact must come from the pinned
key.

| Event | Effect |
|---|---|
| A bundle under another key (send path) | The contact becomes `changed` with the new key; `identityChanged` fires whenever the key on offer (`changedKey`) takes a new value; the message waits (`queued`, reason `identity_changed`, no timer). Nothing is sent to the new key. |
| An incoming message from another key | **Held**: its sealed envelope bytes are stored (`held/<username>/<n>`), nothing is decrypted into the store, the session and the one-time prekey it used are left untouched, the envelope is acknowledged, and `changedKey` becomes the envelope's key. `identityChanged` fires whenever `changedKey` takes a new value: on the change from `trusted` and again whenever an envelope under yet another key replaces the key on offer (the sender name is not authenticated, so anyone can claim it), never for another envelope under the key already on offer. At most 10 are held per contact (`TIMING.maxHeldPerContact`); further ones are acknowledged and dropped. A redelivery of an already held envelope does not use another slot. |
| `identity.accept(username, { expectedKey? })` | With `expectedKey` (the `newIdentityKey` the user confirmed), a `changedKey` that differs is `invalid_state` and nothing is written. One `batch` pins `changedKey` (the most recently seen new key), clears the cached device set, deletes every session with that user, drops the stored envelopes of its outbox entries (they are encrypted again) and lets queued messages go. Then each held envelope goes through the normal receive path in its own batch, oldest first; one under yet another key is held again (the contact is `changed` again and `identityChanged` fires). An accept interrupted before its replay finished is resumed at `start()`. Messages already `failed` stay so until `retry`. |
| `identity.reject(username)` | One `batch` deletes the held envelopes and turns every queued message to that user into `failed` (reason `identity_changed`). The outbox entries stay, so `retry` after a later `accept` sends them. The contact stays `changed`: new sends wait and new envelopes from the new key are held again. |

`accept` and `reject` need a `changed` contact (`invalid_state` otherwise); `accept` also resumes a replay that an
earlier accept left open (on a `trusted` contact that still has held envelopes; `expectedKey`, if given, must then be
the pinned key). `identity.status` is a local read; its `newIdentityKey` is `changedKey`. Apps should pass the
`newIdentityKey` they showed the user as `expectedKey`; without it, `accept` pins whatever key is on offer when it runs.

**The stranger limitation, closed by the request check (§10.11).** The sender name inside a sealed envelope is not
authenticated (§7). A first message from a username with no record is therefore not pinned at once: the client checks
the claimed name against the server's signed record (`GET /v1/identity/:username`, §8.2.1) and keeps the message as a
request until the user decides. The first bundle of a contact the user starts is still pinned as served, which a
hostile server could abuse on first contact; safety codes (§10.12) close that gap for contacts the user verifies.

On the server as it stands, no route changes an identity key, so an honest server never produces a change. The feature
protects against a hostile server, a forged claim and an identity reset (a later plan; recovery R2 keeps the same identity). It is stricter than the
parent design, which blocks only verified contacts. A verified contact whose key changes is no longer verified once the new key is accepted (§10.12).

### 10.5 Outbox states and timings

A message is `queued`, `sent` or `failed`. `queued` messages carry a `reason` and are retried by a timer or by the
user; `failed` messages wait for `retry` or `discard`. A `sent` event (`id`, `conversation`, `status`, `reason`) fires
on every change of status **or** reason, including a queued message whose reason changes; it does not fire again for an
unchanged reason. `discard` emits nothing.

| Outcome | Message | Reason | Wait before the next attempt |
|---|---|---|---|
| `204` | `sent` (a sync leg follows) | none | attempts reset to 0 |
| Network failure, timeout, a failed token read in the send request | `queued` | `network` | 5 s, doubling per failed attempt, at most 5 min (`outboxRetryBaseMs`, `outboxRetryMaxMs`) |
| `5xx`, a `2xx` other than `204`, a bad or unverifiable bundle, a damaged session | `queued` | `server` | same backoff |
| `503 busy` | `queued` | `busy` | same backoff |
| `429 rate_limited` | `queued` | `rate_limited` | at least `Retry-After` (1 s if absent), and the whole loop pauses for it (in memory); `rateLimited` fires |
| `429 queue_full` | `queued` | `queue_full` | at least 60 s (`queueFullMinWaitMs`) |
| `409 stale_device_list` on the third attempt (§10.3) | `queued` | `stale_device_list` | same backoff |
| A recipient with no deliverable device | `queued` | `no_devices` | same backoff |
| The contact is `changed` (§10.4) | `queued` | `identity_changed` | none; waits for the user |
| `404` (`not_found`) | `failed` | `unknown_recipient` | waits for `retry` |
| Any other `4xx` | `failed` | `rejected` | waits for `retry` |
| `identity.reject` | `failed` | `identity_changed` | waits for `retry` |
| `401` | unchanged | | the loop stops; the client signs out (§10.6) |

Rules:

- Entries are delivered in `at` order and an entry never overtakes an earlier **queued** one to the same recipient.
  A `failed` message holds nothing back, so a message that is retried manually arrives after later messages to the
  same recipient.
- `retry(id)` puts a `failed` message back to `queued` (backoff reset, `sent` event) and delivers at once, unless a
  `429` pause is still running. `discard(id)` deletes a `queued` or `failed` message with its entry and envelopes; it
  cannot recall a POST already in flight. Both reject with `invalid_state` for a `sent` or unknown id.
- When the connection reaches `ready` (§10.6), entries delayed by reason `network` become due at once; their attempt
  counts stay, so the backoff keeps growing if they fail again. Other delays stand.
- A `429` on a bundle or device-list `GET` pauses the whole loop too, not only the entry it belongs to.
- A transient failure of a `GET` (bundle, own devices) is handled like the matching POST outcome. A store failure
  while reading or recording an outcome leaves the entry as it was and the loop looks again after 5 s; one thrown
  while preparing an entry's envelopes makes it `queued` with reason `server`.
- There is no automatic expiry: a `queued` message stays until it succeeds, fails or is discarded.
- A refusal of a sync leg (`404`, other `4xx`) drops that leg; a transient failure delays the entry as above while the
  message stays `sent`.

### 10.6 Connection and close codes

`start()` finishes open login steps (§10.7), runs the prekey upkeep (§10.7), replays an interrupted `identity.accept`,
starts the outbox and then connects. It rejects with `not_signed_in` without an account and with the server's code when
a setup step is refused. A `network`, `rate_limited`, `busy`, `internal` or `stale_device_list` failure is not a
refusal: it is swallowed and the step is retried at the next connection (`rate_limited` also emits `rateLimited`). `stop()` is
idempotent: it acknowledges what is already safe, closes the socket with 1000, cancels every timer and waits for the
queue work in progress.

The client opens `GET /v1/messages/ws`, sends `{"type":"auth","token"}` when the socket opens (the transport's
`connect` takes no token), and expects `ready` within 10 s of the attempt (`readyTimeoutMs`), else it closes and
reconnects. It accepts only the three server frames of §9.5 in exactly their shape; any other frame, a frame over
1 048 576 characters, or an envelope before `ready` is ignored. A repeated envelope id on one socket is ignored.
`queue_empty` flushes the acknowledgements and schedules the upkeep once for that connection. From `ready` on, the
upkeep also runs every 6 hours (`upkeepIntervalMs`) while that socket stays up; the timer goes with the socket and is
cancelled by `stop()`.

| Close | Handling |
|---|---|
| 4000 replaced | Stop, no reconnect, emit `replaced`. A later `start()` connects again. |
| 4001 revoked | Stop, no reconnect, forget the session locally (§10.7), emit `signedOut`. |
| 4002 unauthorized | State `offline`, reconnect with backoff, and send one authenticated request (`GET /v1/keys/count`): the server also answers 4002 to an auth frame that came too late, which says nothing about the token. Only a `401` to that request signs out, as below. |
| 4003, 4004, 1006, 1009, 1011, any other code, a failed connect, a missing `ready` | State `offline`, reconnect with backoff. |

A `401` to any request that carries the token is treated like 4001: `signedOut`, once per revoked token. A `401` that a
login or logout in progress meets belongs to that call and is not a revocation; a 4001 during such a call
still stops the run (§10.9, item 16).

**Reconnect backoff:** 1, 2, 4, 8, 16, then 30 s (`reconnectBaseMs`, `reconnectMaxMs`), each multiplied by a random
factor from 1 to 1.2. The count resets after a connection that stayed `ready` for at least 10 s
(`stableConnectionMs`) and at `start()`. The outbox also retries on its own timer while the socket is down. The
`connection` event reports `connecting`, `online` (at `ready`) and `offline`.

### 10.7 Account lifecycle and prekey upkeep

**Sign-up** takes two calls because the authenticator code comes between them. `signUpBegin` refuses with
`invalid_state` while any account record exists (signed in or out; `logout({ wipe: true })` first). It generates the
salt, the recovery code and the identity key pair, derives the password and recovery keys, encrypts the backup
(`{v:1, identityPrivateKey}`) with the backup key, solves the proof of work (a challenge above 32 bits is
`bad_response`), posts `/v1/accounts`, and stores `pending-signup` (username, salt, identity private key, the already
encrypted backup). The recovery code is returned once and never stored; the password is never stored, so
`signUpConfirm` asks for it again. `signUpConfirm` posts `/v1/accounts/confirm` with the signed prekey id 1, 100
one-time prekeys (ids 1 to 100), the signed device list `[1]` at version 1 and the backup, requires device id 1 in
the answer, and stores the account and the keys in one batch. A reload between the two steps resumes; calling
`signUpBegin` again with the pending record present replaces it (the server expires the old pending account). If the
reply to `/v1/accounts` is lost nothing is stored and the name stays held until the pending sign-up expires (§8.9,
item 9).

**Login on a device that holds the identity.** The identity private key is not on the server, so `login` works only
if the store already holds this account's identity (a signed-out account of that username, or a pending sign-up);
otherwise (a brand-new device) it signs in without the identity, see "Login without the identity" below. Steps: `POST /v1/auth/salt`,
`POST /v1/login`; a fresh signed prekey and 100 one-time prekeys for the new device id are stored with the account
(`setup: 'keys'`); then `completeSetup` (1) uploads them (`PUT /v1/keys`, at most 100 one-time prekeys per request;
`duplicate_prekey` for a chunk already uploaded is ignored), then (2) reads `GET /v1/devices`, verifies the list with the
identity key, and publishes a list at the next version that names this device and drops a leftover device id
(`PUT /v1/device-list`, up to 3 attempts on `stale_device_list`), then (3) deletes the leftover device, and only then
marks the setup complete. An open step is finished at the next `start()`. Logging in with a pending sign-up whose
confirm reply was lost works the same way, after the server's list is verified under the pending identity (otherwise
the new device is deleted again); it removes device 1, which was created but whose token was lost. A device holding
the identity key may add itself to the list; that is the trust that linking transfers (below).

**Logout** `logout({ wipe? }): Promise<{ server: boolean }>`: stops the client, then publishes the list without this device (skipped when it is the
only device: the list stays as it is, §8.9), then `DELETE /v1/devices/<own id>`, then cleans locally. A failure of
either call does not stop the local logout; without `wipe` the old device id is remembered as `leftoverDeviceId` and
removed at the next login. There is a single slot: a second failed logout before a login replaces it. A `401` during logout counts as
already revoked. Local cleanup (also what 4001, 4002 and `401` do) removes the token, the device id, every `session/`,
`prekey/` and `held/` record and the stored envelopes of queued messages (they belong to the old device's sessions and
are encrypted again after the next login), and keeps the identity, contacts, messages, `seen` markers and the outbox.
`wipe: true` deletes every key of the store instead, after the server calls and without recording a leftover: if the
list publish or the `DELETE` failed (for example offline), the device row and its token stay live on the server, nothing
remembers them, and the device keeps counting toward the 64-device limit. The result tells the caller whether that
happened: `server` is `true` when the device is gone on the server (the `DELETE` succeeded or met `401`) and any list
publish it needed succeeded or met `401`, and `false` when either call failed for another reason (offline, `5xx`, a
refused list); the local sign-out or wipe happens in both cases, and a caller that ignores the result is unaffected.
A device with nothing to remove (already signed out) reports `true`. A signed-out device whose `DELETE` failed is
removed by the next login (`leftoverDeviceId`) or, if unlisted, by the server's sweep (60 minutes, §8.8).

**Login without the identity** (a new browser, plan 06). With an empty store (or none of this username), `login` runs
the salt and login calls as usual, stores only an `awaiting-identity` record (username, device id, token) and signs
the client in as `awaiting_identity`: no keys are generated, no list is published and no device is claimed in the
list (the server's sweep removes the unlisted device 60 minutes after creation, §8.8). In this state `start()` and a
second `login` are `invalid_state`; only `link.*`, `account.restore`, `logout` and `status` work. `logout` removes the
device (a failed `DELETE` is not retried and reports `server: false`) and empties the store. `restore` and `link`
turn the record into a full account (below); a `401` on any request there ends the awaiting state (the web client then says the browser was not linked in time, not that another device signed it out).

**Linking** (spec §5.2). *New device:* `link.request()` makes an X25519 pair and a link code of 12 characters of the
recovery alphabet (shown `XXXX-XXXX-XXXX`), posts the public key with a MAC under the code (`/v1/link/requests`,
`Orbit_LinkRequest_v1`) and returns the code. The code and the private key stay in memory only (one `LinkSession` per
client); a second `request` replaces them, `cancel`, `logout` and a restart forget them. `link.poll()` reads
`/v1/link/bundle` (`waiting` while there is none), opens the bundle (`Orbit_LinkBundle_v1`, at most 1 MiB), checks the
payload (`{v:1, username, identityPrivateKey, backupKey|null, ownListVersion, backupVersion, contacts}`, `backupVersion` being the approver's backup mark, a safe integer >= 0, which the new device stores in place of 0; the username must be this
account's, the identity key must verify the server's list) and, only then, stores the account and contacts in one
batch and finishes setup (prekeys, own list). Up to the batch, a failure leaves the awaiting record as it was:
`bad_response` for a bundle, payload or list that does not check, a server code or `network` from the calls it
makes, and `invalid_state` when a `cancel` or a newer `request` raced the poll. A failure of the setup that follows
the batch (`completeSetup`) leaves the stored account, and `start()` resumes it. A request lives 10 minutes and the
poll cannot tell an expired one from a waiting one, so a screen that shows the code asks for a fresh one before then
(the web client at nine tenths of the lifetime); a browser that nobody approves is swept after 60 minutes. *Approver:* `devices.approveLink(code)` lists `GET /v1/link/requests` (at most 5 open requests, 10 minutes each),
keeps the single request whose MAC matches the code for this account, device id and public key (none or several are
`link_not_found`), requires a completed setup (`invalid_state` otherwise), and posts the sealed identity, backup key and trusted pins to it. It publishes no list: the new
device adds itself, as any device holding the identity key may.

**Restore with the recovery code (R1).** `account.restore({ recoveryCode })` in the awaiting state fetches the backup,
opens it with the key the code derives (`invalid_recovery_code` if it does not open), checks the plaintext, verifies the
server's device list under the restored identity key against the own-list mark in the backup, stores the account (with
`backupKey`), the pinned contacts and the marks in one batch and finishes setup as a login does. Nothing is stored
before the backup and the list have verified.

**Recovery with the recovery code (R2): password or authenticator lost.** `account.recoverBegin({ username, recoveryCode })`
(an empty store or a signed-out account of that username) posts `/v1/recovery/start`, opens the returned backup with the
code's key (`invalid_credentials` from the server and a box that does not open are both `invalid_recovery_code`), checks
that its identity matches a stored one and keeps the result in memory only; it returns a fresh authenticator secret.
`account.recoverFinish({ password, code })` makes the new salt and password key, new device keys and a signed list
`[nextDeviceId]` at the server's version plus one (if that is not above the larger of the backup's and the stored own-list mark, the
call is `bad_response` before anything is posted), and posts
`/v1/recovery/finish`; the server resets the password and authenticator, signs every other device out and returns a
token for the new device. The store is written only after that reply verifies. From the post on the server may have
consumed the authenticator code, so any failure other than `invalid_credentials` (a mistyped code) ends the begun
recovery and the next attempt starts at `recoverBegin`. Neither call needs the old password; the recovery code is never
stored.

**Backup upkeep (v2, extended by v3 in §10.15).** The backup plaintext is `{v:2, identityPrivateKey, contacts:[{username, identityKey, updatedAt}],
ownListVersion, seq}` inside the unchanged box (§7); `{v:1}` still decodes (to no contacts, mark 0 and no `seq`).
`seq` is required and equals the version the server stores the box under (the base version + 1: 1 at sign-up). The
box is sealed under a fixed associated datum, so the version label of `GET /v1/backup` is the server's word; `seq`
is inside the seal. Every read (upload, restore, `enableBackup`, new recovery code, R2 start, `checkBackup`)
requires `seq` to equal the label and not to be below the stored `backupVersion`, else `bad_response`; a v2 box
without `seq` is malformed (`bad_response`), and a v1 box, which has none, is accepted (trust once, as item 21).
A hostile server therefore cannot serve an old box under a current label to make a device merge without newer
contacts and upload the result. A device that holds the `backupKey` marks the
backup dirty (`backupDirty`) when a pin or the own-list mark changes, in the same batch as the change, and uploads it
2000 ms later (`backupDebounceMs`) while the client runs; `start()` flushes what is pending. An upload reads the server's
backup, opens it with the stored key, merges, and `PUT`s with the version read as base (`version_conflict` re-reads, 3
attempts). **Merge:** this device's pinned contact wins; a pin only the backup has is added; a contact without a pin
counts as absent; the own-list mark is the maximum; a pin is never chosen by timestamp. A merge also raises the own-list mark to the backup's when that is higher. A box the stored key does not open
sets `backupKeyOutdated` and uploads nothing (`backupState()` reports `off`/`key_outdated`); that flag is otherwise
only learnt by an upload attempt, so `account.checkBackup()` reads the backup, tries the stored key (with the same
`seq` checks) and sets or clears the flag, falling back to the stored state when the server cannot be reached (Settings
calls it on mount); `enableBackup({ recoveryCode })`
checks a code against the current backup, stores its key and marks the backup dirty. A backup older than `backupVersion`
(the high-water mark) is `bad_response`, and so is an R2 start below the mark of a signed-out local account.

**New recovery code.** `account.newRecoveryCode({ password })` (signed in) reads the backup, merges it with this
device's contacts, re-keys it under a new recovery code and `PUT`s `/v1/recovery` with the current password key and the new
recovery verifier (a wrong password is `invalid_credentials`; `version_conflict` re-reads, 3 attempts). The new code is
returned once and not stored; the new backup key is stored in the same batch as an outbox entry of kind `backup_key` that
sends it to the account's other devices as a sealed own-device message. A receiver accepts it only from a device holding
the account identity key (`drop`: `unsupported` from a contact, `unreadable` from another key), never shows it as a
message, and replaces its `backupKey`. The sending device must also be on the own list the receiver reads (verified
with the account identity key); a device that holds the key but is not listed is dropped as `unsupported`. A device
whose `backupKeyOutdated` is set does not hand its key on when it approves a link (`backupKey: null`).

If this device's stored key no longer opens the server's backup when the code is replaced, the new backup is built from
this device's contacts alone: contacts held only in the old server copy are lost, and the other own devices merge
theirs back once they receive the new key. The web Settings says so before the password is asked.

**Device list operations** (the primitives linking builds on). Every list read is verified with the account's identity
key (`bad_response` otherwise).

- `devices.list()` returns the server's device rows (`self` marks this one) and the verified list.
- `devices.publishList(ids)` publishes 1 to 64 distinct ids at the server's version plus one (up to 3 attempts); an id
  that is not a device of the account is `unknown_device`. It can publish a list that does not name this device.
- `devices.remove(id)` removes another device: it republishes the list without it, then `DELETE`s the device (the
  server signs it out), then forgets the local sessions with it and the cached own device set. It is idempotent: an id
  that is neither listed nor a device resolves silently, so a mistyped id looks like success.

**Prekey upkeep** runs at `start()`, once per connection after `queue_empty`, and every 6 hours (`upkeepIntervalMs`)
while a connection stays up, so a client that stays connected for days still rotates and tops up. A failure is retried
at the next run (the next connection or the next 6-hour tick). A failed signed-prekey upload does not hold back the
one-time prekey top-up of the same run.

| Item | Rule |
|---|---|
| Initial one-time prekeys | 100 at sign-up and at each login (`initialOneTimePreKeys`). |
| Top-up | If `GET /v1/keys/count` reports fewer than 20 (`preKeyLowWater`), upload 80 more (`preKeyTopUp`); ids continue from the stored counter. |
| Signed prekey rotation | When the current one is more than 7 days old (`signedPreKeyRotateMs`): the new key, the retirement of the old (`retiredAt`) and the counters are stored in one batch before the upload. A failed upload is retried first at the next run. |
| Retired signed prekey | The private key is kept until 31 days after `retiredAt` (`retiredSignedPreKeyKeepMs`), because envelopes wait up to 30 days (§9.4); a key is therefore usable for decryption for at least about 38 days after its creation (it is retired when the upkeep next runs after it passes 7 days: within 6 hours while connected, otherwise at the next `start()` or connection). |
| `seen` markers | Pruned after 30 days (`seenTtlMs`), by a scan at most once an hour of clock time during a receive. |

New private keys and counters are always stored before they are uploaded, so a failed upload loses no key.

### 10.8 Storage requirements

The client keeps all state in a `Store`: a string key-value store with `get`, `list(prefix)` (ascending key order)
and `batch(ops)` of `put` and `del`. `batch` must be **atomic and durable when it resolves**: after a crash every
operation is visible or none is. The client's guarantees in §10.2 depend on it. Values are JSON; binary fields are
unpadded base64url. Keys use fixed-width decimal numbers so that key order equals numeric order.

The store holds the identity private key, the access token, session and prekey private keys and the message texts in
the clear. **Adapters must encrypt at rest** (web: a non-extractable WebCrypto key over IndexedDB; mobile: SQLCipher
with the key in the platform keystore). Key names contain usernames, so they are sensitive too. `MemoryStore` is for
tests and examples only.

| Key | Holds |
|---|---|
| `account` | Username, device id, token, identity private key, setup step, next prekey ids, signed-prekey upload state, `leftoverDeviceId`, and: `backupVersion` (the backup high-water mark: the highest version read or written), `backupKey` (optional: 32 bytes under which the backup is sealed), `ownListVersion` (optional: the own-list high-water mark), `backupDirty` (optional: something the backup carries changed since the last upload), `backupKeyOutdated` (optional: the stored key no longer opens the server's backup), and the plan 07 fields `profileKey` (the account's profile key), `deliveryTokenRegistered`, `rotationPending` and `profileKeyShared` (§10.10). |
| `awaiting-identity` | Username, device id and token of a device signed in without the identity; exists only while no `account` record does. Never holds the link code or the link private key (memory only). |
| `pending-signup` | Username, salt, identity private key, encrypted backup and the `backupKey` of an unconfirmed sign-up. |
| `prekey/signed/<id>`, `prekey/otp/<id>` | Signed prekeys (current and retired, with `retiredAt`) and unspent one-time prekeys, with their private keys. |
| `contact/<username>` | The pin, state (`trusted`, `changed`, `request` or `blocked`), cached list version and device ids, held counters, last message, `updatedAt` (when the pin or state last changed; absent reads as 0) (§10.3, §10.4), and from plan 07 the contact's `profileKey`, `profileKeySent`, `requestCount`, `verified` and `verifiedKey` (§10.10 to §10.12). A `blocked` record holds the pin only. |
| `session/<username>/<device id>` | A `SessionRecord` (§10.2). |
| `message/<conversation>/<at>-<id>` | The message: text, direction, status, reason. |
| `seen/<sender>/<id>` | Receive-side dedup marker with its time. |
| `outbox/<at>-<id>` | The entry: legs, stored envelopes, attempts, next attempt, reason, and `kind` (`text`, the default, `backup_key`: the delivery of the backup key to the own other devices, which has no message and does not hold the key: it is read from the account record when sent; `profile_key`, likewise read from the account record; or `contact_state`, which holds the decision it carries: it has no secret). The route of a leg (sealed or authenticated) is decided at send time and not stored. |
| `held/<username>/<n>` | A held sealed envelope (§10.4). |

A record that does not parse, or a session that does not deserialize, is `invalid_state`; error values never carry
stored content.

### 10.9 Known limitations (plan 04)

1. **A stranger's claimed username is not verified.** Closed by plan 07: a first message from an unknown name is checked
   against the server's signed record and held as a request (§10.11).
2. **Identity change is exercised only by tests and a hostile server**, because the honest server never changes an
   identity key (§10.4) and no flow of plan 06 replaces it: recovery R2 keeps the same identity.
3. **A brand-new device joins by linking or by the recovery code** (§10.7). Closed. Linking needs an approving device
   online within 10 minutes.
4. **The key on offer is last-wins.** While a contact is `changed`, an envelope under yet another key replaces
   `changedKey` (reported by another `identityChanged`). `identity.accept` without `expectedKey` pins whatever key is on
   offer when it runs, so a forger who injects a newer key between `status()` and `accept()` changes what is pinned;
   with `expectedKey` that accept is refused (`invalid_state`) and the app asks the user again.
5. **Events are not replayed after a crash** between the receive batch and the acknowledgement (§10.2). Apps read
   history at startup.
6. **The `seen` TTL (30 days) is shorter than the window (at least about 38 days) in which a signed prekey can still decrypt a
   message** (§10.7). A stored envelope redelivered after its marker was pruned is caught only by the ratchet.
7. **A replayed old type-2 message whose id is in `seen` still writes its session**, which can make a stale session
   `current` (a hardening candidate). A damaged local session or prekey record makes every envelope that needs it fail
   with `invalid_state` permanently: the envelope is never acknowledged and the connection keeps dropping.
8. **Acknowledgements are coalesced**, so a crash can redeliver up to about 99 stored envelopes as duplicates.
9. **No automatic expiry of queued messages**; text only; one device-list version cached per contact; no history for
   new devices.
10. **A `429` on a bundle or device-list `GET` pauses the whole outbox loop**, not only the recipient's entries
    (§10.5). The pause is in memory; each entry's own delay is stored.
11. **`failed` messages do not block later ones**, so a manually retried message arrives after messages sent later.
    `discard` cannot recall a POST already in flight, and only a `204` counts as delivered (any other `2xx` keeps the
    message queued and sends it again).
12. **Accounts with no other known device pay one extra `GET /v1/devices` per send** to discover new own devices.
13. **`devices.remove` is idempotent**, so a mistyped id resolves silently. **The own-list high-water mark**
    (`ownListVersion`) rejects an own list older than any version this device or its backup has seen. It is narrowed,
    not closed: see 21.
14. **`logout({ wipe: true })` while the server is unreachable leaves a live device**, and now says so: the result is
    `{ server: false }`. The store is still emptied before any leftover is recorded, so the device row and its token
    stay valid on the server and are forgotten locally; the caller can tell the user, and the device counts toward the
    64-device limit until the owner removes it from another device.
15. **A lost `login` or `confirm` reply can leave a pending identity or an orphan device; both are now bounded.** A
    pending identity is recovered by `login` (§10.7). An orphan device from a lost `login` reply is never named in the
    device list, so the server's sweep removes it 60 minutes after creation (§8.9, §10.7); it counts toward the
    64-device limit until then. Only one `leftoverDeviceId` is remembered.
16. **A 4001 that arrives while a `login` or `logout` call is unsettled** stops the connection and ends the
    run without `signedOut` and without the local sign-out (the call owns the outcome). The stored token stays until
    the next request meets its `401`: a later `start()` runs again, is refused and then signs out.
17. **Padding is not enforced to be minimal** and a byte-order mark is accepted (§10.1). Both are harmless to security.
18. **`Transport.connect(handlers)` has no token argument**; the client sends the auth frame itself. An `OrbitError`'s
    `message` equals its `code`.
19. **`src/` is platform-neutral by rule**: the `platform-rules` test fails on `node:`, `Buffer`, `process.`, `console.`
    or `require(` in any source file. The IndexedDB and SQLite adapters are later plans.
20. **A hostile server is handled defensively.** Every reply is validated (`bad_response` otherwise), only a `204`
    counts as a delivered send, and garbage never reaches the store; `test/hostile-server.test.ts` drives each endpoint
    the client calls (challenge, account creation and confirmation, salt, login, devices, device list, key count,
    bundles and sends, and the backup, recovery and link calls of §10.7). Two bounds are enforced on replies: a backup
    (`getBackup`, `recoveryStart`) above `maxBackupBytes` (4 MiB) and a `linkRequests` list above 5 entries are
    `bad_response`.
21. **The own-list mark is trusted once when it is missing.** An account record without `ownListVersion` (made before
    plan 06; a link payload always carries a mark, and so does a v2 backup, but a v1 backup has none) accepts the first own list that verifies and records its
    version; a hostile server can pick that first list. The window is: an account record made before plan 06, or a
    restore or link from a payload or backup whose mark is 0 (a link payload always carries a mark, 0 allowed, and a v1
    backup decodes to 0); otherwise the record has a mark from the start. After it the mark only rises.
22. **`accountCall` suppresses unrelated `401` handling while a password or recovery call is in flight.** `login`,
    `logout`, `recoverBegin`, `recoverFinish` and `newRecoveryCode` own the outcome of any `401` they meet (a wrong
    password is `401 invalid_credentials`), so a real token revocation that arrives in the same moment is not acted on
    until the next request meets it.
23. **A lost `newRecoveryCode` reply leaves a code the user never saw.** The `PUT /v1/recovery` may have succeeded
    while its reply was lost: the old code no longer works and the new one was never shown. Running `newRecoveryCode`
    again makes a new code, so a retry always works.
24. **A failed `restore` or `recoverFinish` store write after a successful server step is not resumable.** `recoverFinish`
    holds its state in memory, so a crash after the server accepted the reset leaves the account recoverable only by
    running R2 again with the recovery code.

### 10.10 Profile keys and send routing (plan 07)

Each account has one **profile key**: 32 random bytes (`generateProfileKey`) kept in the account record. Its **delivery
token** is `deriveDeliveryToken(profileKey)`; the server holds only the token's hash (§8.2.1). Neither is ever logged,
put into an error or a URL, or kept anywhere but the account and contact records and the wire.

- **Generating and registering.** `start()` and every successful (re)connection run `ensureProfileKey` inside the
  queue (a pending rotation is finished first, §10.12): generate the key if there is none, register its token
  (`PUT /v1/account/delivery-token`) while `deliveryTokenRegistered` is not true (a failure leaves it false and the next
  start or connection tries again), then queue a `profile_key` to every `trusted` contact that was not sent one
  (`profileKeySent`). A key that had been shared before and is registered again (a restored device) is also queued as a
  `profile_key` for the account's other devices, so that they all end on the registered key.
  The key is held back until its token is registered (and while a rotation is pending): a chat begun or a request
  accepted before that does not mark `profileKeySent`, so the contact gets the key after the registration, and never
  holds a key whose token the server would refuse.
- **Who gets the key.** A `profile_key` entry goes to: the first message of a chat the user starts (queued just before
  the text, once per contact: `profileKeySent`); the sender of an accepted request; a contact whose changed key the
  user accepted (when it had been sent one before); every trusted contact after a rotation (§10.12); and every trusted
  contact not yet sent one at the next start or connection. A copy for the account's other devices goes with a
  rotation and with the registration of a key that had been shared.
- **Linking.** The link payload carries the approver's profile key when it is registered and no rotation is pending; the
  new device stores it without registering or sharing it again (`deliveryTokenRegistered` and `profileKeyShared` true).
  Two existing devices that upgrade at the same time may each register their own key; the last registration wins and
  the contacts that hold the other key fall back to the authenticated route once.
- **Routing.** A recipient whose profile key is held gets the sealed routes with their token
  (`GET /v1/sealed/bundles/:username`, `POST /v1/sealed/messages/:username`, no `Authorization`); any other recipient
  gets the authenticated routes. A `401 bad_delivery_token` on a sealed leg means the recipient rotated, blocked the
  sender or deleted the account: the client drops the contact's profile key (only after that answer, never after a
  network failure or another `401`) and the same entry goes out on the authenticated route. There is no loop: without
  a key every later send is authenticated until a new `profile_key` arrives. A sealed answer that is not
  `bad_delivery_token` never signs the client out.
- **Own-device sync legs** (the text copy, `profile_key`, `contact_state`, `backup_key`) always use the authenticated
  routes (§9.10 item 1).
- **Own-device `profile_key`.** It replaces the account's key only when it comes from a device in the verified own
  device list; the receiving device registers nothing.
- Sending to a name that is blocked here is `invalid_state`.

### 10.11 The request check and requests (plan 07)

An envelope that decrypts under a session with a name that has no contact record is a stranger's. Decryption writes
nothing until the whole receive batch is written, so a check that cannot finish leaves the store as it was.

1. **Check.** `GET /v1/identity/:claimed`; the list must verify under the key it carries and name the sending device
   id, and the key must be the session's remote identity key. A mismatch, an unlisted device or `404 not_found` makes
   the envelope **forged**: acknowledged and dropped, no event. Only `not_found` counts as forged on the lookup itself.
   A network failure, `429`, `5xx` or a malformed reply leaves the envelope **unacknowledged** (not stored, not
   shown). The rest of that claimed name's envelopes are skipped in this connection, and once the queue has drained
   the client forces one reconnection, so the check is retried at the next connection.
2. **Request.** On success one batch writes the contact in state `request` with the pin, the session and the message.
   A request holds at most 20 messages (`TIMING.maxRequestMessages`) and at most 50 requests that hold a message are
   open (`TIMING.maxOpenRequests`); further envelopes are acknowledged and dropped. A request that holds only a profile
   key is not shown and does not count; the request records are bounded by the same number as a whole, and the oldest
   one without a message (its sessions with it) makes room for a new stranger. `requests.list()` lists the requests
   that hold at least one message. Events: `requestReceived` for a new request, `requestChanged` when one is decided.
   A contact record with **no pin** (a chat started on another own device, or here before the first bundle) goes through
   the same check on its first envelope: forged, it is dropped; ok, the pin is taken and the list recorded, and the
   state is kept (`trusted`).
3. **A request seen under another key** is checked again: forged, it is dropped; ok, the request is replaced (the old
   messages go with it). A request never becomes `changed`.
4. **Decisions.** `requests.accept` makes the contact `trusted`, keeps the messages as a conversation, queues the
   profile key and a `contact_state`. Sending to a request accepts it first. `requests.delete` removes the record, its
   messages, held envelopes and seen markers and keeps the sessions: a later message from the same ratchet decrypts and
   is a new request. `contacts.block` deletes the sessions too (§10.12). A blocked name's envelopes are acknowledged
   and dropped without decrypting; a blocked name never creates a request.

### 10.12 Blocking, rotation and verification (plan 07)

- **Block** works on a request, a trusted or changed contact and on a name with no record. One batch keeps the pin only
  (`state: 'blocked'`), deletes the sessions, messages, held envelopes, seen markers and the queued sends to that name,
  queues a `contact_state`, and starts a **rotation** by writing a new profile key with `rotationPending` and
  `deliveryTokenRegistered: false` into the account record, so that no crash can leave a blocked name with the old
  token valid. `finishRotation` then registers the new token (the old one stops at once) and in one batch queues a
  `profile_key` to every trusted contact with a pin and one for the account's other devices, and clears the flag. A
  failed registration leaves the rotation pending for the next `start()`; until it succeeds the old token works.
  Contacts that have not received the new key get `401 bad_delivery_token` on a sealed send and fall back to the
  authenticated route (§10.10). `contacts.unblock` deletes the blocked record (`invalid_state` for any other state).
- **Safety codes.** `contacts.safetyCode(username)` returns the 60-digit number (the same on both sides), its 12 groups
  of 5, the QR payload from this side and the pinned `identityKey` it was computed for (public); `invalid_state` without a
  pin. The digits are not logged. `identity.status` reports `request` and `blocked` names as such (with the pin when
  there is one).
- **Verification.** `contacts.verify` / `unverify` need a `trusted` contact. `verify` takes the `expectedKey` of the code
  that was compared, and `invalid_state` when the pin is another key now. `verify` sets `verified` and
  `verifiedKey` to the pin; a contact counts as verified only while `verifiedKey` is the pin. Accepting a changed key
  clears the verification on every own device (the `contact_state` of the accept carries `verified: false`), and
  `identity.status` still says the contact had been verified (`wasVerified`).

### 10.13 Decision sync to the own devices (plan 07)

Accept, delete, block, unblock, verify, unverify and accepting a changed key queue one outbox entry of kind
`contact_state` for the account's other devices (a sync leg on the authenticated route). Its `at` is later than every
queued `contact_state`, so decisions reach the other devices in the order they were made. A receiving device accepts it
only from a device in the verified own device list and applies it when its `identityKey` is the local pin (or the new
key of a `changed` contact, for an accept) or there is no local record (then the record is created in that state, with
the pin) or the local record has no pin yet (then the pin is taken from the decision, the local history and counters stay,
and a block deletes them as a block does); a decision for another key changes nothing. A copy of a sent text to a name
that is blocked on the receiving device is acknowledged and dropped. It queues nothing in reply and never rotates the profile key (the
deciding device did, and shares the new key). The last decision to arrive wins.

### 10.14 Events (plan 07)

`requestReceived { username }` and `requestChanged { username }` (§10.11); `identityChanged` as before. No event
carries a key, a token or a safety number.

### 10.15 Backup v3 (plan 07)

The plaintext is `{v:3, identityPrivateKey, contacts, ownListVersion, seq, profileKey?}` inside the unchanged box. A
contact is `{username, identityKey, updatedAt, state?, verified?, verifiedKey?, profileKey?}`: `state` is `blocked`
for a blocked contact (which carries nothing but its pin) and absent for `trusted`; `verified` needs `verifiedKey`;
`profileKey` is the contact's key. `profileKey` at the top is the account's own key, left out while a rotation is
pending. Requests are never backed up; a `changed` contact is its old pin as `trusted`. v1 and v2 still decode, with the
new fields absent. The link payload's `contacts` have the same shape.

- **Merge** (upload of a running device): local wins, state, verification and profile key included. A contact only in
  the backup is added, except a `blocked` one (an unblock must not return with the next upload; blocks reach the other
  devices as `contact_state`). A local request counts as absent: the backup's entry for the same key replaces it, one
  for another key, or a blocked one, leaves it. The own profile key is this device's, else the backup's.
- **Restore** (R1, R2, link): contacts are `trusted` or `blocked` under their pins; `verified` is kept only when
  `verifiedKey` equals the pin the restore ends with; a blocked contact keeps the pin only. A restored own profile key
  is stored with `deliveryTokenRegistered = false`, so that `start()` registers it again (a restored or reset account
  has no token on the server), and `profileKeyShared = true`: the contacts hold the key already, so nothing is shared
  again, and the restored trusted contacts count as sent (`profileKeySent`). A link payload's key is registered and is
  stored as such.
- **Pending.** The backup is marked pending (and the debounced upload scheduled) by a change of what it carries: a pin,
  a state, a verification, a contact's or the own profile key, and a rotation finishing.

### 10.17 Read receipts, typing and privacy switches (plan 08)

Three content kinds ride in the same encrypted envelopes; none is a message and none is shown in history.

| `kind` | Fields | Meaning |
|---|---|---|
| `read` | `ids`: 1 to 100 content ids (22-char base64url); optional `conversation` (normalised name) | Without `conversation`: a receipt, the sender has read these messages of ours. With `conversation`: an own-device sync, "this conversation is read up to the named message". `t` is the time of the newest covered message. |
| `typing` | none | The sender is typing. Sent with `ephemeral: true` (§8.2), so the server keeps it 10 s (`LIMITS.ephemeralTtlMs`). |
| `settings` | `readReceipts`, `typing` (booleans) | The sender's two switches, for its own other devices only. |

- **Who counts.** A receipt or a typing signal is sent only to a `trusted` contact and accepted only from a `trusted`
  contact under its pin; one from a request, a blocked or an unpinned name is acknowledged and dropped. `settings` and
  the own-device `read` are accepted only from a listed own device holding the account identity.
- **Switches.** Both default to on and are carried by `settings` (last write wins) and by backup v4 (v1 to v3 restore
  with both on). With read receipts off none is sent and an incoming one is ignored (not stored, not shown); typing off
  is the same for typing. The own-device `read` sync is sent whatever the switch says.
- **Receipts** go through the outbox like a message (stored, retried, sealed when the contact's profile key is held). A
  receipt is never sent twice for a message and never covers one older than one already covered. A message marked
  `read` never goes back to `sent`, whatever the order of arrival.
- **Typing** never enters the outbox or history and is never retried. It is sent at most once per 5 000 ms per
  conversation, and only when a session with every listed device of the contact exists (no bundle fetch); otherwise
  nothing is sent. It goes sealed when the profile key is held (a `bad_delivery_token` is not retried) and
  authenticated otherwise, and is dropped on any failure. A receiver drops a signal whose content time is more than
  10 000 ms old; this check applies to `typing` only. The ratchet step of a signal that is lost is skipped over by the
  receiver like any lost message. The cost: each expired signal to a device that stays offline is one skipped ratchet key
  at the receiver, so more than `MAX_SKIP` (1 000) consecutive expired signals between two delivered envelopes (about
  83 minutes of typing with no text sent) makes the next text to that device fail with `too_many_skipped`, and the
  stored session grows by up to 2 000 skipped keys until then.

### 10.16 Known limitations (plan 07)

1. **Network correlation** (§9.10 item 1): a sealed send is followed by an authenticated sync leg from the same
   device and address.
2. **A stranger's first messages are authenticated sends** and show the sender to the server; the daily distinct
   recipient limit bounds them (§8.7). The request check relies on the same server: it shows that the claimed name
   holds the key that decrypted, not that the person is who they say (safety codes do).
3. **A blocked name can still send authenticated messages.** They are acknowledged and dropped without decrypting, so
   the sender learns nothing, but the server still stores and delivers them.
4. **A failed lookup holds a stranger's message** until the next connection (§10.11). The client forces one
   reconnection after the queue drains; an unreachable server keeps the message unacknowledged for up to 30 days
   (§9.4).
5. **Requests are not synced as such.** Each device builds its own list from the envelopes it receives; a decision on
   one device reaches the others as `contact_state`.
6. **Two devices that register a profile key at the same time** leave contacts holding the loser's key to fall back to
   the authenticated route once (§10.10).
7. **The backup upload of a running device does not carry a blocked name it does not hold.** A block that never
   reached a device by `contact_state` is dropped from the backup when that device uploads; a restore carries the
   blocks the backup holds.
