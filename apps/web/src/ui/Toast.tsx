import { createContext, useCallback, useContext, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';

/** How long a toast stays on screen. */
export const TOAST_MS = 4000;

type ShowToast = (message: string) => void;

const ToastContext = createContext<ShowToast | null>(null);

/**
 * Short, non-blocking confirmations ("Copied", "Message deleted"). The region is a polite live region
 * (`role="status"`) that exists from the start, so screen readers announce each message without interrupting; one
 * message at a time, the newest replacing the last, cleared after `TOAST_MS`. Errors that need action belong in the
 * screen, not here.
 */
export function ToastProvider({ children }: { children: ReactNode }): JSX.Element {
  const [message, setMessage] = useState<{ text: string; key: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seq = useRef(0);

  const show = useCallback<ShowToast>((text) => {
    clearTimeout(timer.current);
    seq.current += 1;
    setMessage({ text, key: seq.current });
    timer.current = setTimeout(() => setMessage(null), TOAST_MS);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div className="toast-region safe-bottom" role="status" aria-live="polite">
        {message === null ? null : (
          <p key={message.key} className="toast">
            {message.text}
          </p>
        )}
      </div>
    </ToastContext.Provider>
  );
}

/** Shows a toast; needs a `ToastProvider` above. */
export function useToast(): ShowToast {
  const show = useContext(ToastContext);
  if (show === null) throw new Error('useToast needs a <ToastProvider> above it');
  return show;
}
