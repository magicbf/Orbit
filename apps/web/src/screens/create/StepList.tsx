import type { JSX } from 'react';

/** The numbered progress list of the create-account and recover screens. */
export function StepList({ steps, label, current }: { steps: readonly string[]; label: string; current: number }): JSX.Element {
  return (
    <ol className="create__steps" aria-label={label}>
      {steps.map((name, i) => (
        <li
          key={name}
          className={`create__step${i < current ? ' create__step--done' : ''}${i === current ? ' create__step--current' : ''}`}
          aria-current={i === current ? 'step' : undefined}
        >
          <span className="create__step-dot" aria-hidden="true">
            {i < current ? '✓' : i + 1}
          </span>
          <span className="create__step-name">{name}</span>
          {i < current ? <span className="sr-only"> (done)</span> : null}
        </li>
      ))}
    </ol>
  );
}
