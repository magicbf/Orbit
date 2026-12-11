import { useId, useRef, type ChangeEvent, type ClipboardEvent, type JSX, type KeyboardEvent } from 'react';

export interface CodeBoxesProps {
  length?: 6;
  /** The digits entered so far, in order (no gaps). */
  value: string;
  onChange(v: string): void;
  disabled?: boolean;
  /** The group's visible label, e.g. "Authenticator code". */
  label: string;
}

const digitsOf = (text: string): string => text.replace(/\D/g, '');

/**
 * The 6-digit code entry of the mockups: six boxes, one digit each. Typing fills a box and moves on, Backspace clears
 * and moves back, a paste of the whole code ("482 013") fills every box, arrow keys (and Home/End) move between boxes,
 * non-digits are ignored. The digits are entered in order: focus never lands past the first empty box. Numeric
 * keyboard (`inputMode`), and the first box accepts the browser's one-time-code autofill (which may put the whole code
 * into it).
 */
export function CodeBoxes({ length = 6, value, onChange, disabled = false, label }: CodeBoxesProps): JSX.Element {
  const labelId = `${useId()}-label`;
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  // Set while this component moves focus itself: the new value has not rendered yet, so onFocus must not redirect.
  const moving = useRef(false);
  const code = digitsOf(value).slice(0, length);

  const focusBox = (i: number): void => {
    const box = refs.current[Math.max(0, Math.min(i, length - 1))];
    moving.current = true;
    try {
      box?.focus();
    } finally {
      moving.current = false;
    }
    box?.select();
  };

  /** Puts `digits` in from box `at` (at most the first empty box), then focuses the box after them. */
  const insert = (at: number, digits: string): void => {
    const start = Math.min(at, code.length);
    const next = (code.slice(0, start) + digits + code.slice(start + digits.length)).slice(0, length);
    if (next !== code) onChange(next);
    focusBox(start + digits.length);
  };

  const onInput = (i: number, e: ChangeEvent<HTMLInputElement>): void => {
    const raw = e.target.value;
    const old = code[i] ?? '';
    if (raw === '') {
      // Cleared some other way than Backspace (cut, the keyboard's delete): drop this digit.
      if (old !== '') onChange(code.slice(0, i) + code.slice(i + 1));
      return;
    }
    // The box held a digit and the caret was not over it: what was typed is the rest.
    const typed = old !== '' && raw.length > 1 ? raw.replace(old, '') : raw;
    const digits = digitsOf(typed);
    if (digits === '') return; // a non-digit: rejected (React puts the old value back)
    insert(i, digits.length >= length ? digits : digits.slice(0, length - i));
  };

  const onKeyDown = (i: number, e: KeyboardEvent<HTMLInputElement>): void => {
    const last = Math.min(code.length, length - 1);
    switch (e.key) {
      case 'Backspace': {
        e.preventDefault();
        if (i < code.length) {
          onChange(code.slice(0, i) + code.slice(i + 1));
          focusBox(i);
        } else if (i > 0) {
          onChange(code.slice(0, i - 1) + code.slice(i));
          focusBox(i - 1);
        }
        return;
      }
      case 'ArrowLeft':
        e.preventDefault();
        focusBox(i - 1);
        return;
      case 'ArrowRight':
        e.preventDefault();
        focusBox(Math.min(i + 1, last));
        return;
      case 'Home':
        e.preventDefault();
        focusBox(0);
        return;
      case 'End':
        e.preventDefault();
        focusBox(last);
        return;
      default:
    }
  };

  const onPaste = (i: number, e: ClipboardEvent<HTMLInputElement>): void => {
    e.preventDefault();
    const digits = digitsOf(e.clipboardData.getData('text'));
    if (digits === '') return;
    // A whole code replaces what is there; a part is typed in where the caret is.
    if (digits.length >= length) insert(0, digits.slice(0, length));
    else insert(i, digits.slice(0, length - Math.min(i, code.length)));
  };

  return (
    <div className="code-boxes" role="group" aria-labelledby={labelId}>
      <span id={labelId} className="code-boxes__label">
        {label}
      </span>
      <div className="code-boxes__row">
        {Array.from({ length }, (_, i) => (
          <input
            key={i}
            ref={(el) => {
              refs.current[i] = el;
            }}
            className="code-boxes__box"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete={i === 0 ? 'one-time-code' : 'off'}
            aria-label={`Digit ${i + 1} of ${length}`}
            value={code[i] ?? ''}
            disabled={disabled}
            onChange={(e) => onInput(i, e)}
            onKeyDown={(e) => onKeyDown(i, e)}
            onPaste={(e) => onPaste(i, e)}
            onFocus={(e) => {
              // Entered in order: a box past the first empty one hands focus to that one.
              if (!moving.current && i > code.length) focusBox(code.length);
              else e.currentTarget.select();
            }}
          />
        ))}
      </div>
    </div>
  );
}
