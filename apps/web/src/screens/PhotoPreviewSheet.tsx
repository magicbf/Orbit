import { TIMING } from '@orbit/client-core';
import { useEffect, useRef, useState, type JSX } from 'react';
import { describeError } from '../app/errors';
import { useSession } from '../app/hooks';
import { Button } from '../ui/Button';
import { Sheet } from '../ui/Sheet';
import { TextField } from '../ui/TextField';

export interface PhotoPreviewSheetProps {
  /** The (normalized) username the photo goes to. */
  username: string;
  /** The redrawn photo; the sheet is closed (not rendered) while it is null. */
  photo: { bytes: Uint8Array; width: number; height: number } | null;
  onClose(): void;
  /** Called just before the photo is handed to the session (the conversation scrolls to its own message). */
  onSending?: () => void;
  /** Called when that hand-over was rejected. */
  onSendFailed?: () => void;
}

/** Shows the photo to be sent with a caption field; Send queues it, Cancel and Escape drop it. */
export function PhotoPreviewSheet({ photo, ...rest }: PhotoPreviewSheetProps): JSX.Element | null {
  if (photo === null) return null;
  return <Preview photo={photo} {...rest} />;
}

function Preview({ username, photo, onClose, onSending, onSendFailed }: PhotoPreviewSheetProps & { photo: NonNullable<PhotoPreviewSheetProps['photo']> }): JSX.Element {
  const session = useSession();
  const [url, setUrl] = useState<string | null>(null);
  const [caption, setCaption] = useState('');
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const field = useRef<HTMLInputElement>(null);

  // The object URL lives as long as the sheet: it is revoked when the sheet closes.
  useEffect(() => {
    const made = URL.createObjectURL(new Blob([photo.bytes as BlobPart], { type: 'image/jpeg' }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [photo]);

  const text = caption.trimEnd();
  const over = text.length > TIMING.maxTextUnits;

  const send = async (): Promise<void> => {
    if (busy.current || over) return;
    busy.current = true;
    setError(null);
    onSending?.();
    try {
      await session.sendPhoto(username, photo, text);
      onClose();
    } catch (e) {
      onSendFailed?.();
      setError(describeError(e));
    } finally {
      busy.current = false;
    }
  };

  return (
    <Sheet open onClose={onClose} title="Send photo" initialFocus={field}>
      <form
        className="photo-preview"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {url === null ? null : <img className="photo-preview__image" src={url} width={photo.width} height={photo.height} alt="The photo to send" />}
        <TextField
          ref={field}
          label="Add a caption"
          placeholder="Add a caption"
          value={caption}
          autoComplete="off"
          dir="auto"
          error={over ? 'This caption is too long.' : null}
          onChange={(e) => {
            setCaption(e.target.value);
            setError(null);
          }}
        />
        {error === null ? null : (
          <p className="composer__error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog__actions">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={over}>
            Send
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
