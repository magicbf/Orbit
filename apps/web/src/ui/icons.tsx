import type { JSX, ReactNode } from 'react';

/**
 * Line icons drawn on a 24 px grid with `currentColor` strokes (the mockups' set). Decorative by default
 * (`aria-hidden`); with a `label` an icon is an image with that name, for an icon that stands alone.
 */
export interface IconProps {
  /** Rendered width and height in px (default 22). */
  size?: number;
  /** Accessible name; leave out when visible text next to the icon says the same. */
  label?: string;
  className?: string;
}

function Icon({ size = 22, label, className, children }: IconProps & { children: ReactNode }): JSX.Element {
  const a11y = label === undefined ? { 'aria-hidden': true as const } : { role: 'img', 'aria-label': label };
  return (
    <svg
      className={className === undefined ? 'icon' : `icon ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      {...a11y}
    >
      {children}
    </svg>
  );
}

export function IconChats(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V17H6.5A2.5 2.5 0 0 1 4 14.5z" />
    </Icon>
  );
}

export function IconRequests(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M4.5 6.5h15v11h-15z" />
      <path d="M4.5 7l7.5 6 7.5-6" />
    </Icon>
  );
}

export function IconDevices(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <rect x="3" y="5" width="13" height="10" rx="2" />
      <path d="M7 19h5" />
      <rect x="17" y="9" width="4.5" height="10" rx="1.4" />
    </Icon>
  );
}

export function IconSettings(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6L18 18M6 18l1.4-1.4M16.6 7.4L18 6" />
    </Icon>
  );
}

export function IconBack(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M14.5 5.5L8 12l6.5 6.5" />
    </Icon>
  );
}

export function IconClose(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
    </Icon>
  );
}

export function IconInfo(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5" />
      <path d="M12 8h.01" />
    </Icon>
  );
}

export function IconPlus(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 5v14M5 12h14" />
    </Icon>
  );
}

export function IconSend(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M20 4L9.5 14.5" />
      <path d="M20 4l-6.5 16-4-5.5L4 10.5z" />
    </Icon>
  );
}

export function IconPhoto(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="M4 17l5-4.5 3.5 3 3-2.5L20 16" />
    </Icon>
  );
}

export function IconSearch(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </Icon>
  );
}

export function IconLock(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <rect x="5" y="10.5" width="14" height="9.5" rx="2.5" />
      <path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />
    </Icon>
  );
}

export function IconShield(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M12 3.5l7 2.8v5.2c0 4.3-3 7.7-7 9-4-1.3-7-4.7-7-9V6.3z" />
      <path d="M9 12l2.2 2.2L15.5 10" />
    </Icon>
  );
}

export function IconEye(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="3" />
    </Icon>
  );
}

export function IconEyeOff(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M4 4l16 16" />
      <path d="M10.6 6.6A9.6 9.6 0 0 1 12 6.5c6 0 9.5 5.5 9.5 5.5a16.4 16.4 0 0 1-3 3.5M6.6 7.7C4 9.4 2.5 12 2.5 12S6 18.5 12 18.5c1.6 0 3-.4 4.3-1" />
      <path d="M9.9 10a3 3 0 0 0 4.1 4.1" />
    </Icon>
  );
}

export function IconClock(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Icon>
  );
}

export function IconCheck(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Icon>
  );
}

export function IconAlert(props: IconProps): JSX.Element {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5v5" />
      <path d="M12 16h.01" />
    </Icon>
  );
}
