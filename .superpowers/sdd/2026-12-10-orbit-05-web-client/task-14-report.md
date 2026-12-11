# Task 14 report: PWA, service worker, CSP, dist checks

Status: DONE_WITH_CONCERNS

## Implemented
- `src/sw/sw-core.ts` (pure: shouldHandle, installAssets, activate, respond), `src/sw/sw.ts` (worker; no console; skipWaiting only on a page message).
- `scripts/build-sw.ts` (`buildSw(dist, apiBase)`: precache = every file in dist except sw.js and maps, version = sha256 over names and contents, bundles sw.ts through a second Vite build with `define`; config is written as the first line `const orbitSwConfig = {...};`), `scripts/csp.ts` (policy builder), `scripts/make-icons.ts` (Chromium via Playwright; maskable variant shrinks art to 80% on a full-bleed background). PNGs committed in `public/icons/`.
- `public/manifest.webmanifest`, `index.html` (manifest, icon, apple-touch-icon, theme-color), `vite.config.ts` (CSP meta via `transformIndexHtml`, build only, R4; named chunks `vendor-libsodium` and `vendor-react`, R12), `package.json` (`build` = `vite build && node scripts/build-sw.ts`, new `icons` script), `tsconfig.node.json` (`allowImportingTsExtensions`, `noEmit`, for the `.ts` import in vite.config).
- `src/app/register-sw.ts` (`registerServiceWorker`, production only), `src/app/UpdateToast.tsx` (self-contained; finds the registration itself; "Update available" + Reload; skipWaiting posted once; reload once on controllerchange), CSS for it in components.css.
- `deploy/headers.md`.
- Tests: `test/sw-core.test.ts` (7), `test/update-toast.test.tsx` (2), `test-dist/dist.test.ts` (7; real `vite build` into a temp dir plus `buildSw`, with `VITE_ORBIT_API=https://api.orbit.example`).

## TDD
RED (before any implementation), `pnpm exec vitest run sw-core update-toast dist`:
```
FAIL test/sw-core.test.ts  Error: Failed to resolve import "../src/sw/sw-core"
FAIL test/update-toast.test.tsx  Error: Failed to resolve import "../src/app/UpdateToast"
FAIL test-dist/dist.test.ts  Error: Cannot find module '../scripts/build-sw'
Test Files  3 failed (3)  Tests  no tests
```
GREEN: `pnpm --filter @orbit/web test` -> Test Files 38 passed, Tests 451 passed. `pnpm --filter @orbit/web typecheck` clean (both tsconfigs). `pnpm --filter @orbit/web build` clean, no warnings.

Extra manual check (not committed): vite preview + Chromium: SW installs, page becomes controlled, cache holds 19 precache entries, an offline navigation to /chats/x returns the shell (title Orbit), no console messages. Preview server stopped.

## Notes and concerns
1. Nothing calls `registerServiceWorker()` or mounts `<UpdateToast />` yet (Task 15 assembles); so the PWA is inert until then. UpdateToast needs no provider.
2. External-origin dist test: besides the API and w3.org namespaces, React's vendor chunk contains documentation URLs in warning strings (react.dev, reactjs.org, reactrouter.com, github.com/facebook/react, github.com/tc39, developer.mozilla.org, bugs.webkit.org) and `http://localhost` (URL parse base). They are allowed only in `vendor-react-*`, with a comment; never requested at runtime.
3. The no-`console.` dist test scans app chunks only (R12): everything not named `vendor-*`, including sw.js and `rolldown-runtime`. React is also split into `vendor-react` because React DOM itself references `console.error`.
4. When `VITE_ORBIT_API` is empty, connect-src is just `'self'`; documented in deploy/headers.md that the host header should add the page's own wss origin, since 'self' covering WebSockets is not universal.
5. Precache is every dist file (including all 7 Inter subset fonts, ~220 kB); precache uses plain URL strings (Request construction with `cache: 'reload'` is not testable under Node).
6. The libsodium dist test checks for the single named vendor chunk containing wasm; loadability under the CSP is left to Task 2's spike CSP test and e2e (not re-run here).
7. The CSP meta serializes `'` as `&#39;` (browser decodes it); the test decodes before comparing.
8. `node scripts/*.ts` relies on Node 22.18+ type stripping (Node here is 22.23); no tsx dependency added.
