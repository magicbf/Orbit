import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { Avatar, avatarHue, avatarInitials, AVATAR_HUES } from '../src/ui/Avatar';

describe('avatarHue', () => {
  it('is deterministic per username, and case does not matter', () => {
    expect(avatarHue('maya')).toBe(avatarHue('maya'));
    expect(avatarHue('Maya')).toBe(avatarHue('maya'));
    expect(AVATAR_HUES).toContain(avatarHue('maya'));
  });

  it('is different for different names', () => {
    expect(avatarHue('maya')).not.toBe(avatarHue('jonas'));
    const names = ['maya', 'jonas', 'aiko', 'sam_vega', 'leo', 'design', 'family', 'orbit', 'ada', 'grace'];
    const hues = new Set(names.map(avatarHue));
    expect(hues.size).toBeGreaterThanOrEqual(6);
  });

  it('spreads many names over every hue', () => {
    const hues = new Set(Array.from({ length: 400 }, (_, i) => avatarHue(`user${i}`)));
    expect(hues.size).toBe(AVATAR_HUES.length);
  });
});

describe('avatarInitials', () => {
  it('takes the first one or two characters, upper-cased', () => {
    expect(avatarInitials('maya')).toBe('MA');
    expect(avatarInitials('x')).toBe('X');
    expect(avatarInitials('r2d2')).toBe('R2');
  });

  it('takes the first letter of the first two parts of a name with underscores', () => {
    expect(avatarInitials('maya_chen')).toBe('MC');
    expect(avatarInitials('_sam__vega_')).toBe('SV');
  });
});

describe('<Avatar />', () => {
  it('shows the initials on the hue class of the username, without inline styles', () => {
    const { container } = render(createElement(Avatar, { username: 'maya_chen', size: 44 }));
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveClass('avatar', `avatar--hue-${avatarHue('maya_chen')}`, 'avatar--s44');
    expect(el).toHaveTextContent('MC');
    expect(el.hasAttribute('style')).toBe(false);
    // Decorative: the name is next to it on every screen.
    expect(el).toHaveAttribute('aria-hidden', 'true');
  });

  it('snaps an unusual size to the nearest supported one', () => {
    render(createElement('div', { 'data-testid': 'box' }, createElement(Avatar, { username: 'maya', size: 50 })));
    expect(screen.getByTestId('box').firstElementChild).toHaveClass('avatar--s56');
  });
});

describe('avatar CSS', () => {
  it('has a plain background-color fallback before the OKLCH gradient', async () => {
    const css = (await import('../src/styles/components.css?raw')).default;
    const block = /\.avatar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    const fallback = block.search(/background-color:\s*#[0-9a-f]{6}/i);
    const gradient = block.search(/background(?:-image)?:\s*linear-gradient\([^;]*oklch/);
    expect(fallback).toBeGreaterThanOrEqual(0);
    expect(gradient).toBeGreaterThan(fallback);
  });
});
