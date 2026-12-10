import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState, type JSX } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button } from '../src/ui/Button';
import { IconChats } from '../src/ui/icons';
import { Pill } from '../src/ui/Pill';
import { Sheet } from '../src/ui/Sheet';
import { TextField } from '../src/ui/TextField';
import { ToastProvider, useToast } from '../src/ui/Toast';

afterEach(() => {
  vi.useRealTimers();
});

describe('<Button />', () => {
  it('Button disabled does not fire', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Send
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('is a type=button with the variant class, and busy marks aria-busy and blocks clicks', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const { rerender } = render(
      <Button variant="primary" onClick={onClick}>
        Sign in
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Sign in' });
    expect(button).toHaveAttribute('type', 'button');
    expect(button).toHaveClass('button', 'button--primary');
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <Button variant="primary" onClick={onClick} busy>
        Sign in
      </Button>,
    );
    expect(button).toHaveAttribute('aria-busy', 'true');
    await user.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('<TextField />', () => {
  it('TextField links its error through aria-describedby and marks aria-invalid', () => {
    const { rerender } = render(<TextField label="Username" hint="3 to 32 letters, digits or _" />);
    const input = screen.getByRole('textbox', { name: 'Username' });
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(input).toHaveAccessibleDescription('3 to 32 letters, digits or _');

    rerender(<TextField label="Username" hint="3 to 32 letters, digits or _" error="This username is taken." />);
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('3 to 32 letters, digits or _ This username is taken.');
    expect(screen.getByText('This username is taken.')).toHaveAttribute('id');
  });

  it('keeps a caller-supplied aria-describedby after its own hint and error', () => {
    render(
      <>
        <p id="extra-note">Shown to your contacts.</p>
        <TextField label="Username" hint="3 to 32 letters" error="Taken." aria-describedby="extra-note" />
      </>,
    );
    expect(screen.getByRole('textbox', { name: 'Username' })).toHaveAccessibleDescription(
      '3 to 32 letters Taken. Shown to your contacts.',
    );
  });

  it('two fields get distinct ids', () => {
    render(
      <>
        <TextField label="One" error="Bad" />
        <TextField label="Two" error="Bad" />
      </>,
    );
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('reveals a password on demand', async () => {
    const user = userEvent.setup();
    render(<TextField label="Password" type="password" defaultValue="hunter22hunter" />);
    const input = screen.getByLabelText('Password', { selector: 'input' });
    expect(input).toHaveAttribute('type', 'password');
    const reveal = screen.getByRole('button', { name: 'Show password' });
    expect(reveal).toHaveAttribute('aria-pressed', 'false');
    await user.click(reveal);
    expect(input).toHaveAttribute('type', 'text');
    expect(reveal).toHaveAttribute('aria-pressed', 'true');
    await user.click(reveal);
    expect(input).toHaveAttribute('type', 'password');
  });
});

function SheetHarness(): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open details</Button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Contact details">
        <TextField label="Nickname" />
        <Button>Save</Button>
      </Sheet>
    </>
  );
}

describe('<Sheet />', () => {
  it('Sheet traps focus, closes on Escape and restores focus', async () => {
    const user = userEvent.setup();
    render(<SheetHarness />);
    const opener = screen.getByRole('button', { name: 'Open details' });
    await user.click(opener);

    const sheet = screen.getByRole('dialog', { name: 'Contact details' });
    expect(sheet).toHaveAttribute('aria-modal', 'true');
    const nickname = screen.getByRole('textbox', { name: 'Nickname' });
    const save = screen.getByRole('button', { name: 'Save' });
    const close = screen.getByRole('button', { name: 'Close' });
    expect(sheet).toContainElement(document.activeElement as HTMLElement);

    // Tab cycles through the sheet only: close, nickname, save, back to close.
    close.focus();
    await user.tab();
    expect(nickname).toHaveFocus();
    await user.tab();
    expect(save).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(save).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('focuses initialFocus (a ref or a selector) instead of the Close button', async () => {
    const user = userEvent.setup();
    function FormSheet({ bySelector }: { bySelector: boolean }): JSX.Element {
      const ref = useRef<HTMLInputElement>(null);
      return (
        <Sheet open onClose={() => {}} title="New chat" initialFocus={bySelector ? 'input[name="username"]' : ref}>
          <TextField label="Username" name="username" ref={ref} />
        </Sheet>
      );
    }
    const { unmount } = render(<FormSheet bySelector={false} />);
    expect(screen.getByRole('textbox', { name: 'Username' })).toHaveFocus();
    unmount();
    render(<FormSheet bySelector />);
    expect(screen.getByRole('textbox', { name: 'Username' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
  });

  it('closes from its Close button', async () => {
    const user = userEvent.setup();
    render(<SheetHarness />);
    await user.click(screen.getByRole('button', { name: 'Open details' }));
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

function ToastButton(): JSX.Element {
  const toast = useToast();
  return <Button onClick={() => toast('Copied to the clipboard')}>Copy</Button>;
}

describe('Toast', () => {
  it('Toast announces politely', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
    render(
      <ToastProvider>
        <ToastButton />
      </ToastProvider>,
    );
    const region = screen.getByRole('status');
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toBeEmptyDOMElement();

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(region).toHaveTextContent('Copied to the clipboard');

    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(region).toBeEmptyDOMElement();
  });
});

describe('<Pill /> and icons', () => {
  it('a pill shows its text with an optional tone', () => {
    render(<Pill tone="accent">End-to-end encrypted</Pill>);
    expect(screen.getByText('End-to-end encrypted')).toHaveClass('pill', 'pill--accent');
  });

  it('icons are hidden from assistive technology unless labelled', () => {
    const { container, rerender } = render(<IconChats />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    rerender(<IconChats label="Chats" />);
    expect(screen.getByRole('img', { name: 'Chats' })).not.toHaveAttribute('aria-hidden');
  });
});
