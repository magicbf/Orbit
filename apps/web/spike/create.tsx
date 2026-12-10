/**
 * Dev-only page (served by the Vite dev server, never part of `vite build`): the create-account screen over a
 * `FakeClient`, to look at the steps in both themes and to scan its QR code. `?theme=dark` (`&amoled=0`).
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
import { AppRoutes } from '../src/app/routes';
import { createSession } from '../src/app/session';
import { FakeClient } from '../src/test-support/fake-client';

const params = new URLSearchParams(location.search);
applyAppearance(
  document.documentElement,
  { theme: params.get('theme') === 'dark' ? 'dark' : 'light', amoled: params.get('amoled') !== '0', stars: true },
  false,
);

const session = createSession({ client: new FakeClient(), lastRead: createLastReadStore(new MemoryStore()) });
await session.boot();
createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/create']}>
    <AppProviders session={session} actions={{ erase: () => Promise.resolve(), useHere: () => {}, retry: () => {} }}>
      <AppRoutes />
    </AppProviders>
  </MemoryRouter>,
);
