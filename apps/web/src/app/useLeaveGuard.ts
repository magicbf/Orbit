import { useEffect, useRef } from 'react';

/**
 * While `active`, holds the page on the screen showing something that cannot be shown again (the authenticator secret,
 * the recovery code):
 *
 * - **Back** (`popstate`): on activation a copy of the current history entry is pushed (a sentinel), so Back lands on
 *   the same URL and the router keeps the screen mounted; the sentinel is pushed again and `onBack` runs (the screen
 *   explains). `useBlocker` is not available: the app uses `<BrowserRouter>`, not a data router.
 * - **Reload or closing the tab** (`beforeunload`): the browser asks first.
 *
 * The sentinel stays in the history after the guard ends; a later `navigate(..., { replace: true })` replaces it.
 */
export function useLeaveGuard(active: boolean, onBack: () => void): void {
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  });

  useEffect(() => {
    if (!active) return;
    const hold = (): void => window.history.pushState(window.history.state, '', window.location.href);
    const onPop = (): void => {
      hold();
      onBackRef.current();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      // Older browsers ask only when returnValue is set.
      e.returnValue = '';
    };
    hold();
    window.addEventListener('popstate', onPop);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, [active]);
}
