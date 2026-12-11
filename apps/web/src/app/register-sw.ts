/** Where the worker script lives: the origin root, so that its scope covers the whole app. */
export const SW_URL = '/sw.js';

/**
 * Registers the service worker, in production builds only (the dev server serves no `/sw.js`, and a worker would
 * cache the Vite modules). Registration waits for the page to load so that it never competes with the first paint.
 * A new version waits until the user taps "Reload" in `UpdateToast`.
 */
export function registerServiceWorker(
  container: ServiceWorkerContainer | undefined = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker,
  enabled: boolean = import.meta.env.PROD,
): void {
  if (!enabled || container === undefined) return;
  const register = (): void => {
    // A failed registration only means no offline support; there is nothing the user could do about it.
    container.register(SW_URL).catch(() => undefined);
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
