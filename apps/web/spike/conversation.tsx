/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): the conversation `/chats/bob` inside the
 * responsive frame over a `FakeClient`, with hostile history: a 300-character unbroken word, an 8 000-unit message,
 * right-to-left text, a failed send, markup-looking text. `?theme=dark` (`&amoled=0`), `&offline=1` (a refused start).
 */
import '@fontsource-variable/inter';
import '../src/styles/tokens.css';
import '../src/styles/base.css';
import '../src/styles/effects.css';
import '../src/styles/components.css';
import '../src/styles/screens.css';
import { MemoryStore } from '@orbit/client-core';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { AppProviders } from '../src/app/AppProviders';
import { applyAppearance } from '../src/app/appearance';
import { createLastReadStore } from '../src/app/last-read';
import { createSession } from '../src/app/session';
import { ChatList } from '../src/screens/ChatList';
import { Conversation } from '../src/screens/Conversation';
import { FakeClient } from '../src/test-support/fake-client';
import { AppFrame } from '../src/ui/layout/AppFrame';

const params = new URLSearchParams(location.search);
applyAppearance(
  document.documentElement,
  { theme: params.get('theme') === 'dark' ? 'dark' : 'light', amoled: params.get('amoled') !== '0', stars: true },
  false,
);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
let t = Date.now();
const client = new FakeClient({ username: 'maya', state: 'signed_in', now: () => t });
const ago = (ms: number): void => {
  t = Date.now() - ms;
};
ago(2 * DAY);
client.seed('bob', [{ direction: 'in', body: 'Are we still on for the gallery tonight?' }]);
ago(DAY);
client.seed('bob', [
  { direction: 'out', body: 'Yes! Sending you the tickets now' },
  { direction: 'in', body: 'x'.repeat(300) },
  { direction: 'out', body: 'y'.repeat(300) },
]);
ago(30 * MINUTE);
client.seed('bob', [
  { direction: 'in', body: 'مرحبا بالعالم، هذه رسالة طويلة جدا باللغة العربية لاختبار الاتجاه' },
  { direction: 'out', body: 'שלום עולם, זו הודעה ארוכה בעברית' },
  { direction: 'in', body: '<b>bold</b> <a href="https://example.com">link</a> https://example.com 👩‍👩‍👧‍👦' },
  { direction: 'out', body: `${'lorem ipsum '.repeat(666)}12345678` },
  { direction: 'in', body: `${'long '.repeat(1600)}`.slice(0, 8000) },
  { direction: 'out', body: 'did this arrive?', status: 'failed', reason: 'unknown_recipient' },
  { direction: 'out', body: 'waiting for you to review the key', status: 'queued', reason: 'identity_changed' },
]);
client.seed('sam_vega', [{ direction: 'in', body: 'Voice of reason, as always' }]);
if (params.get('offline') === '1') client.failNext('start', 'network');
const session = createSession({ client, lastRead: createLastReadStore(new MemoryStore()), setTimer: () => () => {} });
await session.boot();
createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/chats/bob']}>
    <AppProviders session={session} actions={{ erase: () => Promise.resolve(), useHere: () => {}, retry: () => {} }}>
      <AppFrame
        list={<ChatList />}
        main={
          <Routes>
            <Route path="/chats/:username" element={<Conversation onToggleDetails={() => {}} />} />
          </Routes>
        }
      />
    </AppProviders>
  </MemoryRouter>,
);
