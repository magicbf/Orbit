import type { JSX, RefObject } from 'react';
import { Button } from './Button';
import { IconAlert } from './icons';

export interface KeyChangedBannerProps {
  username: string;
  /** Opens the key-changed sheet. */
  onReview(): void;
  /** The key that was pinned had been verified: the text says so. */
  wasVerified?: boolean;
  /** The review button, so focus can come back to it when the sheet closes. */
  reviewRef?: RefObject<HTMLButtonElement | null>;
}

/** Shown at the top of a conversation while the contact's key is `changed`: new messages wait until the user decides. */
export function KeyChangedBanner({ username, onReview, reviewRef, wasVerified = false }: KeyChangedBannerProps): JSX.Element {
  return (
    <div className="key-banner" role="region" aria-label="Key changed">
      <IconAlert size={20} />
      <p className="key-banner__text">
        <strong dir="auto">@{username}</strong>’s key changed. Messages with this contact are on hold until you decide.
        {wasVerified ? <span className="key-banner__verified"> You verified {username} before. Compare the new safety code after accepting.</span> : null}
      </p>
      <Button variant="secondary" {...(reviewRef === undefined ? {} : { ref: reviewRef })} onClick={onReview}>
        Review new key
      </Button>
    </div>
  );
}
