import type { JSX } from 'react';
import { NAV_ITEMS, NavLinkItem } from './nav';

/** The phone's bottom tab bar (the mockup): icon over label, the current tab tinted; clear of the home indicator. */
export function TabBar(): JSX.Element {
  return (
    <nav className="frame__tabbar" aria-label="Main">
      <ul className="frame__tabbar-items">
        {NAV_ITEMS.map((item) => (
          <li key={item.key}>
            <NavLinkItem item={item} labelClass="frame__nav-label" />
          </li>
        ))}
      </ul>
    </nav>
  );
}
