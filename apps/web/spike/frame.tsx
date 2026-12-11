/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): the responsive frame with the UI
 * primitives in it, for looking at the layouts and palettes. `?theme=dark` (`&amoled=0`), `&chat=1` (a conversation
 * open), `&details=1` (details open on phone and tablet).
 */
import '@fontsource-variable/inter';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/effects.css';
import '../src/styles/components.css';
import './frame.css';
import { useState, type JSX } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { applyAppearance } from '../src/app/appearance';
import { Avatar } from '../src/ui/Avatar';
import { Button } from '../src/ui/Button';
import { CodeBoxes } from '../src/ui/CodeBoxes';
import { IconLock, IconPlus } from '../src/ui/icons';
import { AppFrame } from '../src/ui/layout/AppFrame';
import { Pill } from '../src/ui/Pill';
import { TextField } from '../src/ui/TextField';

const params = new URLSearchParams(location.search);
applyAppearance(
  document.documentElement,
  { theme: params.get('theme') === 'dark' ? 'dark' : 'light', amoled: params.get('amoled') !== '0', stars: true },
  false,
);

const NAMES = ['maya_chen', 'design', 'jonas', 'aiko', 'family', 'sam_vega', 'leo', 'grace'];

function List(): JSX.Element {
  return (
    <div className="demo-list">
      <div className="demo-list__head">
        <h1>Chats</h1>
        <Button variant="primary" icon aria-label="New chat">
          <IconPlus />
        </Button>
      </div>
      {NAMES.map((n, i) => (
        <div key={n} className={i === 0 ? 'demo-row demo-row--active' : 'demo-row'}>
          <Avatar username={n} />
          <div>
            <b>{n}</b>
            <p>Perfect, see you at 7</p>
          </div>
        </div>
      ))}
    </div>
  );
}

function Main(): JSX.Element {
  const [code, setCode] = useState('4820');
  return (
    <div className="demo-main">
      <header className="demo-main__head">
        <Avatar username="maya_chen" size={40} />
        <b>maya_chen</b>
      </header>
      <div className="demo-main__body">
        <Pill tone="accent" icon={<IconLock size={14} />}>
          End-to-end encrypted
        </Pill>
        <div className="demo-card">
          <TextField label="Username" defaultValue="maya" hint="3 to 32 letters, digits or _" />
          <TextField label="Password" type="password" defaultValue="correct horse" error="Wrong password." />
          <CodeBoxes label="Authenticator code" value={code} onChange={setCode} />
          <Button variant="primary" block>
            Sign in
          </Button>
          <div className="demo-actions">
            <Button>Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="danger">Danger</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Details(): JSX.Element {
  return (
    <div className="demo-details">
      <Avatar username="maya_chen" size={84} />
      <h2>maya_chen</h2>
      <Pill tone="success">Verified</Pill>
    </div>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('root element missing');
createRoot(root).render(
  <MemoryRouter initialEntries={[params.get('chat') === '1' ? '/chats/maya_chen' : '/']}>
    <AppFrame
      list={<List />}
      main={params.get('chat') === '1' ? <Main /> : null}
      details={<Details />}
      detailsOpen={params.get('details') === '1'}
    />
  </MemoryRouter>,
);
