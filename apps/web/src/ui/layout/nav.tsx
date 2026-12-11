import type { JSX } from 'react';
import { Link, useLocation } from 'react-router';
import { useUnreadTotal } from '../../app/hooks';
import { UnreadBadge } from '../UnreadBadge';
import { IconChats, IconDevices, IconSettings, type IconProps } from '../icons';

/** The beta's three destinations (spec §4.6), in order. A conversation (`/chats/:username`) belongs to Chats. */
export const NAV_ITEMS = [
  { key: 'chats', label: 'Chats', to: '/', Icon: IconChats, matches: (p: string) => p === '/' || p.startsWith('/chats/') },
  { key: 'devices', label: 'Devices', to: '/devices', Icon: IconDevices, matches: (p: string) => p === '/devices' },
  { key: 'settings', label: 'Settings', to: '/settings', Icon: IconSettings, matches: (p: string) => p === '/settings' },
] as const satisfies readonly {
  key: string;
  label: string;
  to: string;
  Icon: (p: IconProps) => JSX.Element;
  matches: (path: string) => boolean;
}[];

export type NavItem = (typeof NAV_ITEMS)[number];

/** One destination link; the current one carries `aria-current="page"` and the accent. */
export function NavLinkItem({
  item,
  labelClass,
  tooltip = false,
}: {
  item: NavItem;
  labelClass: string;
  /** Show the label as a tooltip too (the rail, where the label is not visible). */
  tooltip?: boolean;
}): JSX.Element {
  const { pathname } = useLocation();
  const current = item.matches(pathname);
  const unread = useUnreadTotal();
  return (
    <Link
      to={item.to}
      className={current ? 'frame__nav-item frame__nav-item--current' : 'frame__nav-item'}
      aria-current={current ? 'page' : undefined}
      title={tooltip ? item.label : undefined}
    >
      <item.Icon size={23} />
      <span className={labelClass}>{item.label}</span>
      {item.key === 'chats' ? <UnreadBadge count={unread} className="badge--nav" /> : null}
    </Link>
  );
}
