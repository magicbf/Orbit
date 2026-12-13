import { MemoryStore } from '@orbit/client-core';
import { describe, expect, it } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';
import { createSession, type Session } from '../src/app/session';
import { FakeClient, fakeIdentityKey } from '../src/test-support/fake-client';
import { manualFrames, manualTimers, type ManualFrames, type ManualTimers } from '../src/test-support/frames';

/** Lets every pending promise and zero-delay timer run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

interface Setup {
  client: FakeClient;
  store: MemoryStore;
  frames: ManualFrames;
  timers: ManualTimers;
  session: Session;
}

function setup(o: { client?: FakeClient; store?: MemoryStore } = {}): Setup {
  const client = o.client ?? new FakeClient({ username: 'alice', state: 'signed_in' });
  const store = o.store ?? new MemoryStore();
  const frames = manualFrames();
  const timers = manualTimers();
  const session = createSession({ client, lastRead: createLastReadStore(store), schedule: frames.schedule, setTimer: timers.setTimer });
  return { client, store, frames, timers, session };
}

/** Runs the pending animation frame (the coalesced refresh) and waits for its reads. */
async function frame(t: Setup): Promise<void> {
  await settle();
  t.frames.run();
  await settle();
}

const view = (s: Session, username: string) => s.getSnapshot().conversations.find((c) => c.username === username);
const methods = (c: FakeClient): string[] => c.calls.map((x) => x.method);

describe('session', () => {
  it('boot with a signed-in account starts the client and loads conversations', async () => {
    const t = setup();
    t.client.seed('bob', [{ direction: 'in', body: 'hi alice' }]);
    t.client.seed('carol', [{ direction: 'out', body: 'hello carol' }]);
    expect(t.session.getSnapshot().phase).toBe('booting');
    await t.session.boot();
    expect(methods(t.client)).toEqual(expect.arrayContaining(['init', 'account.status', 'conversations', 'start']));
    expect(methods(t.client).indexOf('init')).toBe(0);
    const s = t.session.getSnapshot();
    expect(s.phase).toBe('signed_in');
    expect(s.username).toBe('alice');
    expect(s.conversations.map((c) => c.username)).toEqual(['carol', 'bob']);
    expect(view(t.session, 'bob')).toMatchObject({ unread: 1, identity: 'trusted', failed: 0, last: { body: 'hi alice' } });
    expect(view(t.session, 'carol')).toMatchObject({ unread: 0, last: { body: 'hello carol', direction: 'out' } });
    expect(s.unreadTotal).toBe(1);
    await settle();
    expect(t.session.getSnapshot().connection).toBe('online');
  });

  it('boot signed out gives signed_out with the remembered username', async () => {
    const t = setup({ client: new FakeClient({ username: 'alice', state: 'signed_out' }) });
    await t.session.boot();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_out', username: 'alice' });
    expect(methods(t.client)).not.toContain('start');

    const fresh = setup({ client: new FakeClient() });
    await fresh.session.boot();
    expect(fresh.session.getSnapshot().phase).toBe('signed_out');
    expect(fresh.session.getSnapshot().username).toBeUndefined();
  });

  it('boot pending_signup', async () => {
    const t = setup({ client: new FakeClient({ username: 'alice', state: 'pending_signup' }) });
    await t.session.boot();
    expect(t.session.getSnapshot().phase).toBe('pending_signup');
    // client-core's status() names no username for a pending sign-up.
    expect(t.session.getSnapshot().username).toBeUndefined();
    expect(methods(t.client)).not.toContain('start');
  });

  it('boot awaiting_identity enters that phase with the username, starts nothing, and a later boot reads the linked account', async () => {
    const t = setup({ client: new FakeClient({ username: 'alice', state: 'awaiting_identity' }) });
    await t.session.boot();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'awaiting_identity', username: 'alice', conversations: [] });
    expect(methods(t.client)).not.toContain('start');
    t.client.scriptLinkPoll('linked');
    await t.client.link.request();
    await t.client.link.poll();
    await t.session.boot();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_in', username: 'alice' });
    expect(methods(t.client)).toContain('start');
  });

  it('an incoming message for another conversation raises unread and unreadTotal; for the open one it does not and marks it read', async () => {
    const t = setup();
    t.client.seed('carol', [{ direction: 'in', body: 'earlier' }]);
    await t.session.boot();
    t.session.open('carol');
    await settle();
    expect(view(t.session, 'carol')?.unread).toBe(0);
    const list = t.session.messages('carol');
    await settle();

    t.client.receive('bob', 'one');
    t.client.receive('bob', 'two');
    const toCarol = t.client.receive('carol', 'while open');
    await frame(t);

    expect(view(t.session, 'bob')?.unread).toBe(2);
    expect(view(t.session, 'carol')?.unread).toBe(0);
    expect(t.session.getSnapshot().unreadTotal).toBe(2);
    expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(['earlier', 'while open']);
    expect(await createLastReadStore(t.store).get('carol')).toBe(toCarol!.cursor);

    // Opening bob reads it.
    t.session.open('bob');
    await settle();
    expect(view(t.session, 'bob')?.unread).toBe(0);
    expect(t.session.getSnapshot().unreadTotal).toBe(0);
    // Nothing open: everything counts again.
    t.session.open(null);
    t.client.receive('carol', 'later');
    await frame(t);
    expect(view(t.session, 'carol')?.unread).toBe(1);
  });

  it('the open conversation is not marked read while the tab is hidden; it is once the tab shows again', async () => {
    let visible = false;
    const onShow = new Set<() => void>();
    const client = new FakeClient({ username: 'alice', state: 'signed_in' });
    const store = new MemoryStore();
    const frames = manualFrames();
    const session = createSession({
      client,
      lastRead: createLastReadStore(store),
      schedule: frames.schedule,
      visibility: {
        isVisible: () => visible,
        onVisible: (fn) => {
          onShow.add(fn);
          return () => onShow.delete(fn);
        },
      },
    });
    const t: Setup = { client, store, frames, timers: manualTimers(), session };
    client.seed('carol', [{ direction: 'in', body: 'earlier' }]);
    await session.boot();
    session.open('carol');
    await settle();
    expect(session.isVisible()).toBe(false);
    expect(view(session, 'carol')?.unread).toBe(1);

    client.receive('carol', 'while hidden');
    await frame(t);
    expect(view(session, 'carol')?.unread).toBe(2);
    expect(await createLastReadStore(store).get('carol')).toBeUndefined();

    visible = true;
    for (const fn of [...onShow]) fn();
    await settle();
    expect(view(session, 'carol')?.unread).toBe(0);
    expect(session.getSnapshot().unreadTotal).toBe(0);
    expect(await createLastReadStore(store).get('carol')).toBeDefined();

    // An explicit markRead (the user acting) is never gated.
    visible = false;
    client.receive('carol', 'again');
    await frame(t);
    expect(view(session, 'carol')?.unread).toBe(1);
    await session.markRead('carol');
    expect(view(session, 'carol')?.unread).toBe(0);
    session.dispose();
    expect(onShow.size).toBe(0);
  });

  it('unread survives a new session over the same last-read store (a reload)', async () => {
    const first = setup();
    await first.session.boot();
    first.client.receive('bob', 'one');
    first.client.receive('bob', 'two');
    first.client.receive('carol', 'three');
    first.session.open('carol');
    await frame(first);
    expect(first.session.getSnapshot().unreadTotal).toBe(2);
    first.session.dispose();

    const second = setup({ client: first.client, store: first.store });
    await second.session.boot();
    expect(view(second.session, 'bob')?.unread).toBe(2);
    expect(view(second.session, 'carol')?.unread).toBe(0);
    expect(second.session.getSnapshot().unreadTotal).toBe(2);
  });

  it('sent events update the delivery state of the message in the open list', async () => {
    const t = setup();
    await t.session.boot();
    t.session.open('bob');
    const list = t.session.messages('bob');
    await settle();

    const { id } = await t.session.send('bob', 'hello bob');
    const status = () => list.getSnapshot().messages.find((m) => m.id === id);
    expect(status()).toMatchObject({ status: 'queued', body: 'hello bob' });
    expect(status()?.reason).toBeUndefined();

    t.client.emit('sent', { id, conversation: 'bob', status: 'queued', reason: 'network' });
    expect(status()).toMatchObject({ status: 'queued', reason: 'network' });
    t.client.deliver(id);
    expect(status()).toMatchObject({ status: 'sent' });
    expect(status()?.reason).toBeUndefined();

    t.client.failNextSend('unknown_recipient');
    const failed = await t.session.send('bob', 'to nobody');
    await settle();
    expect(list.getSnapshot().messages.find((m) => m.id === failed.id)).toMatchObject({ status: 'failed', reason: 'unknown_recipient' });
    await frame(t);
    expect(view(t.session, 'bob')).toMatchObject({ failed: 1, last: { id: failed.id, status: 'failed' } });

    await t.client.retry(failed.id);
    expect(list.getSnapshot().messages.find((m) => m.id === failed.id)?.status).toBe('queued');
    await t.session.discard(failed.id);
    expect(list.getSnapshot().messages.map((m) => m.id)).toEqual([id]);
    await frame(t);
    expect(view(t.session, 'bob')).toMatchObject({ failed: 0, last: { id } });
  });

  it('a message is never listed twice when a message event repeats its id', async () => {
    const t = setup();
    await t.session.boot();
    const list = t.session.messages('bob');
    await settle();
    const m = t.client.receive('bob', 'only once')!;
    t.client.emit('message', { message: m });
    t.client.emit('message', { message: { ...m } });
    expect(list.getSnapshot().messages.filter((x) => x.id === m.id)).toHaveLength(1);
    await frame(t);
    expect(view(t.session, 'bob')?.unread).toBe(1);
  });

  it('connection events update the pill state', async () => {
    const t = setup();
    expect(t.session.getSnapshot().connection).toBe('connecting');
    await t.session.boot();
    await settle();
    expect(t.session.getSnapshot().connection).toBe('online');
    t.client.emit('connection', { state: 'offline' });
    expect(t.session.getSnapshot().connection).toBe('offline');
    t.client.emit('connection', { state: 'connecting' });
    expect(t.session.getSnapshot().connection).toBe('connecting');
    t.client.emit('connection', { state: 'online' });
    expect(t.session.getSnapshot().connection).toBe('online');
  });

  it('identityChanged flips the conversation to changed and refreshes', async () => {
    const t = setup();
    t.client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    await t.session.boot();
    expect(view(t.session, 'bob')?.identity).toBe('trusted');
    const before = t.client.calls.filter((c) => c.method === 'conversations').length;

    // A message under another key is held and reported, as client-core does.
    expect(t.client.receive('bob', 'from a new key', { key: fakeIdentityKey(99) })).toBeNull();
    expect(view(t.session, 'bob')?.identity).toBe('changed');
    await frame(t);
    expect(t.client.calls.filter((c) => c.method === 'conversations').length).toBe(before + 1);
    expect(view(t.session, 'bob')?.identity).toBe('changed');
    // Held, so not unread and not listed.
    expect(view(t.session, 'bob')?.unread).toBe(1);

    await t.client.identity.accept('bob', { expectedKey: fakeIdentityKey(99) });
    await frame(t);
    expect(view(t.session, 'bob')).toMatchObject({ identity: 'trusted', unread: 2, last: { body: 'from a new key' } });
  });

  it('signedOut moves to signed_out with reason revoked and stops', async () => {
    const t = setup();
    await t.session.boot();
    const calls = t.client.calls.length;
    t.client.revoke();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_out', signedOutReason: 'revoked', username: 'alice' });
    expect(methods(t.client).slice(calls)).toContain('stop');
    expect((await t.client.account.status()).state).toBe('signed_out');
  });

  it('a sign-out while awaiting the identity has its own reason (the sweep, not another device)', async () => {
    const t = setup({ client: new FakeClient({ username: 'alice', state: 'awaiting_identity' }) });
    await t.session.boot();
    t.client.revoke();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_out', signedOutReason: 'link_expired' });
  });

  it('replaced moves to other_tab', async () => {
    const t = setup();
    await t.session.boot();
    t.client.replace();
    expect(t.session.getSnapshot().phase).toBe('other_tab');
  });

  it('loadEarlier prepends older messages using the cursor and sets hasMore false at the end', async () => {
    const t = setup();
    const seeded = t.client.seed(
      'bob',
      Array.from({ length: 60 }, (_, i) => ({ direction: i % 2 === 0 ? ('in' as const) : ('out' as const), body: `m${i}` })),
    );
    await t.session.boot();
    const list = t.session.messages('bob');
    expect(list.getSnapshot().loaded).toBe(false);
    await settle();
    expect(list.getSnapshot().loaded).toBe(true);
    expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(seeded.slice(10).map((m) => m.body));
    expect(list.hasMore).toBe(true);
    expect(list.getSnapshot().hasMore).toBe(true);

    await list.loadEarlier();
    expect(t.client.calls.at(-1)).toEqual({ method: 'messages', args: ['bob', { before: seeded[10]!.cursor, limit: 50 }] });
    expect(list.getSnapshot().messages.map((m) => m.body)).toEqual(seeded.map((m) => m.body));
    expect(list.hasMore).toBe(false);
    // Nothing more to load: no further request.
    const calls = t.client.calls.length;
    await list.loadEarlier();
    expect(t.client.calls.length).toBe(calls);
    // The same list object for the same conversation.
    expect(t.session.messages('bob')).toBe(list);
    expect(t.session.messages('BOB')).toBe(list);
  });

  it('a photo event updates a message that sits in an older loaded page', async () => {
    const t = setup();
    const photo = t.client.receivePhoto('bob', { width: 4, height: 4 });
    t.client.seed('bob', Array.from({ length: 60 }, (_, i) => ({ direction: 'in' as const, body: `m${i}` })));
    await t.session.boot();
    const list = t.session.messages('bob');
    await settle();
    expect(list.getSnapshot().messages.some((m) => m.id === photo.id)).toBe(false);
    await list.loadEarlier();
    expect(list.getSnapshot().messages.find((m) => m.id === photo.id)?.photo?.state).toBe('downloading');
    t.client.finishPhoto(photo.id, new Uint8Array([1]));
    await settle();
    expect(list.getSnapshot().messages.find((m) => m.id === photo.id)?.photo?.state).toBe('ready');
  });

  it('snapshot identity is stable between unrelated events', async () => {
    const t = setup();
    t.client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    await t.session.boot();
    await settle();
    const list = t.session.messages('bob');
    await settle();
    const state = t.session.getSnapshot();
    const listState = list.getSnapshot();
    let notified = 0;
    let listNotified = 0;
    const off = t.session.subscribe(() => notified++);
    const offList = list.subscribe(() => listNotified++);

    t.client.emit('undecryptable', { reason: 'unreadable' });
    t.client.emit('rateLimited', { retryAfterSeconds: 5 });
    t.client.emit('connection', { state: 'online' });
    // A refresh that finds nothing new.
    t.client.emit('sent', { id: 'unknown', conversation: 'dave', status: 'sent' });
    await frame(t);
    expect(t.session.getSnapshot()).toBe(state);
    expect(list.getSnapshot()).toBe(listState);
    expect(notified).toBe(0);

    // Another conversation's message changes the state, not bob's list, and keeps bob's row object.
    t.client.receive('carol', 'hey');
    await frame(t);
    expect(t.session.getSnapshot()).not.toBe(state);
    expect(view(t.session, 'bob')).toBe(state.conversations.find((c) => c.username === 'bob'));
    expect(list.getSnapshot()).toBe(listState);
    expect(listNotified).toBe(0);
    expect(notified).toBeGreaterThan(0);
    off();
    offList();
  });

  it('coalesces refreshes to one per animation frame', async () => {
    const t = setup();
    await t.session.boot();
    const before = t.client.calls.filter((c) => c.method === 'conversations').length;
    for (let i = 0; i < 5; i++) t.client.receive('bob', `m${i}`);
    expect(t.frames.pending).toBe(1);
    await frame(t);
    expect(t.client.calls.filter((c) => c.method === 'conversations').length).toBe(before + 1);
    expect(view(t.session, 'bob')?.unread).toBe(5);
  });

  it('dispose unsubscribes every client listener', async () => {
    const t = setup();
    expect(t.client.listenerCount()).toBeGreaterThan(0);
    await t.session.boot();
    t.session.messages('bob');
    t.session.dispose();
    expect(t.client.listenerCount()).toBe(0);
    const state = t.session.getSnapshot();
    t.client.emit('connection', { state: 'offline' });
    t.client.revoke();
    expect(t.session.getSnapshot()).toBe(state);
  });

  it('a start that fails goes offline, shows the error and retries until it succeeds', async () => {
    const t = setup();
    t.client.failNext('start', 'internal');
    await t.session.boot();
    await settle();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_in', connection: 'offline', startError: 'internal' });
    expect(t.timers.delays).toEqual([1000]);

    t.client.failNext('start', 'busy');
    t.timers.run();
    await settle();
    expect(t.session.getSnapshot()).toMatchObject({ connection: 'offline', startError: 'busy' });
    expect(t.timers.delays).toEqual([1000, 2000]);

    t.timers.run();
    await settle();
    expect(t.session.getSnapshot().startError).toBeUndefined();
    expect('startError' in t.session.getSnapshot()).toBe(false);
    expect(t.session.getSnapshot().connection).toBe('online');
    expect(methods(t.client).filter((m) => m === 'start')).toHaveLength(3);
    expect(t.timers.pending).toBe(0);
  });

  it('start retries back off up to a bound; not_signed_in does not retry', async () => {
    const t = setup();
    for (let i = 0; i < 12; i++) t.client.failNext('start', 'internal');
    await t.session.boot();
    await settle();
    for (let i = 0; i < 11; i++) {
      t.timers.run();
      await settle();
    }
    expect(t.timers.delays).toHaveLength(12);
    expect(Math.max(...t.timers.delays)).toBe(60_000);
    expect(t.timers.delays.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
    // Disposing cancels the pending retry.
    t.session.dispose();
    expect(t.timers.pending).toBe(0);

    const u = setup();
    u.client.failNext('start', 'not_signed_in');
    await u.session.boot();
    await settle();
    expect(u.session.getSnapshot().phase).toBe('signed_out');
    expect(u.timers.delays).toEqual([]);
  });

  it('boot after a wipe and a new account shows none of the old messages or unread', async () => {
    const t = setup();
    await t.session.boot();
    const list = t.session.messages('bob');
    await settle();
    for (const text of ['one', 'two', 'three']) t.client.receive('bob', text);
    await frame(t);
    expect(t.session.getSnapshot().unreadTotal).toBe(3);
    expect(list.getSnapshot().messages).toHaveLength(3);

    await t.client.account.logout({ wipe: true });
    await t.session.boot();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_out', conversations: [], unreadTotal: 0 });
    expect(list.getSnapshot().messages).toEqual([]);

    await t.client.account.signUpBegin({ username: 'carol', password: 'pw' });
    await t.client.account.signUpConfirm({ password: 'pw', code: '123456' });
    await t.session.boot();
    await settle();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_in', username: 'carol', conversations: [], unreadTotal: 0 });
    expect(t.session.messages('bob').getSnapshot().messages).toEqual([]);
    expect(t.session.messages('bob').getSnapshot().loaded).toBe(true);
    t.client.receive('bob', 'to carol');
    await frame(t);
    expect(view(t.session, 'bob')?.unread).toBe(1);
    expect(t.session.messages('bob').getSnapshot().messages.map((m) => m.body)).toEqual(['to carol']);
  });

  it('a signed-out state has zero unread', async () => {
    const t = setup();
    await t.session.boot();
    t.client.receive('bob', 'unread');
    await frame(t);
    expect(t.session.getSnapshot().unreadTotal).toBe(1);
    await t.client.account.logout();
    await t.session.boot();
    expect(t.session.getSnapshot()).toMatchObject({ phase: 'signed_out', username: 'alice', conversations: [], unreadTotal: 0 });
    // Booting again with nothing changed keeps the snapshot.
    const state = t.session.getSnapshot();
    await t.session.boot();
    expect(t.session.getSnapshot()).toBe(state);
  });

  it('send resolves when the message is queued even if reading it back fails', async () => {
    const t = setup();
    await t.session.boot();
    const list = t.session.messages('bob');
    await settle();
    t.client.failNext('messages', 'internal');
    await expect(t.session.send('bob', 'hi')).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('a status recorded for an unknown id is dropped once the list reloads', async () => {
    const t = setup();
    t.client.seed('bob', [{ direction: 'in', body: 'first' }]);
    await t.session.boot();
    const list = t.session.messages('bob');
    await settle();
    // A stray event for an id the reload does not find (the fake's next id is m000002).
    t.client.emit('sent', { id: 'm000002', conversation: 'bob', status: 'failed', reason: 'rejected' });
    await settle();
    const { id } = await t.session.send('bob', 'fresh');
    expect(id).toBe('m000002');
    expect(list.getSnapshot().messages.find((m) => m.id === id)).toMatchObject({ status: 'queued' });
  });

  it('opening a conversation with unread messages sends markRead for the newest incoming one', async () => {
    const t = setup();
    const [a, b] = t.client.seed('bob', [
      { direction: 'in', body: 'one' },
      { direction: 'in', body: 'two' },
    ]);
    t.client.seed('bob', [{ direction: 'out', body: 'mine' }]);
    await t.session.boot();
    await settle();
    await t.session.markRead('bob');
    await settle();
    const call = t.client.calls.filter((c) => c.method === 'markRead');
    expect(call).toHaveLength(1);
    expect(call[0]?.args).toEqual(['bob', { id: b?.id, at: b?.at }]);
    expect(a).toBeDefined();
    await t.session.markRead('bob');
    await settle();
    expect(t.client.calls.filter((c) => c.method === 'markRead')).toHaveLength(1);
  });

  it('readElsewhere clears the unread count and never moves the marker backwards', async () => {
    const t = setup();
    const [a, b] = t.client.seed('bob', [
      { direction: 'in', body: 'one' },
      { direction: 'in', body: 'two' },
    ]);
    await t.session.boot();
    await settle();
    expect(view(t.session, 'bob')?.unread).toBe(2);
    t.client.readOnOtherDevice('bob', b!.id, b!.at);
    await frame(t);
    expect(view(t.session, 'bob')?.unread).toBe(0);
    const stored = await createLastReadStore(t.store).get('bob');
    expect(stored).toBe(b!.cursor);
    // An older, repeated or unknown-id sync leaves the marker where it is.
    t.client.readOnOtherDevice('bob', a!.id, a!.at);
    t.client.readOnOtherDevice('bob', b!.id, b!.at);
    t.client.readOnOtherDevice('bob', 'z'.repeat(22), a!.at);
    await frame(t);
    expect(await createLastReadStore(t.store).get('bob')).toBe(b!.cursor);
    expect(view(t.session, 'bob')?.unread).toBe(0);
  });

  it('a read event shows Read on the listed message and a later sent does not undo it', async () => {
    const t = setup();
    const [m] = t.client.seed('bob', [{ direction: 'out', body: 'hi' }]);
    await t.session.boot();
    const list = t.session.messages('bob');
    await list.loadEarlier();
    await settle();
    t.client.receiveRead('bob', [m!.id]);
    await settle();
    expect(list.getSnapshot().messages[0]?.status).toBe('read');
    t.client.emit('sent', { id: m!.id, conversation: 'bob', status: 'sent' });
    await settle();
    expect(list.getSnapshot().messages[0]?.status).toBe('read');
  });

  it('a pending sent never overrides a store message that is already read', async () => {
    const t = setup();
    t.client.seed('bob', [{ direction: 'in', body: 'hello' }]);
    await t.session.boot();
    const list = t.session.messages('bob');
    await list.loadEarlier();
    await settle();
    // An own message the list does not know yet: `sent` arrives, then `read` before the reload settles.
    const [m] = t.client.seed('bob', [{ direction: 'out', body: 'hi', status: 'sent' }]);
    t.client.emit('sent', { id: m!.id, conversation: 'bob', status: 'sent' });
    t.client.receiveRead('bob', [m!.id]);
    await settle();
    await settle();
    expect(list.getSnapshot().messages.find((x) => x.id === m!.id)?.status).toBe('read');
  });
});
