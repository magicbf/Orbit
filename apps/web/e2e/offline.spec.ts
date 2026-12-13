import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { acceptRequest, sendThroughUi, signUpThroughUi, uniqueName } from './helpers';
import type { World } from './world';

async function newUser(browser: Browser, world: World, prefix: string): Promise<{ page: Page; context: BrowserContext; username: string }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { page, context, username: account.username };
}

/**
 * The service worker is installed, has finished precaching the shell and controls the page (its `clients.claim()` has
 * landed). Only then is the first visit over: an offline navigation right after activation, before the page is
 * controlled, failed once on CI with `ERR_INTERNET_DISCONNECTED`.
 */
async function shellCached(page: Page): Promise<void> {
  await page.waitForFunction(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg?.active?.state !== 'activated') return false;
    if (navigator.serviceWorker.controller === null) return false;
    const names = (await caches.keys()).filter((n) => n.startsWith('orbit-static-'));
    if (names.length === 0) return false;
    const cache = await caches.open(names[0] ?? '');
    return (await cache.match('/index.html')) !== undefined;
  });
}

const pill = (page: Page) => page.getByRole('status').filter({ hasText: 'Offline, will retry' }).first();

test('a message sent while offline shows queued, survives a reload, and is delivered exactly once after going online', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const b = await newUser(browser, world, 'bob');
  await sendThroughUi(a.page, b.username, 'online one');
  await expect(a.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(1);
  await acceptRequest(b.page, a.username);
  await shellCached(a.page);

  await a.context.setOffline(true);
  await a.page.getByRole('textbox', { name: `Message ${b.username}` }).fill('sent while offline');
  await a.page.getByRole('button', { name: 'Send' }).click();
  const queued = a.page.getByRole('article', { name: /^You, .*waiting to send$/ }).filter({ hasText: 'sent while offline' });
  await expect(queued).toBeVisible();
  await expect(queued.locator('[data-mark="queued"]')).toBeVisible();

  // Offline reload: the shell comes from the service worker, the queue from the encrypted store.
  await a.page.reload();
  await a.page.getByRole('link', { name: new RegExp(`^${b.username}\\b`) }).click();
  const queuedAgain = a.page.getByRole('article', { name: /^You, .*waiting to send$/ }).filter({ hasText: 'sent while offline' });
  await expect(queuedAgain).toBeVisible();
  await expect(b.page.getByText('sent while offline')).toHaveCount(0);

  await a.context.setOffline(false);
  await expect(a.page.getByRole('article', { name: /^You, .*, sent$/ }).filter({ hasText: 'sent while offline' })).toBeVisible({ timeout: 30_000 });
  await b.page.getByRole('link', { name: new RegExp(`^${a.username}\\b`) }).click();
  const received = b.page.getByRole('region', { name: 'Messages' }).getByText('sent while offline', { exact: true });
  await expect(received).toHaveCount(1);
  // Give a duplicate time to show up, then count again: exactly once on both sides.
  await b.page.waitForTimeout(1500);
  await expect(received).toHaveCount(1);
  await expect(a.page.getByRole('region', { name: 'Messages' }).getByText('sent while offline', { exact: true })).toHaveCount(1);

  await a.context.close();
  await b.context.close();
});

test('the connection pill appears offline and disappears online', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  await expect(pill(a.page).getByText('Offline, will retry')).toHaveCount(0);

  await a.context.setOffline(true);
  await expect(pill(a.page).getByText('Offline, will retry')).toBeVisible({ timeout: 30_000 });

  await a.context.setOffline(false);
  await expect(a.page.getByText('Offline, will retry')).toHaveCount(0, { timeout: 30_000 });
  await a.context.close();
});

test('the app shell loads offline after the first visit (service worker)', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await shellCached(page);

  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  // A deep link is answered with the shell too.
  await page.goto('/create');
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await context.close();
});

test('API requests are never served from the service worker cache', async ({ browser, world }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const apiResponses: { url: string; fromServiceWorker: boolean }[] = [];
  const shellResponses: { url: string; fromServiceWorker: boolean }[] = [];
  page.on('response', (r) => {
    (r.url().startsWith(world.url) ? apiResponses : shellResponses).push({ url: r.url(), fromServiceWorker: r.fromServiceWorker() });
  });

  await signUpThroughUi(page, world, uniqueName('ann'));
  await shellCached(page);
  // Reload under the worker's control and use the API again (the sign-in's requests, the device list).
  await page.reload();
  await page.getByRole('link', { name: 'Devices' }).first().click();
  await expect(page.locator('.device-row')).toHaveCount(1);
  // A send to a name nobody has: the bundle request goes to the API and is refused, not cached.
  await sendThroughUi(page, uniqueName('nobody'), 'to nobody');

  expect(apiResponses.length).toBeGreaterThan(0);
  expect(apiResponses.filter((r) => r.fromServiceWorker)).toEqual([]);
  // The worker did serve the shell (so the check above is not vacuous).
  expect(shellResponses.some((r) => r.fromServiceWorker)).toBe(true);

  // Nothing of the API is in any cache either.
  const cached = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
    return urls;
  });
  expect(cached.length).toBeGreaterThan(0);
  expect(cached.filter((u) => u.startsWith(world.url) || u.includes('/v1/'))).toEqual([]);
  await context.close();
});
