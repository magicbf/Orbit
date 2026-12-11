import { test as base } from '@playwright/test';
import { startWorld, type World } from './world';

export const API_PORT = 8787;
/** The Vite dev server (spike pages) and `vite preview` of the built app. */
export const WEB_ORIGINS = ['http://127.0.0.1:5173', 'http://127.0.0.1:4173'];

/** `world`: one real server and test database per worker (the config runs a single worker). */
export const test = base.extend<Record<never, never>, { world: World }>({
  world: [
    async ({}, use) => {
      const world = await startWorld({ corsOrigin: WEB_ORIGINS, port: API_PORT });
      try {
        await use(world);
      } finally {
        await world.close();
      }
    },
    { scope: 'worker' },
  ],
});

export { expect } from '@playwright/test';
