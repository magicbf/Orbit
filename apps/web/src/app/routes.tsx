import { normalizeUsername } from '@orbit/protocol';
import { useState, type JSX } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useMatch, useOutletContext } from 'react-router';
import { ChatList } from '../screens/ChatList';
import { ContactDetails } from '../screens/ContactDetails';
import { Conversation } from '../screens/Conversation';
import { CreateAccount } from '../screens/CreateAccount';
import { Devices } from '../screens/Devices';
import { LinkThisBrowser } from '../screens/LinkThisBrowser';
import { NotFound } from '../screens/NotFound';
import { Recover } from '../screens/Recover';
import { RequestView } from '../screens/RequestView';
import { Requests } from '../screens/Requests';
import { Settings } from '../screens/Settings';
import { SignIn } from '../screens/SignIn';
import { AppFrame } from '../ui/layout/AppFrame';
import { useLayout } from '../ui/layout/useLayout';
import { useSessionState } from './hooks';

/** A page of the signed-in app that a signed-out visit to it may come back to after sign-in. */
const REMEMBERABLE = /^\/(?:chats\/[A-Za-z0-9_]{3,32}|requests(?:\/[A-Za-z0-9_]{3,32})?|devices|settings)$/;

/**
 * Where a signed-out visit came from (`state.from` of the redirect to sign-in), if it names a page of the app. Only a
 * path ever travels there: the URL stays free of anything else, and so does the history state.
 */
function rememberedPath(state: unknown): string | null {
  const from = typeof state === 'object' && state !== null ? (state as { from?: unknown }).from : undefined;
  return typeof from === 'string' && REMEMBERABLE.test(from) ? from : null;
}

interface FrameContext {
  /** Shows the contact details button of the conversation (not on a desktop, where the column is always there). */
  onToggleDetails: (() => void) | undefined;
  detailsOpen: boolean;
  /** The conversation owns the screen's h1 when the chat list is hidden (phone). */
  titleLevel: 1 | 2;
}

function ConversationRoute(): JSX.Element {
  const { onToggleDetails, detailsOpen, titleLevel } = useOutletContext<FrameContext>();
  return <Conversation {...(onToggleDetails === undefined ? {} : { onToggleDetails })} detailsOpen={detailsOpen} titleLevel={titleLevel} />;
}

function RequestsRoute(): JSX.Element {
  const { titleLevel } = useOutletContext<FrameContext>();
  return <Requests titleLevel={titleLevel} />;
}

function RequestRoute(): JSX.Element {
  const { titleLevel } = useOutletContext<FrameContext>();
  return <RequestView titleLevel={titleLevel} />;
}

/**
 * The signed-in app inside the responsive frame (spec §4.6): the chat list, and beside it (or instead of it, on a phone)
 * the conversation, Devices or Settings; the contact details beside a conversation (a column on a desktop, a panel on a
 * tablet, a sheet on a phone). The frame, and with it the chat list, stays mounted while the page inside changes.
 */
function SignedInFrame(): JSX.Element {
  const layout = useLayout();
  const phone = layout === 'phone';
  const { pathname } = useLocation();
  const { username: me } = useSessionState();
  const chatMatch = useMatch('/chats/:username');
  const chat = normalizeUsername(chatMatch?.params.username ?? '');
  const contact = chat !== null && chat !== me ? chat : null;
  // The details are open for one contact at a time: another conversation starts closed.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const detailsOpen = contact !== null && openFor === contact;

  const requestMatch = useMatch('/requests/:username');
  // `/requests` is a page of a phone (the Requests tab); wider layouts list requests above the chats instead.
  const onPage = pathname === '/devices' || pathname === '/settings' || (phone && pathname === '/requests');
  const context: FrameContext = {
    onToggleDetails: contact === null || layout === 'desktop' ? undefined : () => setOpenFor(detailsOpen ? null : contact),
    detailsOpen,
    titleLevel: phone ? 1 : 2,
  };
  const outlet = <Outlet context={context} />;
  const hasMain = onPage || chatMatch !== null || requestMatch !== null;

  return (
    <>
      <AppFrame
        // A page takes the whole list column on a phone; elsewhere it sits beside the list, which then is not the h1.
        list={onPage && phone ? outlet : <ChatList titleLevel={onPage ? 2 : 1} />}
        main={hasMain && !(onPage && phone) ? outlet : null}
        {...(contact !== null && !phone ? { details: <ContactDetails username={contact} /> } : {})}
        {...(requestMatch !== null ? { backTo: '/requests' } : {})}
        detailsOpen={!phone && detailsOpen}
        onCloseDetails={() => setOpenFor(null)}
      />
      {phone && contact !== null && detailsOpen ? <ContactDetails username={contact} onClose={() => setOpenFor(null)} /> : null}
    </>
  );
}

/**
 * Everything under the frame. Signed in: the frame (and a path remembered from a sign-in redirect is opened from `/`).
 * Otherwise only `/` exists: the sign-in, or the sign-up that is being resumed; the page asked for is remembered.
 */
function FrameGate(): JSX.Element {
  const { phase } = useSessionState();
  const { pathname, state } = useLocation();
  if (phase === 'signed_in') {
    const from = rememberedPath(state);
    return pathname === '/' && from !== null ? <Navigate to={from} replace /> : <SignedInFrame />;
  }
  if (pathname !== '/') return <Navigate to="/" replace state={{ from: pathname }} />;
  return phase === 'pending_signup' ? <Navigate to="/create" replace /> : <SignIn />;
}

/**
 * The URL table (spec §4.1): `/` (sign-in when signed out, the chat list when signed in), `/create`, `/recover`,
 * `/chats/:username`, `/requests`, `/requests/:username`, `/devices`, `/settings`, anything else NotFound. Rendered for the phases `signed_out`,
 * `pending_signup`, `awaiting_identity` (every URL shows "Link this browser") and `signed_in`; the shell shows the other phases' screens itself.
 */
export function AppRoutes(): JSX.Element {
  const { phase } = useSessionState();
  // Signed in without the identity: whatever the URL, the only way on is to link this browser or use the recovery code.
  if (phase === 'awaiting_identity') return <LinkThisBrowser />;
  return (
    <Routes>
      <Route element={<FrameGate />}>
        <Route index element={null} />
        <Route path="/chats/:username" element={<ConversationRoute />} />
        <Route path="/requests" element={<RequestsRoute />} />
        <Route path="/requests/:username" element={<RequestRoute />} />
        <Route path="/devices" element={<Devices />} />
        <Route path="/settings" element={<Settings />} />
      </Route>
      <Route path="/create" element={phase === 'signed_in' ? <Navigate to="/" replace /> : <CreateAccount />} />
      <Route path="/recover" element={phase === 'signed_in' ? <Navigate to="/" replace /> : phase === 'pending_signup' ? <Navigate to="/create" replace /> : <Recover />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
