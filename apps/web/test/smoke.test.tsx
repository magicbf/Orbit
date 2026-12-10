import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { App } from '../src/app/App';

describe('web smoke', () => {
  it('renders the app shell', () => {
    render(<App />);
    expect(screen.getByText('Orbit')).toBeInTheDocument();
  });
});
