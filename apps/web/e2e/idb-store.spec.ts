import { existsSync } from 'node:fs';
import { type BrowserType, chromium, expect, firefox, type Page, test, webkit } from '@playwright/test';
import type { AadResult, AtomicResult, EraseResult, OrderResult } from '../spike/idb';

/**
 * A reduced `Store` contract of `IdbStore` (order, atomic batch, AAD, erase) in each real browser engine, through the
 * dev-only page `spike/idb.html`. Needs no Orbit server. Firefox and WebKit run only where their Playwright browsers
 * are installed; Chromium always runs.
 */
const IDB_URL = 'http://127.0.0.1:5173/spike/idb.html';

const engines: Record<string, BrowserType> = { chromium, firefox, webkit };

test.skip(({ browserName }) => {
  if (browserName === 'chromium') return false;
  const engine = engines[browserName];
  return engine === undefined || !existsSync(engine.executablePath());
}, 'this browser engine is not installed');

function codeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function openPage(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  await page.goto(IDB_URL);
  await page.waitForFunction(() => typeof window.idbSpike === 'object', undefined, { timeout: 15_000 });
  return errors;
}

let counter = 0;
function dbName(): string {
  counter += 1;
  return `orbit-e2e-${Date.now()}-${counter}`;
}

test('list is ascending in code-unit order and limited to the prefix', async ({ page }) => {
  const errors = await openPage(page);
  const r: OrderResult = await page.evaluate((name) => window.idbSpike.order(name), dbName());
  expect(r.listed).toEqual([...r.inside].sort(codeUnitOrder));
  expect(r.all).toEqual([...r.inserted].sort(codeUnitOrder));
  expect(errors).toEqual([]);
});

test('a failing batch leaves nothing and concurrent batches are each atomic', async ({ page }) => {
  const errors = await openPage(page);
  const r: AtomicResult = await page.evaluate((name) => window.idbSpike.atomic(name), dbName());
  expect(r.rejected).toBe(true);
  expect(r.afterFailed).toEqual([{ key: 'keep', value: 'kept' }]);
  expect(r.concurrentValues).toHaveLength(5);
  expect(new Set(r.concurrentValues).size).toBe(1);
  expect(errors).toEqual([]);
});

test('values are encrypted and bound to their key', async ({ page }) => {
  const errors = await openPage(page);
  const r: AadResult = await page.evaluate((name) => window.idbSpike.aad(name), dbName());
  expect(r.ivLength).toBe(12);
  expect(r.plaintextVisible).toBe(false);
  expect(r.movedError).toBe('StorageUnreadableError:decrypt_failed');
  expect(r.original).toBe('PLAINTEXT-MARKER');
  expect(errors).toEqual([]);
});

test('eraseDatabase closes the open store, removes the data and a new open starts empty', async ({ page }) => {
  const errors = await openPage(page);
  const name = dbName();
  const r: EraseResult = await page.evaluate((n) => window.idbSpike.erase(n), name);
  expect(r.oldStoreError).toMatch(/closed/);
  expect(r.databasesAfter).not.toContain(name);
  expect(r.freshGet).toBeUndefined();
  expect(r.freshList).toBe(0);
  expect(errors).toEqual([]);
});
