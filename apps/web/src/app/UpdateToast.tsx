import { useEffect, useRef, useState, type JSX } from 'react';
import { Button } from '../ui/Button';

export interface UpdateToastProps {
  /** The page's service worker container; tests pass a fake. */
  container?: ServiceWorkerContainer | undefined;
  /** Reloads the page; tests pass a spy. */
  reload?: () => void;
}

/**
 * "Update available, reload": shown when a new service worker has installed and waits. The new worker takes over only
 * on the user's click (a `skipWaiting` message), and the page reloads once it has; nothing changes under the user
 * before that. Self-contained: it finds the registration itself, so the app only mounts it.
 */
export function UpdateToast({
  container = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker,
  reload = () => window.location.reload(),
}: UpdateToastProps): JSX.Element {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [applying, setApplying] = useState(false);
  const clicked = useRef(false);
  const reloaded = useRef(false);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  useEffect(() => {
    if (container === undefined) return;
    let live = true;
    const watching: Array<() => void> = [];

    const watch = (registration: ServiceWorkerRegistration): void => {
      if (registration.waiting !== null) setWaiting(registration.waiting);
      const onUpdateFound = (): void => {
        const installing = registration.installing;
        if (installing === null) return;
        const onState = (): void => {
          // With no controller this is the first install, not an update.
          if (installing.state === 'installed' && container.controller !== null && live) setWaiting(installing);
        };
        installing.addEventListener('statechange', onState);
        watching.push(() => installing.removeEventListener('statechange', onState));
      };
      registration.addEventListener('updatefound', onUpdateFound);
      watching.push(() => registration.removeEventListener('updatefound', onUpdateFound));
    };

    void container.getRegistration().then((registration) => {
      if (live && registration !== undefined) watch(registration);
    });

    const onControllerChange = (): void => {
      if (!clicked.current || reloaded.current) return;
      reloaded.current = true;
      reloadRef.current();
    };
    container.addEventListener('controllerchange', onControllerChange);

    return () => {
      live = false;
      container.removeEventListener('controllerchange', onControllerChange);
      for (const stop of watching) stop();
    };
  }, [container]);

  const apply = (): void => {
    if (clicked.current || waiting === null) return;
    clicked.current = true;
    setApplying(true);
    waiting.postMessage({ type: 'skipWaiting' });
  };

  return (
    <div className="toast-region toast-region--action" role="status" aria-live="polite">
      {waiting === null ? null : (
        <div className="toast toast--action">
          <span>Update available</span>
          <Button variant="ghost" busy={applying} onClick={apply}>
            Reload
          </Button>
        </div>
      )}
    </div>
  );
}
