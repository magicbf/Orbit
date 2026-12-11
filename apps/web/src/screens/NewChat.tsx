import { normalizeUsername } from '@orbit/protocol';
import { useRef, useState, type FormEvent, type JSX } from 'react';
import { useNavigate } from 'react-router';
import { useSessionState } from '../app/hooks';
import { Button } from '../ui/Button';
import { Sheet } from '../ui/Sheet';
import { TextField } from '../ui/TextField';

const EMPTY_ERROR = 'Enter a username.';
const INVALID_ERROR = 'Usernames are 3 to 32 letters, digits or underscores.';
const OWN_ERROR = 'That is your own username. Enter someone else’s.';

/**
 * "New chat" (spec §4.6): a username, checked here by the rules of the server and `client-core` (3 to 32 letters,
 * digits or underscores, case-insensitive; not your own name). "Start chat" only opens `/chats/<username>`: nothing is
 * sent and the server is not asked, whether the person exists is found out by the first message.
 */
export function NewChat({ onClose }: { onClose: () => void }): JSX.Element {
  const { username: own } = useSessionState();
  const navigate = useNavigate();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const typed = (input.current?.value ?? '').trim();
    if (typed === '') {
      setError(EMPTY_ERROR);
      return;
    }
    const name = normalizeUsername(typed);
    if (name === null) {
      setError(INVALID_ERROR);
      return;
    }
    if (name === own?.toLowerCase()) {
      setError(OWN_ERROR);
      return;
    }
    navigate(`/chats/${name}`);
    onClose();
  };

  return (
    <Sheet open onClose={onClose} title="New chat" description="Start a conversation with someone by their username." initialFocus={input}>
      <form className="new-chat" onSubmit={onSubmit} noValidate>
        <TextField
          ref={input}
          label="Username"
          hint="3 to 32 letters, digits or underscores."
          error={error}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          onChange={() => setError(null)}
        />
        <Button type="submit" variant="primary" block>
          Start chat
        </Button>
      </form>
    </Sheet>
  );
}
