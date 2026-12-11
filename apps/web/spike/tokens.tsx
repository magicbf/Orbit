/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): every design token, the logos and the
 * galaxy layer on one sheet, for looking at the three palettes (`?theme=light`, `?theme=dark`,
 * `?theme=dark&amoled=0`).
 */
import '@fontsource-variable/inter';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/effects.css';
import './tokens.css';
import type { JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { applyAppearance } from '../src/app/appearance';
import { Logo } from '../src/ui/brand/Logo';
import { Stars } from '../src/ui/brand/Stars';

const params = new URLSearchParams(location.search);
applyAppearance(
  document.documentElement,
  { theme: params.get('theme') === 'dark' ? 'dark' : 'light', amoled: params.get('amoled') !== '0', stars: true },
  false,
);

const COLOURS = ['--bg', '--surface', '--surface-2', '--border', '--text', '--text-2', '--accent', '--accent-contrast',
  '--bubble-in', '--danger', '--success'];

function Sheet(): JSX.Element {
  return (
    <main className="sheet">
      <div className="row">
        <Logo variant="wordmark" size={48} />
        <span className="muted">Design tokens · {document.documentElement.dataset['theme']} · amoled {document.documentElement.dataset['amoled']}</span>
      </div>
      <div className="row">
        {COLOURS.map((c) => (
          <div key={c} className="swatch"><i className={`sw-${c.slice(2)}`} />{c}</div>
        ))}
        <div className="swatch"><i className="sw-gradient" />--gradient</div>
      </div>
      <div className="row logos">
        {[200, 96, 48, 32].map((s) => <Logo key={`m${s}`} variant="mark" size={s} />)}
        {[96, 48, 40, 29].map((s) => <Logo key={`i${s}`} variant="icon" size={s} />)}
        <Logo variant="wordmark" size={32} />
      </div>
      <div className="row">
        {(['', 's2'] as const).map((k) => (
          <div key={k} className={`card ${k}`}>
            <h2>Welcome back</h2>
            <p>Primary text on {k === '' ? 'surface' : 'surface-2'}.</p>
            <p className="muted">Secondary text: sign in to continue to Orbit.</p>
            <a href="#x">Create an account</a>
            <input className="field" placeholder="Placeholder: username" />
            <p className="danger">That code didn't match. Try again.</p>
            <p className="success">Verified contact</p>
            <div className="row"><button className="btn">Continue</button><button className="btn accent">Accent</button></div>
          </div>
        ))}
      </div>
      <section className="chat orbit-sky">
        <Stars />
        <div className="b in">Are we still on for the gallery tonight?</div>
        <div className="b out">Yes! Just finishing up here. Sending you the tickets now, and a long line that wraps across every stop of the gradient.</div>
        <div className="b in">Perfect, see you at 7 ✨</div>
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (root !== null) createRoot(root).render(<Sheet />);
