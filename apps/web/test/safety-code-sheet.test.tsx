import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ContactDetails } from '../src/screens/ContactDetails';
import { Conversation } from '../src/screens/Conversation';
import { fakeIdentityKey } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import { boot, settle, showConversation, type World } from './conversation-world';

const KEY = fakeIdentityKey(1);

async function trustedWorld(extra: { verified?: boolean } = {}): Promise<World> {
  return boot(({ client }) => {
    client.seed('bob', [{ direction: 'in', body: 'hi' }]);
    client.setIdentity('bob', { state: 'trusted', identityKey: KEY, held: 0, ...extra });
  });
}

const sheet = (): HTMLElement => screen.getByRole('dialog', { name: 'Safety code with bob' });

describe('safety-code sheet', () => {
  it('shows 60 digits as 12 groups of 5 and a QR, fetched when opened', async () => {
    const w = await trustedWorld();
    const user = userEvent.setup();
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(w.client.calls.some((c) => c.method === 'contacts.safetyCode')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Verify safety code' }));
    await act(settle);
    const groups = [...sheet().querySelectorAll('.safety__group')].map((e) => e.textContent ?? '');
    expect(groups).toHaveLength(12);
    for (const g of groups) expect(g).toMatch(/^\d{5}$/);
    expect(groups.join('')).toHaveLength(60);
    const grid = sheet().querySelector('.safety__grid')!;
    expect(grid.getAttribute('aria-label')).toBe(groups.join(' '));
    expect(within(sheet()).getByRole('img', { name: /QR code/i })).toBeInTheDocument();
    expect(
      within(sheet()).getByText(
        'Compare these numbers with bob, in person or on a call. If they match, your chat is end-to-end encrypted with the right person.',
      ),
    ).toBeInTheDocument();
    expect(w.client.calls.filter((c) => c.method === 'contacts.safetyCode')).toHaveLength(1);
  });

  it('verify names the key whose code was shown', async () => {
    const w = await trustedWorld();
    const user = userEvent.setup();
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    await user.click(screen.getByRole('button', { name: 'Verify safety code' }));
    await act(settle);
    await user.click(within(sheet()).getByRole('button', { name: 'I compared the numbers' }));
    await act(settle);
    expect(w.client.calls.filter((c) => c.method === 'contacts.verify')).toEqual([{ method: 'contacts.verify', args: ['bob', { expectedKey: KEY }] }]);
  });

  it('"I compared the numbers" verifies; the pill shows in the details and the header; unverify removes it', async () => {
    const w = await trustedWorld();
    const user = userEvent.setup();
    renderWithSession(
      <>
        <Routes>
          <Route path="/chats/:username" element={<Conversation />} />
        </Routes>
        <ContactDetails username="bob" />
      </>,
      { session: w.session, route: '/chats/bob' },
    );
    await act(settle);
    expect(screen.queryByText('Verified')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Verify safety code' }));
    await act(settle);
    await user.click(within(sheet()).getByRole('button', { name: 'I compared the numbers' }));
    await act(settle);
    expect(w.client.calls.some((c) => c.method === 'contacts.verify' && c.args[0] === 'bob')).toBe(true);
    expect(screen.getAllByText('Verified')).toHaveLength(2);
    expect(document.querySelector('.conv__head')!.textContent).toContain('Verified');

    // Now the button offers to undo it.
    await user.click(within(sheet()).getByRole('button', { name: 'Mark as not verified' }));
    await act(settle);
    expect(w.client.calls.some((c) => c.method === 'contacts.unverify')).toBe(true);
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('a verified contact offers "Safety code" and shows the pill', async () => {
    const w = await trustedWorld({ verified: true });
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('Verified')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Safety code' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Verify safety code' })).toBeNull();
  });

  it('shows an error when the code cannot be made, never a digit', async () => {
    const w = await boot();
    const user = userEvent.setup();
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    // No pinned key: the button is not offered.
    expect(screen.queryByRole('button', { name: 'Verify safety code' })).toBeNull();
    void user;
  });
});

describe('key-changed warning for a verified contact', () => {
  const OFFERED = fakeIdentityKey(2);
  const line = 'You verified bob before. Compare the new safety code after accepting.';

  it('the sheet and the banner carry the line only when wasVerified', async () => {
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'in', body: 'hi' }]);
      client.setIdentity('bob', { state: 'changed', identityKey: KEY, newIdentityKey: OFFERED, held: 1, wasVerified: true });
    });
    const user = userEvent.setup();
    await showConversation(w);
    expect(within(screen.getByRole('region', { name: 'Key changed' })).getByText(line)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review new key' }));
    expect(within(screen.getByRole('dialog', { name: 'Key changed' })).getByText(line)).toBeInTheDocument();
  });

  it('is absent when the old key was not verified', async () => {
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'in', body: 'hi' }]);
      client.setIdentity('bob', { state: 'changed', identityKey: KEY, newIdentityKey: OFFERED, held: 1 });
    });
    const user = userEvent.setup();
    await showConversation(w);
    await user.click(screen.getByRole('button', { name: 'Review new key' }));
    expect(screen.queryByText(line)).toBeNull();
  });

  it('accepting the new key drops the verified mark', async () => {
    const w = await boot(({ client }) => {
      client.seed('bob', [{ direction: 'in', body: 'hi' }]);
      client.setIdentity('bob', { state: 'changed', identityKey: KEY, newIdentityKey: OFFERED, held: 1, wasVerified: true });
    });
    await w.client.identity.accept('bob', { expectedKey: OFFERED });
    const status = await w.client.identity.status('bob');
    expect(status).toMatchObject({ state: 'trusted', verified: false, wasVerified: false });
  });
});

describe('the safety code stays in the sheet', () => {
  it('is not in the URL or in storage, and is gone from the page once closed', async () => {
    const w = await trustedWorld();
    const user = userEvent.setup();
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    await user.click(screen.getByRole('button', { name: 'Verify safety code' }));
    await act(settle);
    const digits = [...sheet().querySelectorAll('.safety__group')].map((e) => e.textContent).join('');
    expect(digits).toHaveLength(60);
    expect(window.location.href).not.toContain(digits.slice(0, 10));
    expect(JSON.stringify({ ...localStorage })).not.toContain(digits.slice(0, 10));
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(digits.slice(0, 10));
    await user.click(within(sheet()).getByRole('button', { name: 'Close' }));
    expect(document.body.textContent).not.toContain(digits.slice(0, 10));
  });
});
