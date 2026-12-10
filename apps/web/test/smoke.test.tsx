import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';
import type { Boot, BootState } from '../src/app/boot';

describe('web smoke', () => {
  it('renders the app shell (the splash while booting)', () => {
    const starting: BootState = { status: 'starting' };
    const boot: Boot = {
      getSnapshot: () => starting,
      subscribe: () => () => {},
      start: () => {},
      retry: () => {},
      useHere: () => {},
      erase: () => Promise.resolve(),
    };
    render(
      <MemoryRouter>
        <App boot={boot} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Opening Orbit');
  });
});
