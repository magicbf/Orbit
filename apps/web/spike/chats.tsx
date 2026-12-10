/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): the chat list inside the responsive frame
 * over a `FakeClient` with a few conversations. `?theme=dark` (`&amoled=0`), `&empty=1` (no chats), `&offline=1`
 * (a refused start), `&open=bob` (the open conversation), `&sheet=1` (New chat open).
 */
import '@fontsource-variable/inter';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/effects.css';
import '../src/styles/components.css';
import '../src/styles/screens.css';
import { MemoryStore } from '@orbit/client-core';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { AppProviders } from '../src/app/AppProviders';
import { applyAppearance } from '../src/app/appearance';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { ChatList } from '../src/screens/ChatList';
import { FakeClient } from '../src/test-support/fake-client';
import { AppFrame } from '../src/ui/layout/AppFrame';

const params = new URLSearchParams(location.search);
applyAppearance(
  document.documentElement,
  { theme: params.get('theme') === 'dark' ? 'dark' : 'light', amoled: params.get('amoled') !== '0', stars: true },
  false,
);

const MINUTE = 60_000;
let t = Date.now();
const client = new FakeClient({ username: 'maya', state: 'signed_in', now: () => t });
if (params.get('empty') !== '1') {
  const ago = (ms: number): void => {
    t = Date.now() - ms;
  };
  ago(8 * 24 * 60 * MINUTE);
  client.seed('sam_vega', [{ direction: 'in', body: 'Voice of reason, as always' }]);
  ago(26 * 60 * MINUTE);
  client.seed('family_chat', [{ direction: 'in', body: 'Mum: Sunday lunch at ours?' }]);
  ago(5 * 60 * MINUTE);
  client.seed('aiko', [{ direction: 'out', body: 'Thanks! That worked 🙏' }]);
  ago(3 * 60 * MINUTE);
  client.seed('jonas_reed', [{ direction: 'in', body: 'Photo' }]);
  ago(2 * 60 * MINUTE);
  client.seed('design_team', [
    { direction: 'in', body: 'one' },
    { direction: 'in', body: 'two' },
    { direction: 'in', body: 'Leo: new logo files are up' },
  ]);
  ago(30 * MINUTE);
  client.seed('verylongusername_verylong_name', [{ direction: 'in', body: 'x'.repeat(200) }]);
  ago(25 * MINUTE);
  client.seed('rtl_in', [{ direction: 'in', body: 'مرحبا بالعالم، هذه رسالة طويلة جدا باللغة العربية لاختبار القص بنقاط الحذف عند حافة السطر '.repeat(3) }]);
  ago(22 * MINUTE);
  client.seed('rtl_out', [{ direction: 'out', body: 'שלום עולם, זו הודעה ארוכה מאוד בעברית כדי לבדוק חיתוך עם שלוש נקודות '.repeat(3) }]);
  ago(20 * MINUTE);
  client.seed('bob', [{ direction: 'out', body: 'did this arrive?', status: 'failed', reason: 'network' }]);
  ago(5 * MINUTE);
  client.seed('maya_chen', [{ direction: 'out', body: 'Perfect, see you at 7 ✨' }]);
  client.seed('dave', [{ direction: 'in', body: 'Hello, it is Dave and my key changed' }]);
  client.setIdentity('dave', { state: 'changed', held: 1 });
}
if (params.get('offline') === '1') client.failNext('start', 'network');
const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), setTimer: () => () => {} });
await session.boot();
const open = params.get('open');
const root = createRoot(document.getElementById('root')!);
root.render(
  <MemoryRouter initialEntries={[open === null ? '/' : `/chats/${open}`]}>
    <AppProviders session={session} actions={{ erase: () => Promise.resolve(), useHere: () => {}, retry: () => {} }}>
      <AppFrame list={<ChatList />} main={open === null ? null : <p>Conversation with {open}</p>} />
    </AppProviders>
  </MemoryRouter>,
);
if (params.get('sheet') === '1') setTimeout(() => document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')?.click(), 200);
