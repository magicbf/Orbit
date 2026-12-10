import { useEffect, useRef, type JSX, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '../brand/Logo';
import { Stars } from '../brand/Stars';
import { Button, buttonClass } from '../Button';
import { IconBack, IconClose } from '../icons';
import { Rail } from './Rail';
import { TabBar } from './TabBar';
import { useKeyboardInset, useLayout, type Layout } from './useLayout';

export interface AppFrameProps {
  /** The left column: the chat list (or the Devices / Settings page on a phone). */
  list: ReactNode;
  /** The conversation (or another page beside the list); `null` when nothing is open. */
  main: ReactNode | null;
  /** The contact details column. */
  details?: ReactNode;
  /** Phone and tablet: show the details (a full-screen sheet on a phone, a panel sliding in on a tablet). */
  detailsOpen?: boolean;
  /** Overrides the viewport's layout (tests, previews). */
  layout?: Layout;
  /** Phone and tablet: a Close control on the details, calling this. */
  onCloseDetails?: () => void;
  /** Phone: where the back control of `main` goes (default `/`, the chat list). */
  backTo?: string;
}

/** Props of a pane that is mounted but not shown: out of the accessibility tree and the tab order, state kept. */
function away(hidden: boolean): { 'aria-hidden'?: true; inert?: boolean } {
  return hidden ? { 'aria-hidden': true, inert: true } : {};
}

/**
 * The responsive frame of the signed-in app (spec §4.6). Phone (< 700 px): one pane at a time (the list with the
 * bottom tab bar, else the conversation full screen with a back control, else the details as a full-screen sheet).
 * Tablet (700 to 1200 px): rail, list and conversation; the details slide in over the conversation on demand. Desktop
 * (> 1200 px): rail, list, conversation and details.
 *
 * Every pane keeps the same place in the tree in every layout and is hidden rather than unmounted, so crossing a
 * breakpoint (rotating a tablet, resizing a window) keeps the conversation's state, its draft and scroll position. On a
 * phone the frame shrinks by the on-screen keyboard (`useKeyboardInset`, set as `--keyboard-inset` through the CSSOM,
 * which CSP `style-src 'self'` allows), so the composer at the foot of `main` stays above it.
 */
export function AppFrame({
  list,
  main,
  details,
  detailsOpen = false,
  layout: forced,
  onCloseDetails,
  backTo = '/',
}: AppFrameProps): JSX.Element {
  const viewport = useLayout();
  const layout = forced ?? viewport;
  const phone = layout === 'phone';
  const hasDetails = details !== undefined;

  const ref = useRef<HTMLDivElement>(null);
  const keyboard = useKeyboardInset();
  const inset = phone ? keyboard : 0;
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    if (inset > 0) el.style.setProperty('--keyboard-inset', `${inset}px`);
    else el.style.removeProperty('--keyboard-inset');
  }, [inset]);

  // Which panes show. Phone: exactly one.
  const detailsShown = hasDetails && (layout === 'desktop' || detailsOpen);
  const phonePane = detailsShown ? 'details' : main !== null ? 'main' : 'list';
  const listShown = !phone || phonePane === 'list';
  const mainShown = phone ? phonePane === 'main' : true;

  return (
    <div
      ref={ref}
      className={`frame frame--${layout}${hasDetails ? ' frame--with-details' : ''}`}
      data-keyboard={inset > 0 ? '' : undefined}
    >
      {phone ? null : <Rail />}
      <div className="frame__list" {...away(!listShown)}>
        {list}
      </div>
      <main className="frame__main orbit-sky" {...away(!mainShown)}>
        <Stars />
        {phone && main !== null ? (
          <Link to={backTo} className={`${buttonClass({ variant: 'ghost', icon: true })} frame__back`} aria-label="Back to chats">
            <IconBack />
          </Link>
        ) : null}
        {main ?? (
          <div className="frame__empty">
            <Logo variant="mark" size={88} label="" />
          </div>
        )}
      </main>
      {hasDetails ? (
        <aside
          className={`frame__details${detailsShown ? ' frame__details--open' : ''}`}
          aria-label="Details"
          {...away(!detailsShown)}
        >
          {onCloseDetails !== undefined && layout !== 'desktop' ? (
            <Button variant="ghost" icon className="frame__details-close" aria-label="Close details" onClick={onCloseDetails}>
              <IconClose />
            </Button>
          ) : null}
          {details}
        </aside>
      ) : null}
      {phone && phonePane === 'list' ? <TabBar /> : null}
    </div>
  );
}
