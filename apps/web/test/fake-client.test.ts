import { OrbitError, type ClientEvents } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';
import { FakeClient, fakeIdentityKey } from '../src/test-support/fake-client';

// The behaviours later screen tests rely on, each as client-core documents and tests it (README "API", "Identity
// changes", "Errors"; test/identity.test.ts, test/outbox-states.test.ts, test/account.test.ts).

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(OrbitError);
    return (e as OrbitError).code;
  }
  throw new Error('expected a rejection');
}

function recorder(c: FakeClient): { [K in keyof ClientEvents]: ClientEvents[K][] } {
  const r = { message: [], sent: [], connection: [], identityChanged: [], requestReceived: [], requestChanged: [], settingsChanged: [],
    read: [],
    readElsewhere: [],
    typing: [], undecryptable: [], signedOut: [], replaced: [], rateLimited: [], photo: [] } as {
    [K in keyof ClientEvents]: ClientEvents[K][];
  };
  for (const k of Object.keys(r) as (keyof ClientEvents)[]) c.on(k, (e) => (r[k] as unknown[]).push(e));
  return r;
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('FakeClient', () => {
  it('account status transitions, one account per store', async () => {
    const c = new FakeClient();
    expect(await c.account.status()).toEqual({ state: 'signed_out' });
    expect(await code(c.start())).toBe('not_signed_in');
    expect(await code(c.account.signUpBegin({ username: 'not a name', password: 'pw' }))).toBe('invalid_request');
    const { recoveryCode, totp } = await c.account.signUpBegin({ username: 'Alice', password: 'correct horse' });
    expect(recoveryCode.length).toBeGreaterThan(10);
    expect(totp.otpauthUri).toContain('otpauth://totp/');
    expect(await c.account.status()).toEqual({ state: 'pending_signup' });
    expect(await code(c.account.signUpConfirm({ password: 'correct horse', code: '12345' }))).toBe('invalid_credentials');
    expect(await c.account.status()).toEqual({ state: 'pending_signup' });
    await c.account.signUpConfirm({ password: 'correct horse', code: '123456' });
    expect(await c.account.status()).toEqual({ state: 'signed_in', username: 'alice', deviceId: 1 });
    expect(await code(c.account.login({ username: 'alice', password: 'correct horse', code: '123456' }))).toBe('invalid_state');

    await c.account.logout();
    expect(await c.account.status()).toEqual({ state: 'signed_out', username: 'alice' });
    expect(await code(c.account.signUpBegin({ username: 'bob', password: 'pw' }))).toBe('invalid_state');
    expect(await code(c.account.login({ username: 'bob', password: 'pw', code: '123456' }))).toBe('identity_required');
    expect(await code(c.account.login({ username: 'alice', password: 'wrong', code: '123456' }))).toBe('invalid_credentials');
    await c.account.login({ username: 'ALICE', password: 'correct horse', code: '654321' });
    expect((await c.account.status()).state).toBe('signed_in');

    await c.account.logout({ wipe: true });
    expect(await c.account.status()).toEqual({ state: 'signed_out' });
    // The name exists on the "server" now.
    expect(await code(c.account.signUpBegin({ username: 'alice', password: 'pw' }))).toBe('username_unavailable');
  });

  it('send is silent until a status changes; retry and discard follow the outbox rules', async () => {
    const c = new FakeClient({ username: 'alice' });
    const r = recorder(c);
    await c.start();
    await settle();
    expect(r.connection).toEqual([{ state: 'connecting' }, { state: 'online' }]);
    expect(await code(c.send('alice', 'me'))).toBe('invalid_request');
    expect(await code(c.send('bob', ''))).toBe('invalid_request');
    expect(await code(c.send('bob', 'x'.repeat(8001)))).toBe('invalid_request');
    expect(await code(c.send('bob', '\ud800'))).toBe('invalid_request');

    const { id } = await c.send('bob', 'hi');
    await settle();
    expect(r.sent).toEqual([]);
    expect((await c.messages('bob'))[0]).toMatchObject({ id, status: 'queued', direction: 'out' });
    expect(await code(c.retry(id))).toBe('invalid_state');
    c.deliver(id);
    expect(r.sent).toEqual([{ id, conversation: 'bob', status: 'sent' }]);
    expect(await code(c.discard(id))).toBe('invalid_state');

    c.failNextSend('rejected');
    const failed = await c.send('bob', 'bad');
    await settle();
    expect(r.sent.at(-1)).toEqual({ id: failed.id, conversation: 'bob', status: 'failed', reason: 'rejected' });
    await c.retry(failed.id);
    expect(r.sent.at(-1)).toEqual({ id: failed.id, conversation: 'bob', status: 'queued' });
    const events = r.sent.length;
    await c.discard(failed.id);
    expect(r.sent.length).toBe(events);
    expect((await c.messages('bob')).map((m) => m.id)).toEqual([id]);
    expect(await code(c.discard('nonexistent'))).toBe('invalid_state');

    c.failNextSend('network');
    const waiting = await c.send('bob', 'later');
    await settle();
    expect(r.sent.at(-1)).toEqual({ id: waiting.id, conversation: 'bob', status: 'queued', reason: 'network' });
  });

  it('identity: held messages, a replaced offer, accept with expectedKey, reject', async () => {
    const c = new FakeClient({ username: 'alice' });
    const r = recorder(c);
    await c.start();
    expect(await c.identity.status('bob')).toEqual({ state: 'unpinned', held: 0, verified: false, wasVerified: false });
    const first = c.receive('bob', 'hello')!;
    const pinned = (await c.identity.status('bob')).identityKey!;
    expect(r.message).toEqual([{ message: first }]);
    expect(await code(c.identity.accept('bob'))).toBe('invalid_state');
    expect(await code(c.identity.reject('bob'))).toBe('invalid_state');

    const k2 = fakeIdentityKey(2);
    const k3 = fakeIdentityKey(3);
    expect(c.receive('bob', 'k2', { key: k2 })).toBeNull();
    expect(await c.identity.status('bob')).toEqual({ state: 'changed', identityKey: pinned, newIdentityKey: k2, held: 1, verified: false, wasVerified: false });
    expect(r.identityChanged).toEqual([{ username: 'bob' }]);
    const queued = await c.send('bob', 'waits');
    await settle();
    expect(r.sent.at(-1)).toEqual({ id: queued.id, conversation: 'bob', status: 'queued', reason: 'identity_changed' });

    // Another key replaces the offer: reported again; the same key again is not.
    c.receive('bob', 'k3', { key: k3 });
    c.receive('bob', 'k3 again', { key: k3 });
    expect(r.identityChanged).toHaveLength(2);
    expect(await code(c.identity.accept('bob', { expectedKey: k2 }))).toBe('invalid_state');
    expect(await c.identity.status('bob')).toEqual({ state: 'changed', identityKey: pinned, newIdentityKey: k3, held: 3, verified: false, wasVerified: false });

    // Accept k3: the k3 messages are stored, the k2 one is held again under the new pin and reported.
    await c.identity.accept('bob', { expectedKey: k3 });
    expect((await c.messages('bob')).filter((m) => m.direction === 'in').map((m) => m.body)).toEqual(['hello', 'k3', 'k3 again']);
    expect(await c.identity.status('bob')).toEqual({ state: 'changed', identityKey: k3, newIdentityKey: k2, held: 1, verified: false, wasVerified: false });
    expect(r.identityChanged).toHaveLength(3);
    expect(r.sent.at(-1)).toEqual({ id: queued.id, conversation: 'bob', status: 'queued' });

    // Reject: held dropped, queued messages fail with identity_changed; still changed.
    const another = await c.send('bob', 'also waits');
    await settle();
    await c.identity.reject('bob');
    expect(await c.identity.status('bob')).toEqual({ state: 'changed', identityKey: k3, newIdentityKey: k2, held: 0, verified: false, wasVerified: false });
    const failedIds = r.sent.filter((e) => e.status === 'failed').map((e) => [e.id, e.reason]);
    expect(failedIds).toEqual([
      [queued.id, 'identity_changed'],
      [another.id, 'identity_changed'],
    ]);
    // A failed message stays failed after a later accept, until retried.
    c.receive('bob', 'k2 again', { key: k2 });
    await c.identity.accept('bob', { expectedKey: k2 });
    expect((await c.messages('bob')).find((m) => m.id === queued.id)?.status).toBe('failed');
    await c.retry(queued.id);
    expect((await c.messages('bob')).find((m) => m.id === queued.id)?.status).toBe('queued');
  });

  it('conversations and messages with cursors', async () => {
    const c = new FakeClient({ username: 'alice' });
    const bob = c.seed('bob', [
      { direction: 'in', body: 'b1' },
      { direction: 'out', body: 'b2' },
      { direction: 'in', body: 'b3' },
    ]);
    c.seed('carol', [{ direction: 'in', body: 'c1' }]);
    const list = await c.conversations();
    expect(list.map((x) => [x.username, x.last?.body, x.identity])).toEqual([
      ['carol', 'c1', 'trusted'],
      ['bob', 'b3', 'trusted'],
    ]);
    expect((await c.messages('BOB', { limit: 2 })).map((m) => m.body)).toEqual(['b2', 'b3']);
    expect((await c.messages('bob', { before: bob[2]!.cursor })).map((m) => m.body)).toEqual(['b1', 'b2']);
    expect(await code(c.messages('bob', { limit: 0 }))).toBe('invalid_request');
    expect(await code(c.messages('bob', { limit: 501 }))).toBe('invalid_request');
    expect(await code(c.messages('no!'))).toBe('invalid_request');
    expect(bob[0]!.cursor < bob[1]!.cursor).toBe(true);
  });

  it('devices.remove validates the id before the sign-in check', async () => {
    const c = new FakeClient();
    expect(await code(c.devices.remove(0))).toBe('invalid_request');
    expect(await code(c.devices.remove(2))).toBe('not_signed_in');
  });

  it('failNextLoginAfterToken: the login stores the token, rejects, and a second login is refused (client-core order)', async () => {
    const c = new FakeClient({ username: 'alice', state: 'signed_out' });
    c.failNextLoginAfterToken('network');
    const login = { username: 'alice', password: 'password', code: '123456' };
    expect(await code(c.account.login(login))).toBe('network');
    expect(await c.account.status()).toMatchObject({ state: 'signed_in', username: 'alice' });
    expect(await code(c.account.login(login))).toBe('invalid_state');
  });

  it('devices, failNext, revoke and replace', async () => {
    const c = new FakeClient({ username: 'alice' });
    const r = recorder(c);
    const other = c.addDevice({ createdAt: 5 });
    expect((await c.devices.list()).devices).toEqual([
      expect.objectContaining({ id: 1, self: true }),
      { id: other, createdAt: 5, self: false },
    ]);
    expect(await code(c.devices.remove(1))).toBe('invalid_request');
    await c.devices.remove(other);
    await c.devices.remove(other);
    expect((await c.devices.list()).devices.map((d) => d.id)).toEqual([1]);
    expect((await c.devices.list()).list?.deviceIds).toEqual([1]);

    c.failNext('devices.list', 'bad_response');
    expect(await code(c.devices.list())).toBe('bad_response');
    expect((await c.devices.list()).devices).toHaveLength(1);
    c.failNext('account.login', 'rate_limited', 30);
    await expect(c.account.login({ username: 'alice', password: 'password', code: '123456' })).rejects.toMatchObject({ code: 'rate_limited', retryAfterSeconds: 30 });

    await c.start();
    await settle();
    c.revoke();
    expect(r.connection.at(-1)).toEqual({ state: 'offline' });
    expect(r.signedOut).toEqual([{}]);
    expect(await c.account.status()).toEqual({ state: 'signed_out', username: 'alice' });
    await c.account.login({ username: 'alice', password: 'password', code: '123456' });
    await c.start();
    c.replace();
    expect(r.replaced).toEqual([{}]);
    expect(c.calls.map((x) => x.method)).toContain('account.login');
  });
});

describe('FakeClient: linking and recovery', () => {
  it('an awaiting browser reports awaiting_identity, cannot start or log in, and signs out like a signed-in one', async () => {
    const c = new FakeClient({ username: 'alice', state: 'awaiting_identity' });
    expect(await c.account.status()).toEqual({ state: 'awaiting_identity', username: 'alice', deviceId: 2 });
    expect(await code(c.start())).toBe('not_signed_in');
    expect(await code(c.devices.approveLink('ABCD-EFGH-JKMN'))).toBe('not_signed_in');
    expect(await code(c.account.login({ username: 'alice', password: 'password', code: '123456' }))).toBe('invalid_state');
    expect(await c.account.logout()).toEqual({ server: true });
    expect(await c.account.status()).toEqual({ state: 'signed_out', username: 'alice' });
  });

  it('link.request shows the scripted code; poll follows the scripted sequence, then waits; linked signs in', async () => {
    const c = new FakeClient({ username: 'alice', state: 'awaiting_identity' });
    expect(await code(c.link.poll())).toBe('invalid_state');
    c.scriptLinkCode('K7M2-QX4P-9WND');
    c.scriptLinkPoll('waiting', { fail: 'network' }, 'linked');
    expect(await c.link.request()).toEqual({ code: 'K7M2-QX4P-9WND' });
    expect(await c.link.poll()).toBe('waiting');
    expect(await code(c.link.poll())).toBe('network');
    expect((await c.account.status()).state).toBe('awaiting_identity');
    expect(await c.link.poll()).toBe('linked');
    expect(await c.account.status()).toEqual({ state: 'signed_in', username: 'alice', deviceId: 2 });
    expect(await code(c.link.poll())).toBe('invalid_state');
    expect(await code(c.link.request())).toBe('invalid_state');
  });

  it('a poll that fails after storing leaves the account signed in; cancel ends the request; failNext covers link calls', async () => {
    const c = new FakeClient({ username: 'alice', state: 'awaiting_identity' });
    c.scriptLinkPoll({ linkedThenFail: 'network' });
    await c.link.request();
    expect(await code(c.link.poll())).toBe('network');
    expect((await c.account.status()).state).toBe('signed_in');

    const d = new FakeClient({ username: 'alice', state: 'awaiting_identity' });
    d.failNext('link.request', 'rate_limited', 5);
    await expect(d.link.request()).rejects.toMatchObject({ code: 'rate_limited' });
    await d.link.request();
    d.link.cancel();
    expect(await code(d.link.poll())).toBe('invalid_state');
    expect(d.calls.map((x) => x.method).filter((m) => m.startsWith('link.'))).toEqual(['link.request', 'link.request', 'link.cancel', 'link.poll']);
  });

  it('restore accepts the recovery code in any spelling and signs in; a wrong one is invalid_recovery_code', async () => {
    const c = new FakeClient({ username: 'alice', state: 'awaiting_identity' });
    c.scriptRecoveryCode('ABCD-EFGH-JKMN-PQRS-TVWX-YZ01');
    expect(await code(c.account.restore({ recoveryCode: 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ02' }))).toBe('invalid_recovery_code');
    expect((await c.account.status()).state).toBe('awaiting_identity');
    await c.account.restore({ recoveryCode: ' abcd efgh jkmn pqrs tvwx yz01 ' });
    expect((await c.account.status()).state).toBe('signed_in');
    expect(await code(c.account.restore({ recoveryCode: 'x' }))).toBe('invalid_state');
  });

  it('devices.approveLink resolves the scripted outcomes in order, then link_not_found', async () => {
    const c = new FakeClient({ username: 'alice' });
    c.scriptApproveLink({ deviceId: 7 }, { fail: 'too_many_devices' });
    expect(await c.devices.approveLink('ABCD-EFGH-JKMN')).toEqual({ deviceId: 7 });
    expect(await code(c.devices.approveLink('ABCD-EFGH-JKMN'))).toBe('too_many_devices');
    expect(await code(c.devices.approveLink('ABCD-EFGH-JKMN'))).toBe('link_not_found');
  });

  it('recoverBegin and recoverFinish: wrong code, wrong second factor keeps the recovery, success signs in on a new device', async () => {
    const c = new FakeClient({ username: 'alice', state: 'signed_out' });
    expect(await code(c.account.recoverFinish({ password: 'new password', code: '123456' }))).toBe('invalid_state');
    expect(await code(c.account.recoverBegin({ username: 'alice', recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8X' }))).toBe('invalid_recovery_code');
    const { totp } = await c.account.recoverBegin({ username: 'Alice', recoveryCode: 'orbt 7k2m qx4p 9wnd 3hva lc8r' });
    expect(totp.otpauthUri).toContain('otpauth://totp/');
    expect(await code(c.account.recoverFinish({ password: 'new password', code: '12345' }))).toBe('invalid_credentials');
    await c.account.recoverFinish({ password: 'new password', code: '123456' });
    expect((await c.account.status()).state).toBe('signed_in');
    await c.account.logout();
    await c.account.login({ username: 'alice', password: 'new password', code: '123456' });
    expect(await code(c.account.recoverBegin({ username: 'alice', recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R' }))).toBe('invalid_state');
  });

  it('a recoverFinish failure other than invalid_credentials ends the begun recovery', async () => {
    const c = new FakeClient({ username: 'alice', state: 'signed_out' });
    await c.account.recoverBegin({ username: 'alice', recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R' });
    c.failNext('account.recoverFinish', 'network');
    expect(await code(c.account.recoverFinish({ password: 'pw', code: '123456' }))).toBe('network');
    expect(await code(c.account.recoverFinish({ password: 'pw', code: '123456' }))).toBe('invalid_state');
  });

  it('backup: state is scriptable, enableBackup checks the code and turns it on, newRecoveryCode replaces the code', async () => {
    const c = new FakeClient({ username: 'alice' });
    expect(await c.account.backupState()).toEqual({ state: 'on' });
    c.scriptBackup({ state: 'off', reason: 'no_key' });
    expect(await c.account.backupState()).toEqual({ state: 'off', reason: 'no_key' });
    expect(await code(c.account.enableBackup({ recoveryCode: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA' }))).toBe('invalid_recovery_code');
    await c.account.enableBackup({ recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R' });
    expect(await c.account.backupState()).toEqual({ state: 'on' });
    c.scriptCheckBackup({ state: 'off', reason: 'key_outdated' });
    expect(await c.account.checkBackup()).toEqual({ state: 'off', reason: 'key_outdated' });
    expect(await c.account.backupState()).toEqual({ state: 'off', reason: 'key_outdated' });
    await c.account.enableBackup({ recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R' });

    expect(await code(c.account.newRecoveryCode({ password: 'wrong' }))).toBe('invalid_credentials');
    c.scriptNewRecoveryCode('BBBB-BBBB-BBBB-BBBB-BBBB-BBBB');
    expect(await c.account.newRecoveryCode({ password: 'password' })).toEqual({ recoveryCode: 'BBBB-BBBB-BBBB-BBBB-BBBB-BBBB' });
    expect(await code(c.account.enableBackup({ recoveryCode: 'ORBT-7K2M-QX4P-9WND-3HVA-LC8R' }))).toBe('invalid_recovery_code');
    await c.account.enableBackup({ recoveryCode: 'bbbb bbbb bbbb bbbb bbbb bbbb' });
  });

  it('logout reports whether the server was reached when scripted', async () => {
    const c = new FakeClient({ username: 'alice' });
    c.scriptLogoutServer(false);
    expect(await c.account.logout()).toEqual({ server: false });
    expect(await c.account.status()).toEqual({ state: 'signed_out', username: 'alice' });
  });
});
