import type { Browser, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { signUpThroughUi, uniqueName } from './helpers';
import type { World } from './world';

const OTHER_TAB = 'Orbit is open in another tab';

/** Polls the server's open WebSocket count (every 20 ms) until `stop()`; `max` is the most seen at once. */
function watchSockets(world: World): { stop(): number } {
  let max = 0;
  const timer = setInterval(() => {
    max = Math.max(max, world.openSockets());
  }, 20);
  return {
    stop() {
      clearInterval(timer);
      return max;
    },
  };
}

/** Every request a page makes to the API or over a WebSocket, from now on. */
function watchApi(page: Page, world: World): string[] {
  const seen: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(world.url)) seen.push(`${r.method()} ${r.url()}`);
  });
  page.on('websocket', (ws) => seen.push(`WS ${ws.url()}`));
  return seen;
}

async function signedInTab(world: World, browser: Browser) {
  const context = await browser.newContext();
  const first = await context.newPage();
  await signUpThroughUi(first, world, uniqueName('ann'));
  await expect.poll(() => world.openSockets()).toBe(1);
  return { context, first };
}

test('a second tab shows the other-tab screen and sends no request to the API', async ({ browser, world }) => {
  const { context, first } = await signedInTab(world, browser);
  const second = await context.newPage();
  const api = watchApi(second, world);
  await second.goto('/');
  await expect(second.getByRole('heading', { name: OTHER_TAB })).toBeVisible();
  await second.waitForTimeout(1000);
  expect(api).toEqual([]);
  // The first tab is undisturbed.
  await expect(first.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  expect(world.openSockets()).toBe(1);
  await context.close();
});

test('closing the first tab lets the second take over and start', async ({ browser, world }) => {
  const { context, first } = await signedInTab(world, browser);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByRole('heading', { name: OTHER_TAB })).toBeVisible();

  await first.close();
  await expect(second.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await expect.poll(() => world.openSockets()).toBe(1);
  await context.close();
});

test('Use Orbit here moves the session and the first tab shows the other-tab screen', async ({ browser, world }) => {
  const { context, first } = await signedInTab(world, browser);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByRole('heading', { name: OTHER_TAB })).toBeVisible();

  await second.getByRole('button', { name: 'Use Orbit here' }).click();
  await expect(second.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await expect(first.getByRole('heading', { name: OTHER_TAB })).toBeVisible();

  // And back again.
  await first.getByRole('button', { name: 'Use Orbit here' }).click();
  await expect(first.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await expect(second.getByRole('heading', { name: OTHER_TAB })).toBeVisible();
  await context.close();
});

test('no two WebSockets are open for one account at any time', async ({ browser, world }) => {
  await expect.poll(() => world.openSockets()).toBe(0);
  const sockets = watchSockets(world);
  const { context, first } = await signedInTab(world, browser);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByRole('heading', { name: OTHER_TAB })).toBeVisible();

  // Hand the session back and forth, then close the holder.
  await second.getByRole('button', { name: 'Use Orbit here' }).click();
  await expect(second.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await first.getByRole('button', { name: 'Use Orbit here' }).click();
  await expect(first.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await first.close();
  await expect(second.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await expect.poll(() => world.openSockets()).toBe(1);

  expect(sockets.stop()).toBeLessThanOrEqual(1);
  await context.close();
  await expect.poll(() => world.openSockets()).toBe(0);
});
