import type { ButtonHTMLAttributes, JSX, Ref } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonStyle {
  /** primary: the signature gradient; secondary: a quiet surface button; ghost: accent text on a lavender tint;
   * danger: destructive actions. Default secondary. */
  variant?: ButtonVariant;
  /** Full width of its container. */
  block?: boolean;
  /** Round, icon-only (give it an `aria-label`). */
  icon?: boolean;
}

/** The class list of a button look, for elements that are not a `<Button>` (a router `<Link>` styled as a button). */
export function buttonClass({ variant = 'secondary', block = false, icon = false }: ButtonStyle = {}): string {
  let c = `button button--${variant}`;
  if (block) c += ' button--block';
  if (icon) c += ' button--icon';
  return c;
}

export interface ButtonProps extends ButtonStyle, Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> {
  /** Work in progress: announced with `aria-busy`, and clicks do nothing until it ends. */
  busy?: boolean;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}

/**
 * The app's button: at least `--tap` (44 px) in both directions, the shared focus ring, `type="button"` unless set
 * (so a button inside a form never submits by accident).
 */
export function Button({
  variant,
  block,
  icon,
  busy = false,
  className,
  type = 'button',
  onClick,
  children,
  ...rest
}: ButtonProps): JSX.Element {
  const style: ButtonStyle = {};
  if (variant !== undefined) style.variant = variant;
  if (block !== undefined) style.block = block;
  if (icon !== undefined) style.icon = icon;
  const cls = buttonClass(style) + (className === undefined ? '' : ` ${className}`);
  return (
    <button
      {...rest}
      type={type}
      className={cls}
      aria-busy={busy || undefined}
      onClick={(e) => {
        if (busy) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    >
      {children}
    </button>
  );
}
