import type { JSX, ReactNode } from 'react';
import { Navigate, Route, Routes, useParams } from 'react-router';
import { CreateAccount } from '../screens/CreateAccount';
import { NotFound } from '../screens/NotFound';
import { SignIn } from '../screens/SignIn';
import { useSessionState } from './hooks';

/**
 * A screen that a later task builds (sign-in, create account, chats, conversation, devices, settings): its title, so
 * the route table can be checked now.
 */
function Pending({ title }: { title: string }): JSX.Element {
  return (
    <main className="pending-screen">
      <h1>{title}</h1>
    </main>
  );
}

function ConversationPending(): JSX.Element {
  const { username = '' } = useParams();
  return <Pending title={username} />;
}

/** Pages of a signed-in account; otherwise the start page (sign-in, or the sign-up being resumed). */
function SignedIn({ children }: { children: ReactNode }): JSX.Element {
  const { phase } = useSessionState();
  return phase === 'signed_in' ? <>{children}</> : <Navigate to="/" replace />;
}

/**
 * The URL table (spec §4.1): `/` (sign-in when signed out, the chat list when signed in), `/create`,
 * `/chats/:username`, `/devices`, `/settings`, anything else NotFound. Rendered for the phases `signed_out`,
 * `pending_signup` and `signed_in`; the shell shows the other phases' screens itself.
 */
export function AppRoutes(): JSX.Element {
  const { phase } = useSessionState();
  const home =
    phase === 'signed_in' ? (
      <Pending title="Chats" />
    ) : phase === 'pending_signup' ? (
      <Navigate to="/create" replace />
    ) : (
      <SignIn />
    );
  return (
    <Routes>
      <Route path="/" element={home} />
      <Route path="/create" element={phase === 'signed_in' ? <Navigate to="/" replace /> : <CreateAccount />} />
      <Route
        path="/chats/:username"
        element={
          <SignedIn>
            <ConversationPending />
          </SignedIn>
        }
      />
      <Route
        path="/devices"
        element={
          <SignedIn>
            <Pending title="Devices" />
          </SignedIn>
        }
      />
      <Route
        path="/settings"
        element={
          <SignedIn>
            <Pending title="Settings" />
          </SignedIn>
        }
      />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
