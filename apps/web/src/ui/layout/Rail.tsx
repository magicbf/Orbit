import type { JSX } from 'react';
import { Logo } from '../brand/Logo';
import { NAV_ITEMS, NavLinkItem } from './nav';

/**
 * The navigation rail of tablet and desktop (the mockups' left column): the app mark, then Chats and Devices, with
 * Settings at the foot. Icon buttons of 50 px; the labels are visually hidden text (and a tooltip).
 */
export function Rail(): JSX.Element {
  const [chats, devices, settings] = NAV_ITEMS;
  return (
    <nav className="frame__rail safe-top safe-bottom" aria-label="Main">
      <Logo variant="mark" size={36} label="" />
      <ul className="frame__rail-items">
        <li>
          <NavLinkItem item={chats} labelClass="sr-only" tooltip />
        </li>
        <li>
          <NavLinkItem item={devices} labelClass="sr-only" tooltip />
        </li>
        <li className="frame__rail-foot">
          <NavLinkItem item={settings} labelClass="sr-only" tooltip />
        </li>
      </ul>
    </nav>
  );
}
