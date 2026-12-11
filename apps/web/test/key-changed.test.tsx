import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ERROR_TEXTS } from '../src/app/errors';
import { fingerprint } from '../src/app/fingerprint';
import { ChatList } from '../src/screens/ChatList';
import { fakeIdentityKey } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import { boot, settle, showConversation, type World } from './conversation-world';

const PINNED = fakeIdentityKey(1);
const OFFERED = fakeIdentityKey(2);

/** bob's key changed, with one held message and one own message waiting on the decision. */
async function changedWorld(): Promise<World> {
  return boot(({ client }) => {
    client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    client.setIdentity('bob', { state: 'changed', identityKey: PINNED, newIdentityKey: OFFERED, held: 1 });
    client.seed('bob', [{ direction: 'out', body: 'waiting one', status: 'queued', reason: 'identity_changed' }]);
  });
}

const sheet = (): HTMLElement => screen.getByRole('dialog', { name: 'Key changed' });
const fps = (root: HTMLElement): string[] => [...root.querySelectorAll('.fp__value')].map((e) => e.textContent ?? '');

async function openSheet(w: World): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  await showConversation(w);
  await user.click(screen.getByRole('button', { name: 'Review new key' }));
  return user;
}

describe('changed key', () => {
  it('a changed contact shows the banner in the conversation and the dot in the list', async () => {
    const w = await changedWorld();
    await showConversation(w);
    expect(screen.getByRole('region', { name: 'Key changed' })).toBeInTheDocument();
    renderWithSession(<ChatList />, { session: w.session });
    await act(settle);
    expect(screen.getByRole('img', { name: 'Security key changed' })).toBeInTheDocument();
  });

  it('no banner while trusted', async () => {
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'in', body: 'hi' }]));
    await showConversation(w);
    expect(screen.queryByRole('region', { name: 'Key changed' })).toBeNull();
  });

  it('the banner appears when identityChanged fires', async () => {
    const w = await boot(({ client }) => client.seed('bob', [{ direction: 'in', body: 'hi' }]));
    await showConversation(w);
    act(() => void w.client.receive('bob', 'sneaky', { key: OFFERED }));
    await act(settle);
    expect(screen.getByRole('region', { name: 'Key changed' })).toBeInTheDocument();
  });

  it('the sheet shows both fingerprints and they differ', async () => {
    const w = await changedWorld();
    await openSheet(w);
    const [pinned, offered] = fps(sheet());
    expect(pinned).toBe(fingerprint(PINNED));
    expect(offered).toBe(fingerprint(OFFERED));
    expect(pinned).not.toBe(offered);
    expect(sheet()).toHaveTextContent('Compare this with your contact through another channel before accepting.');
  });

  it('Accept calls accept with expectedKey equal to the shown new key; the banner goes and held messages appear', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Accept new key' }));
    expect(w.client.calls.some((c) => c.method === 'identity.accept')).toBe(false);
    await user.click(within(sheet()).getByRole('button', { name: 'Yes, accept' }));
    await act(settle);
    const accept = w.client.calls.find((c) => c.method === 'identity.accept')!;
    expect(accept.args).toEqual(['bob', { expectedKey: OFFERED }]);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Key changed' })).toBeNull();
    expect(screen.getByText('held 1')).toBeInTheDocument();
  });

  it('Reject calls reject; the banner stays and queued messages show failed with the identity_changed text', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Reject' }));
    await user.click(within(sheet()).getByRole('button', { name: 'Yes, reject' }));
    await act(settle);
    expect(w.client.calls.some((c) => c.method === 'identity.reject')).toBe(true);
    expect(screen.getByRole('region', { name: 'Key changed' })).toBeInTheDocument();
    const bubble = screen.getByText('waiting one').closest('article')!;
    expect(bubble).toHaveTextContent(ERROR_TEXTS.identity_changed);
    expect(within(bubble).getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });

  it('a confirm step can be backed out of without calling anything', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Reject' }));
    await user.click(within(sheet()).getByRole('button', { name: 'Back' }));
    expect(within(sheet()).getByRole('button', { name: 'Accept new key' })).toBeInTheDocument();
    expect(w.client.calls.some((c) => c.method === 'identity.reject')).toBe(false);
  });

  it('another key replacing the offered one while the sheet is open updates the sheet', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Accept new key' }));
    const newer = fakeIdentityKey(9);
    act(() => void w.client.receive('bob', 'again', { key: newer }));
    await act(settle);
    expect(fps(sheet())[1]).toBe(fingerprint(newer));
    // The confirm for the old key is gone: back to the review, with a notice.
    expect(within(sheet()).getByRole('button', { name: 'Accept new key' })).toBeInTheDocument();
    expect(within(sheet()).getByRole('alert')).toHaveTextContent('The key changed again');
  });

  it('a pending accept that gets invalid_state explains it and pins nothing', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Accept new key' }));
    // The other key arrives just as the accept goes out.
    const real = w.client.identity.accept;
    const newer = fakeIdentityKey(9);
    w.client.identity.accept = async (u, o) => {
      w.client.receive('bob', 'again', { key: newer });
      return real(u, o);
    };
    await user.click(within(sheet()).getByRole('button', { name: 'Yes, accept' }));
    await act(settle);
    expect(within(sheet()).getByRole('alert')).toHaveTextContent('The key changed again, so nothing was pinned');
    expect(fps(sheet())).toEqual([fingerprint(PINNED), fingerprint(newer)]);
    expect((await w.client.identity.status('bob')).identityKey).toBe(PINNED);
    expect(screen.getByRole('region', { name: 'Key changed' })).toBeInTheDocument();
  });

  it('after reject, a later accept lets the failed message be retried from its bubble', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    await user.click(within(sheet()).getByRole('button', { name: 'Reject' }));
    await user.click(within(sheet()).getByRole('button', { name: 'Yes, reject' }));
    await act(settle);
    await user.click(screen.getByRole('button', { name: 'Review new key' }));
    await user.click(within(sheet()).getByRole('button', { name: 'Accept new key' }));
    await user.click(within(sheet()).getByRole('button', { name: 'Yes, accept' }));
    await act(settle);
    const bubble = screen.getByText('waiting one').closest('article')!;
    await user.click(within(bubble).getByRole('button', { name: /retry/i }));
    await act(settle);
    expect(w.client.calls.some((c) => c.method === 'retry')).toBe(true);
    expect(screen.getByText('waiting one').closest('article')).not.toHaveTextContent('failed to send');
  });

  it('shows no raw key bytes, only fingerprints', async () => {
    const w = await changedWorld();
    await openSheet(w);
    expect(document.body.textContent).not.toContain(PINNED);
    expect(document.body.textContent).not.toContain(OFFERED);
  });

  it('focus moves into the sheet and back to the banner button', async () => {
    const w = await changedWorld();
    const user = await openSheet(w);
    expect(sheet()).toContainElement(document.activeElement as HTMLElement);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Review new key' })).toHaveFocus();
  });
});
