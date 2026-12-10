import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type JSX } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CodeBoxes } from '../src/ui/CodeBoxes';

function Harness({ initial = '', onChange }: { initial?: string; onChange?: (v: string) => void }): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <CodeBoxes
      label="Authenticator code"
      value={value}
      onChange={(v) => {
        setValue(v);
        onChange?.(v);
      }}
    />
  );
}

function boxes(): HTMLInputElement[] {
  return screen.getAllByRole('textbox') as HTMLInputElement[];
}

function values(): string {
  return boxes()
    .map((b) => b.value || '.')
    .join('');
}

describe('<CodeBoxes />', () => {
  it('has an accessible group label and six numeric one-time-code boxes', () => {
    render(<Harness />);
    const group = screen.getByRole('group', { name: 'Authenticator code' });
    expect(group).toBeInTheDocument();
    const all = boxes();
    expect(all).toHaveLength(6);
    all.forEach((b, i) => {
      expect(b).toHaveAccessibleName(`Digit ${i + 1} of 6`);
      expect(b).toHaveAttribute('inputmode', 'numeric');
      expect(group).toContainElement(b);
    });
    expect(all[0]).toHaveAttribute('autocomplete', 'one-time-code');
  });

  it('typing six digits calls onChange with them', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(boxes()[0]!);
    await user.keyboard('482013');
    expect(onChange).toHaveBeenLastCalledWith('482013');
    expect(values()).toBe('482013');
    expect(boxes()[5]).toHaveFocus();
  });

  it('backspace moves back', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(boxes()[0]!);
    await user.keyboard('482');
    expect(boxes()[3]).toHaveFocus();
    await user.keyboard('{Backspace}');
    expect(onChange).toHaveBeenLastCalledWith('48');
    expect(boxes()[2]).toHaveFocus();
    expect(values()).toBe('48....');
    await user.keyboard('{Backspace}{Backspace}');
    expect(onChange).toHaveBeenLastCalledWith('');
    expect(boxes()[0]).toHaveFocus();
  });

  it('pasting "482 013" fills six boxes ignoring spaces', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(boxes()[0]!);
    await user.paste('482 013');
    expect(onChange).toHaveBeenLastCalledWith('482013');
    expect(values()).toBe('482013');
  });

  it('non-digits are rejected', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await user.click(boxes()[0]!);
    await user.keyboard('a- ');
    expect(onChange).not.toHaveBeenCalled();
    expect(values()).toBe('......');
    await user.paste('no digits');
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard('7x');
    expect(onChange).toHaveBeenLastCalledWith('7');
    expect(values()).toBe('7.....');
  });

  it('arrow keys move focus', async () => {
    const user = userEvent.setup();
    render(<Harness initial="4820" />);
    await user.click(boxes()[3]!);
    await user.keyboard('{ArrowLeft}');
    expect(boxes()[2]).toHaveFocus();
    await user.keyboard('{ArrowLeft}{ArrowLeft}{ArrowLeft}');
    expect(boxes()[0]).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(boxes()[1]).toHaveFocus();
    // Not past the first empty box: the code is entered in order.
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(boxes()[4]).toHaveFocus();
    // Typing over a filled box replaces its digit.
    await user.keyboard('{ArrowLeft}{ArrowLeft}9');
    expect(values()).toBe('4890..');
  });

  it('clicking a box past the entered digits focuses the next empty one', async () => {
    const user = userEvent.setup();
    render(<Harness initial="48" />);
    await user.click(boxes()[5]!);
    expect(boxes()[2]).toHaveFocus();
  });

  it('disabled disables every box', () => {
    render(<CodeBoxes label="Authenticator code" value="" onChange={() => {}} disabled />);
    for (const b of boxes()) expect(b).toBeDisabled();
  });
});

describe('code-boxes CSS', () => {
  const read = async (): Promise<string> => (await import('../src/styles/components.css?raw')).default.replace(/\/\*[\s\S]*?\*\//g, '');

  it('keeps every box at least --tap wide at every width, not only under 360 px', async () => {
    const css = await read();
    const base = css.slice(css.indexOf('.code-boxes__box {'), css.indexOf('.code-boxes__box:nth-child(3)'));
    expect(base).toMatch(/min-width:\s*var\(--tap\)/);
    expect(base).not.toMatch(/min-width:\s*0/);
  });

  it('tightens the gaps by the room the component has (a container query), so the card padding does not matter', async () => {
    const css = await read();
    expect(css).toMatch(/\.code-boxes\s*\{[^}]*container-type:\s*inline-size/);
    const query = css.slice(css.indexOf('@container (max-width: 311.98px)'));
    expect(query).toMatch(/\.code-boxes__row\s*\{[^}]*gap:\s*2px/);
    expect(query).toMatch(/\.code-boxes__box:nth-child\(3\)\s*\{[^}]*margin-right:\s*0/);
    // Six 44 px boxes with the 8 px gaps and the 3 + 3 space are 312 px; with tight gaps 274 px fit 288 px (320 px
    // minus 2 x 16 px of card padding).
    expect(6 * 44 + 5 * 8 + 8).toBe(312);
    expect(6 * 44 + 5 * 2).toBeLessThanOrEqual(288);
  });
});
