import { useEffect, useSyncExternalStore, type JSX } from 'react';
import { BootFailed } from '../screens/BootFailed';
import { OtherTab } from '../screens/OtherTab';
import { Splash } from '../screens/Splash';
import { StorageUnreadable } from '../screens/StorageUnreadable';
import { watchDocument } from './appearance';
import { AppProviders, useAppActions } from './AppProviders';
import type { Boot } from './boot';
import { useSessionState } from './hooks';
import { AppRoutes } from './routes';

/** The tab title carries the unread total (spec §4.9). */
export function documentTitle(unreadTotal: number): string {
  return unreadTotal > 0 ? `(${unreadTotal}) Orbit` : 'Orbit';
}

/** The app once a session exists: the phase screens, or the routes; the title follows the unread total. */
export function AppShell(): JSX.Element {
  const state = useSessionState();
  const actions = useAppActions();
  useEffect(() => {
    document.title = documentTitle(state.unreadTotal);
  }, [state.unreadTotal]);

  switch (state.phase) {
    case 'booting':
      return <Splash />;
    case 'other_tab':
      return <OtherTab onUseHere={actions.useHere} />;
    case 'storage_unreadable':
      return <StorageUnreadable reason={state.unreadableReason ?? 'decrypt_failed'} onErase={actions.erase} onRetry={actions.retry} />;
    default:
      return <AppRoutes />;
  }
}

/** The whole app, driven by the boot (main.tsx wraps it in a `BrowserRouter`). */
export function App({ boot }: { boot: Boot }): JSX.Element {
  // Appearance follows the system theme and other tabs; `data-hidden` pauses the galaxy effects in a hidden tab.
  useEffect(() => watchDocument(window), []);
  const state = useSyncExternalStore(boot.subscribe, boot.getSnapshot);

  switch (state.status) {
    case 'starting':
      return <Splash />;
    case 'waiting':
      return <OtherTab onUseHere={boot.useHere} />;
    case 'unreadable':
      return <StorageUnreadable reason={state.reason} onErase={boot.erase} onRetry={boot.retry} />;
    case 'failed':
      return <BootFailed reason={state.reason} onRetry={boot.retry} />;
    case 'ready':
      return (
        <AppProviders session={state.session} actions={boot}>
          <AppShell />
        </AppProviders>
      );
  }
}
