import { act, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fingerprint } from '../src/app/fingerprint';
import { ContactDetails } from '../src/screens/ContactDetails';
import { fakeIdentityKey } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import { boot, settle } from './conversation-world';

const GROUPS = /^[0-9a-f]{8}( [0-9a-f]{8}){4}$/;

describe('contact details', () => {
  it('show the state and the pinned fingerprint in five groups', async () => {
    const w = await boot(({ client }) => client.setIdentity('bob', { state: 'trusted', identityKey: fakeIdentityKey(7), held: 0 }));
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('@bob')).toBeInTheDocument();
    expect(screen.getByText('Key pinned on first message')).toBeInTheDocument();
    const fp = document.querySelector('.fp__value')!.textContent!;
    expect(fp).toMatch(GROUPS);
    expect(fp).toBe(fingerprint(fakeIdentityKey(7)));
  });

  it('unpinned shows "No key yet"', async () => {
    const w = await boot();
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('No key yet')).toBeInTheDocument();
    expect(document.querySelector('.fp__value')).toBeNull();
  });

  it('a changed contact says "Key changed"', async () => {
    const w = await boot(({ client }) => client.setIdentity('bob', { state: 'changed', held: 1 }));
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('Key changed')).toBeInTheDocument();
  });

  it('a blocked name or a request offers no safety code', async () => {
    const w = await boot(({ client }) => {
      client.seedBlocked('bob');
      client.receiveRequest('carol', 'hi');
    });
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('Blocked')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /safety code/i })).toBeNull();
    renderWithSession(<ContactDetails username="carol" />, { session: w.session });
    await act(settle);
    expect(screen.getByText('Message request')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /safety code/i })).toBeNull();
  });

  it('as a sheet it is a dialog that moves focus in and closes with its button', async () => {
    const w = await boot();
    let closed = 0;
    renderWithSession(<ContactDetails username="bob" onClose={() => (closed += 1)} />, { session: w.session });
    await act(settle);
    const dialog = screen.getByRole('dialog', { name: 'Contact details' });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    within(dialog).getByRole('button', { name: 'Close' }).click();
    expect(closed).toBe(1);
  });

  it('shows no raw key bytes, only fingerprints', async () => {
    const key = fakeIdentityKey(3);
    const w = await boot(({ client }) => client.setIdentity('bob', { state: 'trusted', identityKey: key, held: 0 }));
    renderWithSession(<ContactDetails username="bob" />, { session: w.session });
    await act(settle);
    expect(document.body.textContent).not.toContain(key);
  });
});
