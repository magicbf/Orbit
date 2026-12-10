import { useId, useState, type InputHTMLAttributes, type JSX, type ReactNode, type Ref } from 'react';
import { IconEye, IconEyeOff } from './icons';

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'className' | 'children'> {
  /** The visible label. */
  label: string;
  /** Guidance under the field, linked through `aria-describedby`. */
  hint?: string;
  /** The field's error; marks the input `aria-invalid` and is linked through `aria-describedby` after the hint. */
  error?: string | null;
  /** A decorative icon inside the field, before the text. */
  icon?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

/**
 * A labelled text input (the mockups' soft field: rounded, tinted, an accent ring on focus). A password field gets a
 * Show/Hide toggle; the value never leaves the input (no state here holds it).
 */
export function TextField({
  label,
  hint,
  error,
  icon,
  type = 'text',
  ref,
  'aria-describedby': callerDescribedBy,
  ...rest
}: TextFieldProps): JSX.Element {
  const id = useId();
  const inputId = `${id}-input`;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const [revealed, setRevealed] = useState(false);
  const isPassword = type === 'password';
  const hasError = error !== undefined && error !== null && error !== '';
  // The field's own hint and error first, then any description the caller links.
  const describedBy = [hint === undefined ? null : hintId, hasError ? errorId : null, callerDescribedBy ?? null]
    .filter((x) => x !== null && x !== '')
    .join(' ');

  return (
    <div className={hasError ? 'field field--invalid' : 'field'}>
      <label htmlFor={inputId} className="field__label">
        {label}
      </label>
      <div className="field__box">
        {icon === undefined ? null : <span className="field__icon">{icon}</span>}
        <input
          {...rest}
          ref={ref}
          id={inputId}
          className="field__input"
          type={isPassword && revealed ? 'text' : type}
          aria-invalid={hasError || undefined}
          aria-describedby={describedBy === '' ? undefined : describedBy}
        />
        {isPassword ? (
          <button
            type="button"
            className="field__reveal"
            aria-pressed={revealed}
            aria-label="Show password"
            onClick={() => setRevealed((r) => !r)}
          >
            {revealed ? <IconEyeOff size={20} /> : <IconEye size={20} />}
          </button>
        ) : null}
      </div>
      {hint === undefined ? null : (
        <p id={hintId} className="field__hint">
          {hint}
        </p>
      )}
      {hasError ? (
        <p id={errorId} className="field__error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
