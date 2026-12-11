import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE =
  'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export interface FocusTrapOptions {
  /** Called on Escape (the hook prevents the key's default); leave out for a trap that Escape does not close. */
  onEscape?: () => void;
  /**
   * Focused on mount: an element ref, or a selector matched inside the container. Default (or when it matches nothing)
   * the first focusable element inside the container, else the container itself.
   */
  initialFocus?: RefObject<HTMLElement | null> | string;
}

/**
 * The keyboard behaviour of a modal (dialogs, sheets): focus moves into `container` on mount, Tab and Shift+Tab wrap
 * inside it, Escape calls `onEscape`, and focus returns on unmount to the element that had it before (unless something else has taken focus by then). The keys are
 * handled on the document, not the container, so they still work when focus fell to the body (a button that was just
 * disabled). Mount the hook with the modal: it runs once per mount.
 */
export function useFocusTrap(container: RefObject<HTMLElement | null>, options: FocusTrapOptions = {}): void {
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = container.current;
    const wanted = optionsRef.current.initialFocus;
    const chosen = typeof wanted === 'string' ? (root?.querySelector<HTMLElement>(wanted) ?? null) : (wanted?.current ?? null);
    const initial = chosen ?? root?.querySelector<HTMLElement>(FOCUSABLE) ?? root;
    initial?.focus();
    return () => {
      // Back to where focus was before, unless the page already moved it elsewhere while the modal closed (a
      // conversation opened by "Start chat" focusing its composer): then it stays there. Focus on the body (the modal's
      // element was removed) or still inside the modal means nothing has taken it.
      const active = document.activeElement;
      const free = active === null || active === document.body || root?.contains(active) === true;
      if (free && previous?.isConnected === true) previous.focus();
    };
  }, [container]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const root = container.current;
      if (root === null) return;
      if (e.key === 'Escape') {
        const onEscape = optionsRef.current.onEscape;
        if (onEscape === undefined) return;
        e.preventDefault();
        onEscape();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const first = items[0];
      const last = items.at(-1);
      if (first === undefined || last === undefined) {
        e.preventDefault();
        return;
      }
      const active = document.activeElement;
      const inside = active !== null && root.contains(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [container]);
}
