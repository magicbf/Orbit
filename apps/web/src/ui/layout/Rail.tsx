import type { JSX } from 'react';
import { Logo } from '../brand/Logo';
import { NAV_ITEMS, NavLinkItem, type NavItem } from './nav';

/**
 * The navigation rail of tablet and desktop (the mockups' left column): the app mark, then Chats and Devices (not Requests: a section above the chats lists them), with
 * Settings at the foot. Icon buttons of 50 px; the labels are visually hidden text (and a tooltip).
 */
export function Rail(): JSX.Element {
  const item = (key: NavItem['key']): NavItem => NAV_ITEMS.find((i) => i.key === key)!;
  const chats = item('chats');
  const devices = item('devices');
  const settings = item('settings');
  return (
    <nav className="frame__rail" aria-label="Main">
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
