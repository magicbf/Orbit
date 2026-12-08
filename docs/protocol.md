# Orbit protocol reference (`@orbit/crypto` plan 01, HTTP API plan 02)

This is the reference for auditors and for the implementers of plans 02–05. Sections 1–7 describe the code in
`packages/crypto/src` as it is. Section 8 describes the HTTP layer of `apps/server` and `packages/protocol` (plan 02).
Where this document and the code disagree, the code wins and this document has a bug.

Contents: 1 Conventions · 2 Labels · 3 Constants · 4 Wire formats · 5 Public API · 6 Errors · 7 Known limitations ·
8 HTTP API (plan 02)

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
| Body limits | 64 KiB (65 536 bytes) by default. 6 MiB (6 291 456 bytes) for `PUT /v1/backup`, `PUT /v1/recovery` and `POST /v1/recovery/finish`, because a backup of up to 4 MiB (5 592 406 base64url characters) travels in them. Over the limit is `413 too_large`. |
| Client address | The socket address, or, when `ORBIT_TRUST_PROXY` is a hop count N (1 to 8), the `X-Forwarded-For` entry N hops from the right: the socket address and the N−1 rightmost entries are trusted proxies. N is the number of reverse proxies in front of the server that append to the header; the proxy nearest the client must overwrite or append. Entries further left are chosen by the client and never used. Limits use a prefix: the first three octets of an IPv4 address (an IPv4-mapped IPv6 address counts as IPv4), the first three 16-bit groups of an IPv6 address. |
| Time | Milliseconds since the epoch from the server clock. |
| CORS | Only the origins in `ORBIT_CORS_ORIGINS` (default none); methods `GET, POST, PUT, DELETE`; headers `Authorization, Content-Type`. |
| Logs | One line per request: `requestId`, method, route template, status, latency. Never an address, username, token, header, query string or body. |

### 8.2 Routes

18 routes. "Bearer" means a device token is required. Request and response types are the `@orbit/protocol` names.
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
| `POST /v1/recovery/start` | none | `{username, recoveryAuthKey}` | `200 {totp: {secret, otpauthUri}, backup, backupVersion, deviceListVersion}` | `invalid_credentials` (every failure alike), `rate_limited` |
| `POST /v1/recovery/finish` | none | `RecoveryFinishRequest` (`username`, `recoveryAuthKey`, `newSalt`, `newAuthKey`, `code`, `signedPreKey`, `oneTimePreKeys`, `signedDeviceList`, `backup`, `backupBaseVersion`) | `200 {token, deviceId}` | `invalid_credentials`, `bad_signature` 422, `stale_device_list` 409, `version_conflict` 409, `rate_limited`, `busy`; 6 MiB limit |
| `DELETE /v1/account` | Bearer | `{authKey, code}` | `204` | `invalid_credentials`, `rate_limited`, `busy` |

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

### 8.3 Error codes

Statuses are `ERROR_STATUS` in `packages/protocol/src/errors.ts`.

| Code | Status | Meaning |
|---|---|---|
| `invalid_request` | 400 | Body fails the schema, wrong length or encoding, malformed URL, unsupported media type. Also an unknown route, with status 404. |
| `invalid_credentials` | 401 | Any wrong or unknown username, password, code or recovery key. Also a missing or unknown token, or one revoked before its write took the account lock. |
| `invalid_pow` | 400 | Bad, forged, expired or already used challenge, or a wrong nonce. |
| `username_unavailable` | 409 | Taken, pending or retired. The three cases are indistinguishable. |
| `version_conflict` | 409 | Backup `baseVersion` (or `backupBaseVersion`) differs from the stored version. |
| `stale_device_list` | 409 | List version is not the stored version + 1. |
| `duplicate_prekey` | 409 | A one-time prekey id is already stored for the device. |
| `too_many_devices` | 409 | The account already has 64 device rows. |
| `unknown_device` | 422 | A listed device id is not a device of this account. |
| `bad_signature` | 422 | A prekey or device-list signature does not verify. |
| `too_large` | 413 | Body over the limit. |
| `rate_limited` | 429 | A limiter tripped. `Retry-After` is set. |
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
