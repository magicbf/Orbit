import { useId, useRef, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './Button';
import { IconClose } from './icons';
import { useFocusTrap } from './useFocusTrap';

export interface SheetProps {
  open: boolean;
  /** Escape, the Close button and a click on the backdrop call it. */
  onClose(): void;
  /** The heading, also the dialog's accessible name. */
  title: string;
  /** Text under the title, linked as the dialog's description. */
  description?: string;
  children: ReactNode;
}

/**
 * A modal sheet (contact details on a phone, key-changed notice, new chat): full screen under 700 px, a raised card
 * centred above that. Focus moves in, Tab wraps inside it, Escape closes it and focus goes back to where it was. The
 * padding follows the safe areas (notch, home indicator).
 */
export function Sheet({ open, ...props }: SheetProps): JSX.Element | null {
  if (!open) return null;
  return createPortal(<SheetBody {...props} />, document.body);
}

function SheetBody({ onClose, title, description, children }: Omit<SheetProps, 'open'>): JSX.Element {
  const id = useId();
  const titleId = `${id}-title`;
  const descId = `${id}-desc`;
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, { onEscape: onClose });

  return (
    <div
      className="sheet-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description === undefined ? undefined : descId}
      >
        <header className="sheet__head">
          <h2 id={titleId} className="sheet__title">
            {title}
          </h2>
          <Button variant="ghost" icon aria-label="Close" onClick={onClose}>
            <IconClose />
          </Button>
        </header>
        {description === undefined ? null : (
          <p id={descId} className="sheet__desc">
            {description}
          </p>
        )}
        <div className="sheet__body">{children}</div>
      </div>
    </div>
  );
}
