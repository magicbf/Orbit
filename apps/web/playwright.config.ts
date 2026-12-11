import { defineConfig, devices } from '@playwright/test';

const API = 'http://127.0.0.1:8787';
const chromiumPath = process.env['PLAYWRIGHT_CHROMIUM_PATH'];
/**
 * Vite (8) records each running dev/preview server in a lock file and refuses to start while the recorded process is
 * alive. Stopped with SIGINT it removes its lock before exiting; killed outright, a run started right after can trip on
 * the lock of a server still being torn down.
 */
const gracefulShutdown = { signal: 'SIGINT', timeout: 5_000 } as const;

/**
 * One worker: every test shares the worker's world (a real server on 127.0.0.1:8787 with its own test database, see
 * `e2e/fixtures.ts`). The Vite dev server (5173) serves the dev-only spike pages; `vite preview` (4173) serves the
 * production build of the app, built against the e2e API.
 */
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: 0,
  reporter: 'list',
  timeout: 60_000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(chromiumPath === undefined || chromiumPath === '' ? {} : { launchOptions: { executablePath: chromiumPath } }),
      },
    },
    // The other engines run the storage contract only, and skip it where their browser is not installed (see
    // e2e/idb-store.spec.ts): the development container has Chromium alone.
    { name: 'firefox', testMatch: 'idb-store.spec.ts', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', testMatch: 'idb-store.spec.ts', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: [
    {
      command: 'vite --host 127.0.0.1 --port 5173 --strictPort',
      url: 'http://127.0.0.1:5173/',
      reuseExistingServer: false,
      timeout: 60_000,
      gracefulShutdown,
    },
    {
      command: 'vite build && node scripts/build-sw.ts && vite preview --host 127.0.0.1 --port 4173 --strictPort',
      url: 'http://127.0.0.1:4173',
      env: { VITE_ORBIT_API: API },
      reuseExistingServer: false,
      timeout: 120_000,
      gracefulShutdown,
    },
  ],
});
