import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  acceptRequest,
  linkThroughUi,
  sendThroughUi,
  signInToLinkScreen,
  signUpThroughUi,
  typeCode,
  uniqueName,
  watchConsole,
  type Account,
} from './helpers';
import type { World } from './world';

async function newUser(browser: Browser, world: World, prefix: string): Promise<{ page: Page; context: BrowserContext; account: Account; console: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { page, context, account, console: messages };
}

const messages = (page: Page) => page.getByRole('region', { name: 'Messages' });
const row = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(`^${name}\\b`) });

/** A fresh browser signs in as `account`, chooses "Use your recovery code instead" and restores with `code`. */
async function restoreWithCode(browser: Browser, world: World, account: Account, code: string): Promise<{ page: Page; context: BrowserContext }> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await signInToLinkScreen(page, world, account);
    await page.getByRole('button', { name: 'Use your recovery code instead' }).click();
    await page.getByLabel('Recovery code').fill(code);
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible({ timeout: 30_000 });
    return { page, context };
  } catch (e) {
    // A browser that stays open would keep an awaiting client alive for the rest of the run.
    await context.close();
    throw e;
  }
}

test('link: a new browser links from a signed-in device and receives later messages on both', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const c = await newUser(browser, world, 'cat');
  const second = await browser.newContext();
  const b = await second.newPage();
  const bConsole = watchConsole(b);
  await linkThroughUi(a.page, b, world, a.account);

  await a.page.getByRole('link', { name: 'Devices' }).first().click();
  await expect(a.page.locator('.device-row')).toHaveCount(2);
  await expect(a.page.getByText('Waiting to link')).toHaveCount(0);

  // Cat is a stranger to ann: she writes, ann accepts on this browser, and the conversation is on both.
  await sendThroughUi(c.page, a.account.username, 'hello to both of your browsers');
  await acceptRequest(a.page, c.account.username);
  await a.page.getByRole('link', { name: 'Chats' }).first().click();
  await row(a.page, c.account.username).click();
  await expect(messages(a.page).getByText('hello to both of your browsers', { exact: true })).toBeVisible();
  // The accept reaches the linked browser too: the request is gone there and the chat is in its list.
  await expect(b.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${c.account.username}\\b`) })).toHaveCount(0);
  await row(b, c.account.username).click();
  await expect(messages(b).getByText('hello to both of your browsers', { exact: true })).toBeVisible();

  expect(bConsole).toEqual([]);
  await second.close();
  await a.context.close();
  await c.context.close();
});

test('R1: a fresh browser restores with the recovery code and finds the contact trusted, without a key-changed banner', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const c = await newUser(browser, world, 'cat');
  await sendThroughUi(a.page, c.account.username, 'so that you are a contact');

  // The pin reaches the contact backup some time after the first message, and nothing on screen says when. A restore
  // that finds no pin yet is not a failure of the product, so each attempt is a fresh browser and the whole check is
  // retried until the backup that carries the contact has been uploaded.
  await expect(async () => {
    const d = await restoreWithCode(browser, world, a.account, a.account.recoveryCode);
    try {
      await d.page.getByRole('button', { name: 'New chat' }).first().click();
      await d.page.getByRole('dialog').getByLabel('Username').fill(c.account.username);
      await d.page.getByRole('button', { name: 'Start chat' }).click();
      await expect(d.page.getByRole('complementary', { name: 'Contact details' }).getByText('Key pinned on first message')).toBeVisible({ timeout: 3_000 });
      await expect(d.page.getByRole('region', { name: 'Key changed' })).toHaveCount(0);
    } finally {
      await d.context.close();
    }
  }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 3_000] });

  await a.context.close();
  await c.context.close();
});

test('R2: a fresh browser recovers through /recover; the old device is signed out on its next action; the new password and authenticator sign in and the old password does not', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  // The old device gets no push: its next request is what finds out that it was signed out.
  await a.page.routeWebSocket(/.*/, (ws) => void ws.close());
  await a.page.reload();
  await expect(a.page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();

  const context = await browser.newContext();
  const page = await context.newPage();
  const seen = watchConsole(page);

  await page.goto('/');
  await page.getByRole('link', { name: 'Forgot your password or lost your authenticator?' }).click();
  await expect(page.getByRole('heading', { name: 'Recover your account' })).toBeVisible();
  await page.getByLabel('Username').fill(a.account.username);
  await page.getByLabel('Recovery code').fill(a.account.recoveryCode);
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Set up a new authenticator and password' })).toBeVisible();
  const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');
  expect(key).toMatch(/^[A-Z2-7]{16,}$/);
  const password = `new pw ${a.account.username} horse staple`;
  await page.getByLabel('New password', { exact: true }).fill(password);
  await page.getByLabel('Repeat new password').fill(password);
  await typeCode(page, world.nextTotp(key));
  await page.getByRole('button', { name: 'Reset and sign in' }).click();

  await expect(page.getByRole('heading', { name: 'Your account is back' })).toBeVisible();
  await page.getByRole('button', { name: 'Open Orbit' }).click();
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible({ timeout: 30_000 });

  // The old device's next action (a request) finds its token revoked and shows the signed-out screen.
  await a.page.getByRole('link', { name: 'Devices' }).first().click();
  await expect(a.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible({ timeout: 30_000 });

  // The new credentials work on another browser; the old password does not.
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await otherPage.goto('/');
  await otherPage.getByLabel('Username').fill(a.account.username);
  await otherPage.getByLabel('Password', { exact: true }).fill(a.account.password);
  await typeCode(otherPage, world.nextTotp(key));
  await otherPage.getByRole('button', { name: 'Continue' }).click();
  await expect(otherPage.getByRole('alert')).toBeVisible();
  await expect(otherPage.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await signInToLinkScreen(otherPage, world, { username: a.account.username, password, totpSecret: key });

  expect(seen).toEqual([]);
  await other.close();
  await context.close();
  await a.context.close();
});

test('a new recovery code made in Settings restores a fresh browser; the old code is refused', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  await a.page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(a.page.getByText('Contact backup: on')).toBeVisible();
  await a.page.getByRole('button', { name: 'Make a new recovery code' }).click();
  await a.page.getByLabel('Your password').fill(a.account.password);
  await a.page.getByRole('button', { name: 'Make a new recovery code' }).last().click();
  await expect(a.page.getByText("It's shown only once.")).toBeVisible();
  const groups = await a.page.locator('.create__recovery-group').allInnerTexts();
  const newCode = groups.join('-');
  expect(newCode).toMatch(/^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$/);
  expect(newCode).not.toBe(a.account.recoveryCode);
  await a.page.getByLabel("I've stored my recovery code somewhere safe").check();
  await a.page.getByRole('button', { name: 'Done' }).click();
  await expect(a.page.getByText('Contact backup: on')).toBeVisible();

  const old = await browser.newContext();
  const oldPage = await old.newPage();
  await signInToLinkScreen(oldPage, world, a.account);
  await oldPage.getByRole('button', { name: 'Use your recovery code instead' }).click();
  await oldPage.getByLabel('Recovery code').fill(a.account.recoveryCode);
  await oldPage.getByRole('button', { name: 'Restore' }).click();
  await expect(oldPage.getByRole('alert')).toBeVisible();
  await expect(oldPage.getByRole('heading', { name: 'Link this browser' })).toBeVisible();
  await old.close();

  const d = await restoreWithCode(browser, world, a.account, newCode);
  await d.context.close();
  await a.context.close();
});

test('offline: Erase warns that the server cannot be reached; Erase anyway erases', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'eve');
  await a.page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(a.page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await a.context.setOffline(true);
  await a.page.getByRole('button', { name: 'Erase this browser…' }).click();
  const dialog = a.page.getByRole('dialog', { name: 'Erase this browser?' });
  await dialog.getByLabel('Type erase to confirm').fill('erase');
  await dialog.getByRole('button', { name: 'Erase this browser' }).click();

  // A sign-out that hangs counts as unreachable once the transport gives up.
  await expect(dialog.getByText("Orbit couldn't reach the server.")).toBeVisible({ timeout: 45_000 });
  // Back online before the click: the reload that erasing triggers must not race the network change.
  await a.context.setOffline(false);
  await dialog.getByRole('button', { name: 'Erase anyway' }).click();
  // The page reloads clean: the sign-in screen no longer remembers the username, and the browser can make an account again.
  await expect(a.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible({ timeout: 30_000 });
  await expect(a.page.getByLabel('Username')).toBeVisible();
  await a.page.getByRole('link', { name: 'Create account' }).click();
  await expect(a.page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await a.context.close();
});
