import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** The spike page is a dev-only entry, served by the Vite dev server (not part of `vite build`). */
const SPIKE_URL = 'http://127.0.0.1:5173/spike/spike.html';
const SPIKE_CSP = "script-src 'self' 'wasm-unsafe-eval'";

interface SpikeResult {
  ok: boolean;
  log: string[];
  sent?: string;
  received?: string;
}

declare global {
  interface Window {
    runSpike(apiBase: string): Promise<SpikeResult>;
  }
}

/** Collects page console errors and failed requests; the spike asks the world for TOTP codes. */
const trace: string[] = [];

async function openSpike(page: Page, nextTotp: (secret: string) => string, csp?: string) {
  const errors: string[] = [];
  trace.length = 0;
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('requestfailed', (req) => errors.push(`requestfailed: ${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));
  // DIAGNOSTIC (CI-only failure): every API request's lifecycle with times, printed when the errors check fails.
  const t0 = Date.now();
  const at = () => `+${Date.now() - t0}ms`;
  page.on('request', (req) => {
    if (req.url().includes('/v1/')) trace.push(`${at()} request ${req.method()} ${req.url()}`);
  });
  page.on('response', (res) => {
    if (res.url().includes('/v1/')) trace.push(`${at()} response ${res.status()} ${res.request().method()} ${res.url()}`);
  });
  page.on('requestfinished', (req) => {
    if (req.url().includes('/v1/')) trace.push(`${at()} finished ${req.method()} ${req.url()}`);
  });
  page.on('requestfailed', (req) => trace.push(`${at()} FAILED ${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));
  await page.exposeFunction('nextTotp', nextTotp);
  const url = csp === undefined ? SPIKE_URL : `${SPIKE_URL}?csp=${encodeURIComponent(csp)}`;
  await page.goto(url);
  await page.waitForFunction(() => typeof window.runSpike === 'function', undefined, { timeout: 15_000 });
  return errors;
}

test('client-core runs in Chromium', async ({ page, world }) => {
  const errors = await openSpike(page, (s) => world.nextTotp(s));
  const result = await page.evaluate((api) => window.runSpike(api), world.url);
  expect(result.ok, result.log.join('\n')).toBe(true);
  expect(result.sent).toBeDefined();
  expect(result.received).toBe(result.sent);
  expect(errors, [...result.log, ...trace].join('\n')).toEqual([]);
});

test('libsodium loads without unsafe-eval', async ({ page, world }) => {
  const errors = await openSpike(page, (s) => world.nextTotp(s), SPIKE_CSP);
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toBe(SPIKE_CSP);
  const result = await page.evaluate((api) => window.runSpike(api), world.url);
  expect(result.ok, result.log.join('\n')).toBe(true);
  expect(result.received).toBe(result.sent);
  expect(errors, [...result.log, ...trace].join('\n')).toEqual([]);
  // The policy is in force, not merely present: the page may not evaluate a string. (Probed with a string timer:
  // code that `page.evaluate` runs is exempt from the page's CSP.) Its console error comes after the check above.
  const evalBlocked = await page.evaluate(async () => {
    const w = window as unknown as { probed?: boolean };
    window.setTimeout('window.probed = true', 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return w.probed !== true;
  });
  expect(evalBlocked).toBe(true);
});
