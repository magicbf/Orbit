import { useRef, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { Button, buttonClass } from '../ui/Button';
import { useFocusTrap } from '../ui/useFocusTrap';

export interface PhotoViewerProps {
  /** The object URL of the photo (owned by the caller, which revokes it). */
  url: string;
  alt: string;
  /** When the message was sent (names the saved file). */
  at: number;
  onClose(): void;
}

const two = (n: number): string => String(n).padStart(2, '0');

/** `orbit-photo-YYYY-MM-DD.jpg`, the local date of the message. */
export function photoFileName(at: number): string {
  const d = new Date(at);
  return `orbit-photo-${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}.jpg`;
}

/** The photo full screen, with Save (a download link) and Close. Focus is trapped; Escape closes. */
export function PhotoViewer({ url, alt, at, onClose }: PhotoViewerProps): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, { onEscape: onClose });
  return createPortal(
    <div ref={ref} className="photo-viewer" role="dialog" aria-modal="true" aria-label="Photo">
      <img className="photo-viewer__img" src={url} alt={alt} />
      <div className="photo-viewer__actions">
        <a className={buttonClass()} href={url} download={photoFileName(at)}>
          Save
        </a>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>,
    document.body,
  );
}
