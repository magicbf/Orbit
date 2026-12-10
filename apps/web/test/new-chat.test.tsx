import { MemoryStore } from '@orbit/client-core';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { NewChat } from '../src/screens/NewChat';
import { FakeClient } from '../src/test-support/fake-client';
import { renderWithSession } from '../src/test-support/render';
import { Sheet } from '../src/ui/Sheet';

function Where(): JSX.Element {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

/** The dialog over a page that shows the location; `alice` is signed in. */
async function open(onClose = vi.fn()) {
  const client = new FakeClient({ username: 'alice', state: 'signed_in' });
  const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), schedule: (fn) => setTimeout(fn, 0) });
  await act(() => session.boot());
  const view = renderWithSession(
    <>
      <Where />
      <NewChat onClose={onClose} />
    </>,
    { session },
  );
  return { ...view, onClose };
}

const field = (): HTMLInputElement => screen.getByLabelText('Username');
const where = (): string => screen.getByTestId('where').textContent ?? '';
const start = (): HTMLElement => screen.getByRole('button', { name: 'Start chat' });

describe('NewChat', () => {
  it('NewChat rejects an invalid name, your own name and empty input with messages and no navigation', async () => {
    const user = userEvent.setup();
    const { client, onClose } = await open();
    const callsBefore = client.calls.length;

    // Empty.
    await user.click(start());
    expect(screen.getByText('Enter a username.')).toBeInTheDocument();
    expect(field()).toHaveAttribute('aria-invalid', 'true');

    // Too short, then with a forbidden character, then too long.
    await user.type(field(), 'ab');
    await user.click(start());
    expect(screen.getByText('Usernames are 3 to 32 letters, digits or underscores.')).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), 'bob smith');
    await user.click(start());
    expect(screen.getByText('Usernames are 3 to 32 letters, digits or underscores.')).toBeInTheDocument();
    await user.clear(field());
    await user.type(field(), 'a'.repeat(33));
    await user.click(start());
    expect(screen.getByText('Usernames are 3 to 32 letters, digits or underscores.')).toBeInTheDocument();

    // Your own name, in any case.
    await user.clear(field());
    await user.type(field(), 'ALICE');
    await user.click(start());
    expect(screen.getByText('That is your own username. Enter someone else’s.')).toBeInTheDocument();

    expect(where()).toBe('/');
    expect(onClose).not.toHaveBeenCalled();
    // Nothing was sent to the client: the checks are local.
    expect(client.calls.length).toBe(callsBefore);
    // Typing clears the message.
    await user.type(field(), 'x');
    expect(screen.queryByText('That is your own username. Enter someone else’s.')).not.toBeInTheDocument();
  });

  it('NewChat accepts Bob and goes to /chats/bob', async () => {
    const user = userEvent.setup();
    const { client, onClose } = await open();
    const callsBefore = client.calls.length;
    await user.type(field(), '  Bob ');
    await user.click(start());
    expect(where()).toBe('/chats/bob');
    expect(onClose).toHaveBeenCalledTimes(1);
    // Nothing sent, nothing looked up: the first message does that.
    expect(client.calls.length).toBe(callsBefore);
  });

  it('rejects your own name whatever the case of the session username', async () => {
    const user = userEvent.setup();
    const { session } = await open();
    act(() => session.setPhase('signed_in', { username: 'Alice' }));
    await user.type(field(), 'alice');
    await user.click(start());
    expect(screen.getByText('That is your own username. Enter someone else’s.')).toBeInTheDocument();
    expect(where()).toBe('/');
  });

  it('Enter in the field starts the chat', async () => {
    const user = userEvent.setup();
    await open();
    await user.type(field(), 'carol_2{Enter}');
    expect(where()).toBe('/chats/carol_2');
  });

  it('Escape closes the dialog', async () => {
    const user = userEvent.setup();
    function Host(): JSX.Element {
      const [shown, setShown] = useState(true);
      return shown ? <NewChat onClose={() => setShown(false)} /> : <p>closed</p>;
    }
    renderWithSession(<Host />);
    expect(screen.getByRole('dialog', { name: 'New chat' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('closed')).toBeInTheDocument();
  });

  it('focuses the username field when it opens, and the field is for usernames', async () => {
    await open();
    expect(field()).toHaveFocus();
    expect(field()).toHaveAttribute('autocapitalize', 'none');
    expect(field()).toHaveAttribute('autocomplete', 'off');
    expect(field()).toHaveAttribute('spellcheck', 'false');
    expect(screen.getByRole('dialog', { name: 'New chat' })).toBeInTheDocument();
  });
});

describe('Sheet focus on close', () => {
  function Host({ elsewhere }: { elsewhere: boolean }): JSX.Element {
    const [open, setOpen] = useState(false);
    const other = useRef<HTMLInputElement>(null);
    // The page behind moves focus as the sheet goes away (a conversation taking focus), before effects clean up.
    useLayoutEffect(() => {
      if (!open && elsewhere) other.current?.focus();
    }, [open, elsewhere]);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Opener
        </button>
        <input ref={other} aria-label="Elsewhere" />
        <Sheet open={open} onClose={() => setOpen(false)} title="Sheet">
          <p>body</p>
        </Sheet>
      </>
    );
  }

  it('returns focus to what had it before when nothing else took focus', async () => {
    const user = userEvent.setup();
    renderWithSession(<Host elsewhere={false} />);
    await user.click(screen.getByRole('button', { name: 'Opener' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Opener' })).toHaveFocus();
  });

  it('leaves focus where the page moved it while the sheet closed', async () => {
    const user = userEvent.setup();
    renderWithSession(<Host elsewhere />);
    await user.click(screen.getByRole('button', { name: 'Opener' }));
    await user.keyboard('{Escape}');
    expect(screen.getByRole('textbox', { name: 'Elsewhere' })).toHaveFocus();
  });
});
