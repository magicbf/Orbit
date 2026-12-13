import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { LIMITS, schemas } from '../src/index';

const ajv = new Ajv({ strict: true });
const b = (n: number, c = 'A') => c.repeat(n);

const salt = b(22);
const key = b(43);
const sig = b(86);

function createAccount(): Record<string, unknown> {
  return {
    username: 'alice_01',
    salt,
    authKey: key,
    recoveryAuthKey: key,
    identityKey: key,
    pow: { challenge: 'abc', nonce: 7 },
  };
}

describe('schemas.createAccount', () => {
  const validate = ajv.compile(schemas.createAccount);

  it('accepts a valid request', () => {
    expect(validate(createAccount())).toBe(true);
  });

  it('rejects an authKey of 42 characters', () => {
    expect(validate({ ...createAccount(), authKey: b(42) })).toBe(false);
  });

  it('rejects an authKey ending in =', () => {
    expect(validate({ ...createAccount(), authKey: b(42) + '=' })).toBe(false);
  });

  it('rejects an authKey containing +', () => {
    expect(validate({ ...createAccount(), authKey: b(42) + '+' })).toBe(false);
  });

  it('rejects an extra property', () => {
    expect(validate({ ...createAccount(), extra: 1 })).toBe(false);
  });

  it('rejects a missing pow', () => {
    const { pow: _pow, ...rest } = createAccount();
    expect(validate(rest)).toBe(false);
  });

  it('puts the username pattern on the wire', () => {
    expect(validate({ ...createAccount(), username: 'al' })).toBe(false);
    expect(validate({ ...createAccount(), username: 'al-ice' })).toBe(false);
  });
});

describe('schemas.login', () => {
  const validate = ajv.compile(schemas.login);
  const login = (code: unknown) => ({ username: 'Alice', authKey: key, code });

  it('accepts a six digit code with leading zeros', () => {
    expect(validate(login('007890'))).toBe(true);
  });

  it.each(['12345', '1234567', ' 123456', '١٢٣٤٥٦', 123456])('rejects code %j', (code) => {
    expect(validate(login(code))).toBe(false);
  });

  it('does not put the username pattern on the wire', () => {
    expect(validate({ username: 'not a valid name!', authKey: key, code: '123456' })).toBe(true);
    expect(validate({ username: 'a'.repeat(256), authKey: key, code: '123456' })).toBe(false);
  });
});

describe('schemas.putKeys', () => {
  const validate = ajv.compile(schemas.putKeys);
  const prekeys = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: i + 1, publicKey: key }));

  it('accepts an empty object', () => {
    expect(validate({})).toBe(true);
  });

  it('accepts 100 one-time prekeys and rejects 101', () => {
    expect(validate({ oneTimePreKeys: prekeys(100) })).toBe(true);
    expect(validate({ oneTimePreKeys: prekeys(101) })).toBe(false);
  });

  it('accepts a signed prekey with an 86 character signature', () => {
    expect(validate({ signedPreKey: { id: 1, publicKey: key, signature: sig } })).toBe(true);
    expect(validate({ signedPreKey: { id: 1, publicKey: key, signature: b(85) } })).toBe(false);
  });
});

describe('id bounds', () => {
  const putKeys = ajv.compile(schemas.putKeys);
  const putDeviceList = ajv.compile(schemas.putDeviceList);
  const oneTime = (id: number) => ({ oneTimePreKeys: [{ id, publicKey: key }] });
  const signed = (id: number) => ({ signedPreKey: { id, publicKey: key, signature: sig } });

  it.each([1, 4294967295])('accepts one-time prekey id %d', (id) => {
    expect(putKeys(oneTime(id))).toBe(true);
  });

  it.each([0, -1, 4294967296, 1e30])('rejects one-time prekey id %d', (id) => {
    expect(putKeys(oneTime(id))).toBe(false);
  });

  it.each([0, 4294967295])('accepts signed prekey id %d', (id) => {
    expect(putKeys(signed(id))).toBe(true);
  });

  it.each([-1, 4294967296, 1e30])('rejects signed prekey id %d', (id) => {
    expect(putKeys(signed(id))).toBe(false);
  });

  it('bounds deviceIds items to u32', () => {
    const list = (deviceIds: number[]) => ({ username: 'alice', version: 1, deviceIds, signature: sig });
    expect(putDeviceList(list([0, 4294967295]))).toBe(true);
    expect(putDeviceList(list([4294967296]))).toBe(false);
    expect(putDeviceList(list([-1]))).toBe(false);
  });
});

describe('other request schemas', () => {
  const deviceList = { username: 'alice', version: 1, deviceIds: [1, 2], signature: sig };
  const signedPreKey = { id: 1, publicKey: key, signature: sig };
  const oneTimePreKeys = [{ id: 2, publicKey: key }];

  it('compiles and accepts a valid sample for each', () => {
    const samples: Record<string, unknown> = {
      salt: { username: 'alice' },
      confirmAccount: {
        username: 'alice', authKey: key, code: '123456', signedPreKey, oneTimePreKeys,
        signedDeviceList: deviceList, backup: b(60),
      },
      putDeviceList: deviceList,
      putBackup: { backup: b(60), baseVersion: 0 },
      putPassword: { currentAuthKey: key, newSalt: salt, newAuthKey: key },
      putRecovery: { currentAuthKey: key, newRecoveryAuthKey: key, backup: b(60), baseVersion: 1 },
      recoveryStart: { username: 'alice', recoveryAuthKey: key },
      recoveryFinish: {
        username: 'alice', recoveryAuthKey: key, newSalt: salt, newAuthKey: key, code: '123456',
        signedPreKey, oneTimePreKeys, signedDeviceList: deviceList, backup: b(60), backupBaseVersion: 1,
      },
      deleteAccount: { authKey: key, code: '123456' },
    };
    for (const [name, sample] of Object.entries(samples)) {
      const validate = ajv.compile(schemas[name as keyof typeof schemas]);
      expect(validate(sample), name).toBe(true);
      expect(validate({ ...(sample as object), extra: 1 }), `${name} extra`).toBe(false);
    }
  });

  it('rejects a device list with more than 64 ids', () => {
    const validate = ajv.compile(schemas.putDeviceList);
    const ids = Array.from({ length: 65 }, (_, i) => i);
    expect(validate({ ...deviceList, deviceIds: ids })).toBe(false);
  });

  it('rejects a backup over the encoded maximum', () => {
    const validate = ajv.compile(schemas.putBackup);
    expect(validate({ backup: b(5592406), baseVersion: 0 })).toBe(true);
    expect(validate({ backup: b(5592407), baseVersion: 0 })).toBe(false);
  });
});

describe('schemas.putDeliveryToken', () => {
  const validate = ajv.compile(schemas.putDeliveryToken);

  it('accepts a 16-byte token and rejects 15 or 17 bytes', () => {
    expect(validate({ token: b(22) })).toBe(true);
    expect(validate({ token: b(20) })).toBe(false);
    expect(validate({ token: b(23) })).toBe(false);
  });

  it('rejects an extra property, a missing token and bad characters', () => {
    expect(validate({ token: b(22), extra: 1 })).toBe(false);
    expect(validate({})).toBe(false);
    expect(validate({ token: b(21) + '=' })).toBe(false);
  });
});

describe('schemas.sendMessages', () => {
  const validate = ajv.compile(schemas.sendMessages);
  const msg = (deviceId: unknown = 1, envelope: unknown = b(100)) => ({ deviceId, envelope });
  const request = (messages: unknown[]) => ({ deviceListVersion: 3, messages });
  const maxEncoded = Math.ceil((65536 * 4) / 3);

  it('accepts an empty messages array', () => {
    expect(validate(request([]))).toBe(true);
  });

  it('accepts 64 messages and rejects 65', () => {
    expect(validate(request(Array.from({ length: 64 }, (_, i) => msg(i))))).toBe(true);
    expect(validate(request(Array.from({ length: 65 }, (_, i) => msg(i))))).toBe(false);
  });

  it('accepts ephemeral true and rejects false or other values', () => {
    expect(validate({ ...request([]), ephemeral: true })).toBe(true);
    expect(validate({ ...request([]), ephemeral: false })).toBe(false);
    expect(validate({ ...request([]), ephemeral: 1 })).toBe(false);
  });

  it('rejects a missing deviceListVersion', () => {
    expect(validate({ messages: [] })).toBe(false);
  });

  it('rejects a negative or fractional deviceListVersion', () => {
    expect(validate({ deviceListVersion: -1, messages: [] })).toBe(false);
    expect(validate({ deviceListVersion: 1.5, messages: [] })).toBe(false);
  });

  it('rejects an extra field on the request and on a message', () => {
    expect(validate({ ...request([]), extra: 1 })).toBe(false);
    expect(validate(request([{ ...msg(), extra: 1 }]))).toBe(false);
  });

  it('accepts deviceId 0 and 2^32-1 and rejects 2^32', () => {
    expect(validate(request([msg(0), msg(4294967295)]))).toBe(true);
    expect(validate(request([msg(4294967296)]))).toBe(false);
  });

  it('rejects a negative or fractional deviceId', () => {
    expect(validate(request([msg(-1)]))).toBe(false);
    expect(validate(request([msg(1.5)]))).toBe(false);
  });

  it('rejects an envelope with = padding, + or /', () => {
    expect(validate(request([msg(1, b(98) + '==')]))).toBe(false);
    expect(validate(request([msg(1, b(99) + '+')]))).toBe(false);
    expect(validate(request([msg(1, b(99) + '/')]))).toBe(false);
  });

  it('rejects an envelope over the encoded maximum', () => {
    expect(validate(request([msg(1, b(maxEncoded))]))).toBe(true);
    expect(validate(request([msg(1, b(maxEncoded + 1))]))).toBe(false);
  });

  it('rejects a non-string envelope and a missing field', () => {
    expect(validate(request([msg(1, 5)]))).toBe(false);
    expect(validate(request([{ deviceId: 1 }]))).toBe(false);
    expect(validate(request([{ envelope: b(100) }]))).toBe(false);
  });
});

describe('schemas.postLinkRequest', () => {
  const validate = ajv.compile(schemas.postLinkRequest);

  it('accepts a 32-byte key and mac', () => {
    expect(validate({ publicKey: key, mac: key })).toBe(true);
  });

  it('rejects a 31-byte key or mac, an extra property and a missing field', () => {
    expect(validate({ publicKey: b(42), mac: key })).toBe(false);
    expect(validate({ publicKey: key, mac: b(42) })).toBe(false);
    expect(validate({ publicKey: key, mac: key, extra: 1 })).toBe(false);
    expect(validate({ publicKey: key })).toBe(false);
  });
});

describe('schemas.putLinkBundle', () => {
  const validate = ajv.compile(schemas.putLinkBundle);
  const maxEncoded = Math.ceil((LIMITS.maxLinkBundleBytes * 4) / 3);

  it('accepts a bundle up to the limit and rejects one over it', () => {
    expect(validate({ bundle: b(maxEncoded) })).toBe(true);
    expect(validate({ bundle: b(maxEncoded + 1) })).toBe(false);
  });

  it('rejects an extra property, a bad alphabet and a missing bundle', () => {
    expect(validate({ bundle: 'abc', extra: 1 })).toBe(false);
    expect(validate({ bundle: 'ab+/' })).toBe(false);
    expect(validate({})).toBe(false);
  });
});
