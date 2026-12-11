import '@fontsource-variable/inter';
import './styles/tokens.css';
import './styles/base.css';
import './styles/effects.css';
import './styles/components.css';
import './styles/screens.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './app/App';
import { createBoot } from './app/boot';
import { registerServiceWorker } from './app/register-sw';
import { UpdateToast } from './app/UpdateToast';

const root = document.getElementById('root');
if (root === null) throw new Error('root element missing');

// The boot runs outside React (StrictMode renders twice): one lock request, one store, one client per page.
const boot = createBoot();
boot.start();
// Production only (the registration is a no-op in development); a new version waits for the user's "Reload".
registerServiceWorker();

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <App boot={boot} />
    </BrowserRouter>
    <UpdateToast />
  </StrictMode>,
);
