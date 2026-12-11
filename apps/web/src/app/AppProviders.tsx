import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { SessionContext } from './hooks';
import type { Session } from './session';

/** What screens ask of the app around them (the boot owns the tab lock and the store). */
export interface AppActions {
  /** "Erase this browser" (spec §4.4); resolves only if the page does not reload. */
  erase(): Promise<void>;
  /** "Use Orbit here" on the other-tab screen. */
  useHere(): void;
  /** Start again after a failure (reloads once a session exists). */
  retry(): void;
}

const AppActionsContext = createContext<AppActions | null>(null);

export function useAppActions(): AppActions {
  const actions = useContext(AppActionsContext);
  if (actions === null) throw new Error('useAppActions needs AppProviders');
  return actions;
}

/** The providers every screen below the boot relies on: the session and the app actions. */
export function AppProviders({ session, actions, children }: { session: Session; actions: AppActions; children: ReactNode }): JSX.Element {
  return (
    <SessionContext.Provider value={session}>
      <AppActionsContext.Provider value={actions}>{children}</AppActionsContext.Provider>
    </SessionContext.Provider>
  );
}
