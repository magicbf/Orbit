import { useEffect, useId, useState, type JSX } from 'react';
import { applyStoredAppearance, DEFAULT_APPEARANCE, loadAppearance, saveAppearance, watchDocument, type Appearance } from '../app/appearance';

const THEMES: readonly { value: Appearance['theme']; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

function read(): Appearance {
  try {
    return loadAppearance(window.localStorage);
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

/**
 * Theme (Light, Dark, System), Pure black and Star effects (spec §4.7). A change is saved and applied at once through
 * `app/appearance.ts` (the same keys `public/theme-init.js` reads). "Star effects" off stops the twinkle and shooting
 * stars only; the static stars stay. While mounted the page also follows the system theme live.
 */
export function AppearanceControls(): JSX.Element {
  const id = useId();
  const [value, setValue] = useState<Appearance>(read);

  useEffect(() => watchDocument(window), []);

  const change = (next: Appearance): void => {
    setValue(next);
    try {
      saveAppearance(window.localStorage, next);
    } catch {
      // Storage blocked: the choice applies until the page closes.
    }
    applyStoredAppearance(window);
  };

  return (
    <div className="appearance">
      <div role="radiogroup" aria-labelledby={`${id}-theme`} className="segmented">
        <span id={`${id}-theme`} className="settings__label">
          Theme
        </span>
        <div className="segmented__options">
          {THEMES.map((t) => (
            <label key={t.value} className="segmented__option">
              <input
                type="radio"
                name={`${id}-theme`}
                value={t.value}
                checked={value.theme === t.value}
                onChange={() => change({ ...value, theme: t.value })}
              />
              <span>{t.label}</span>
            </label>
          ))}
        </div>
      </div>
      <Switch label="Pure black" hint="Uses true black in dark mode. Saves battery on OLED screens." checked={value.amoled} onChange={(amoled) => change({ ...value, amoled })} />
      <Switch label="Star effects" hint="Twinkling and shooting stars. Off keeps the stars still." checked={value.stars} onChange={(stars) => change({ ...value, stars })} />
    </div>
  );
}

function Switch({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange(v: boolean): void }): JSX.Element {
  const id = useId();
  return (
    <div className="switch-row">
      <div className="switch-row__text">
        <label htmlFor={id} className="settings__label">
          {label}
        </label>
        <span id={`${id}-hint`} className="settings__hint">
          {hint}
        </span>
      </div>
      <input id={id} type="checkbox" role="switch" className="switch" checked={checked} aria-describedby={`${id}-hint`} onChange={(e) => onChange(e.target.checked)} />
    </div>
  );
}
