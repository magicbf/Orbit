import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  acceptRequest,
  linkThroughUi,
  dumpIndexedDb,
  sendThroughUi,
  signInThroughUi,
  signUpThroughUi,
  typeCode,
  uniqueName,
  watchConsole,
  watchUrls,
  type Account,
} from './helpers';
import type { World } from './world';

/** A fresh browser context (own storage, own tab lock) with one page. */
async function newUser(browser: Browser, world: World, prefix: string): Promise<{ page: Page; context: BrowserContext; account: Account; console: string[] }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { page, context, account, console: messages };
}

const messages = (page: Page) => page.getByRole('region', { name: 'Messages' });
const row = (page: Page, name: string) => page.getByRole('link', { name: new RegExp(`^${name}\\b`) });

test('two users sign up in two browser contexts, exchange messages both ways and see delivery ticks', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const b = await newUser(browser, world, 'bob');

  await sendThroughUi(a.page, b.account.username, 'hello bob');
  // The server has it: the clock mark becomes a tick.
  await expect(a.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(1);
  await expect(a.page.locator('.bubble--out [data-mark="queued"]')).toHaveCount(0);

  // Bob does not know ann: the first message is a request. Once accepted it is a conversation in his list, unread.
  await acceptRequest(b.page, a.account.username);
  await expect(row(b.page, a.account.username).getByText('1 unread')).toBeVisible();
  await row(b.page, a.account.username).click();
  await expect(b.page.getByRole('article', { name: new RegExp(`^${a.account.username}, `) }).getByText('hello bob')).toBeVisible();

  await sendThroughUi(b.page, a.account.username, 'hi ann, got it');
  await expect(b.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(1);
  await expect(a.page.getByRole('article', { name: new RegExp(`^${b.account.username}, `) }).getByText('hi ann, got it')).toBeVisible();

  expect(a.console).toEqual([]);
  expect(b.console).toEqual([]);
  await a.context.close();
  await b.context.close();
});

test("history and unread survive a reload", async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const b = await newUser(browser, world, 'bob');

  // The first message is a request; bob accepts it (it is then unread in his list) and the second one follows.
  await sendThroughUi(a.page, b.account.username, 'first');
  await acceptRequest(b.page, a.account.username);
  await sendThroughUi(a.page, b.account.username, 'second');
  await expect(row(b.page, a.account.username).getByText('2 unread')).toBeVisible();
  await expect(b.page).toHaveTitle('(2) Orbit');

  await b.page.reload();
  await expect(b.page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await expect(row(b.page, a.account.username).getByText('2 unread')).toBeVisible();
  await expect(b.page).toHaveTitle('(2) Orbit');

  await row(b.page, a.account.username).click();
  await expect(messages(b.page).getByText('second', { exact: true })).toBeVisible();
  await expect(b.page).toHaveTitle('Orbit');
  await b.page.reload();
  await expect(messages(b.page).getByText('first', { exact: true })).toBeVisible();
  await expect(messages(b.page).getByText('second', { exact: true })).toBeVisible();
  await expect(b.page).toHaveTitle('Orbit');
  // Read stays read after the reload.
  await b.page.getByRole('link', { name: 'Chats' }).first().click();
  await expect(row(b.page, a.account.username).getByText(/unread/)).toHaveCount(0);

  // Alice's own history is there after her reload too.
  await a.page.reload();
  await expect(a.page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await row(a.page, b.account.username).click();
  await expect(messages(a.page).getByText('first', { exact: true })).toBeVisible();
  await expect(messages(a.page).getByText('second', { exact: true })).toBeVisible();

  await a.context.close();
  await b.context.close();
});

test('sign out and sign in again on the same browser keeps history', async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const b = await newUser(browser, world, 'bob');
  await sendThroughUi(a.page, b.account.username, 'before sign out');

  await a.page.getByRole('link', { name: 'Settings' }).first().click();
  await a.page.getByRole('button', { name: 'Sign out' }).click();
  await expect(a.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(a.page.getByText(a.account.username, { exact: true })).toBeVisible();
  // The username is remembered; the password is not.
  await expect(a.page.getByLabel('Password', { exact: true })).toHaveValue('');

  await signInThroughUi(a.page, world, a.account);
  await row(a.page, b.account.username).click();
  await expect(messages(a.page).getByText('before sign out', { exact: true })).toBeVisible();
  // Still able to send after signing in again.
  await sendThroughUi(a.page, b.account.username, 'after sign in');
  await expect(b.page.getByRole('link', { name: new RegExp(`^${a.account.username}\\b`) })).toBeVisible();

  await a.context.close();
  await b.context.close();
});

test('removing another device: user B logs in a second client in a separate context, Devices shows it, Remove signs that client out', async ({ browser, world }) => {
  const b = await newUser(browser, world, 'bob');
  const second = await browser.newContext();
  const page2 = await second.newPage();
  await linkThroughUi(b.page, page2, world, b.account);

  await b.page.getByRole('link', { name: 'Devices' }).first().click();
  await expect(b.page.getByRole('heading', { name: 'Devices' })).toBeVisible();
  await expect(b.page.locator('.device-row')).toHaveCount(2);
  await expect(b.page.getByText('This device')).toBeVisible();

  await b.page.getByRole('button', { name: /^Remove device/ }).click();
  await b.page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(b.page.locator('.device-row')).toHaveCount(1);

  // The removed client learns of it (its socket is closed as revoked) and shows sign-in with the reason.
  await expect(page2.getByText('This device was signed out from another device.')).toBeVisible();
  await expect(page2.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

  await second.close();
  await b.context.close();
});

test("a stranger's first message shows as a request; accepting it makes the conversation", async ({ browser, world }) => {
  const a = await newUser(browser, world, 'ann');
  const b = await newUser(browser, world, 'bob');
  // Bob is on another page when the first message arrives.
  await b.page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(b.page.getByRole('heading', { name: 'Settings' })).toBeVisible();

  await sendThroughUi(a.page, b.account.username, 'you do not know me yet');
  const request = b.page.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${a.account.username}\\b`) });
  await expect(request).toContainText('you do not know me yet');
  // A request is not a chat and does not count as unread.
  await expect(b.page).toHaveTitle('Orbit');
  await expect(b.page.getByRole('list', { name: 'Chats' }).getByRole('link', { name: new RegExp(`^${a.account.username}\\b`) })).toHaveCount(0);

  await acceptRequest(b.page, a.account.username);
  await expect(row(b.page, a.account.username)).toContainText('you do not know me yet');
  await expect(row(b.page, a.account.username).getByText('1 unread')).toBeVisible();
  await row(b.page, a.account.username).click();
  await expect(messages(b.page).getByText('you do not know me yet', { exact: true })).toBeVisible();

  await a.context.close();
  await b.context.close();
});

test('erase this browser then sign up again as someone else works; before erase, creating another account is blocked with the explanation', async ({ browser, world }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  const first = await signUpThroughUi(page, world, uniqueName('eve'));

  await page.getByRole('link', { name: 'Settings' }).first().click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

  // One account per browser: the create screen explains instead of offering a form.
  await page.getByRole('link', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'This browser already has an account' })).toBeVisible();
  await expect(page.getByText(first.username, { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);

  await page.getByRole('button', { name: 'Erase this browser' }).click();
  const dialog = page.getByRole('dialog', { name: 'Erase this browser?' });
  await expect(dialog.getByRole('button', { name: 'Erase this browser' })).toBeDisabled();
  await dialog.getByLabel('Type erase to confirm').fill('erase');
  await dialog.getByRole('button', { name: 'Erase this browser' }).click();

  // The page reloads clean; a new account can be made here.
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await expect(page.getByLabel('Username')).toBeVisible();
  const second = await signUpThroughUi(page, world, uniqueName('fay'));
  expect(second.username).not.toBe(first.username);
  await page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(page.getByText(second.username, { exact: true })).toBeVisible();
  expect(messages).toEqual([]);
  await context.close();
});

test('create account: Back on the authenticator and recovery steps does not lose the secret; a reload resumes step 2 without the QR code', async ({ browser, world }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('dialog', (d) => void d.accept());
  const name = uniqueName('gus');
  await page.goto('/');
  await page.getByRole('link', { name: 'Create account' }).click();
  // The sign-in form has Username and Password fields too: wait for the route to change before filling in.
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill('a long enough password');
  await page.getByLabel('Repeat password').fill('a long enough password');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');

  // Back stays on the step, keeps the key on screen and explains.
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  await expect(page.locator('.create__key-value')).toHaveText(/\S/);
  await expect(page.getByRole('status').filter({ hasText: 'Going back would lose your authenticator key' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/create');

  await typeCode(page, world.nextTotp(key));
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
  const code = (await page.locator('.create__recovery-group').allInnerTexts()).join('-');

  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Going back would lose your recovery code' })).toBeVisible();
  expect((await page.locator('.create__recovery-group').allInnerTexts()).join('-')).toBe(code);

  await page.getByLabel("I've stored my recovery code somewhere safe").check();
  await page.getByRole('button', { name: 'Finish and open Orbit' }).click();
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  // After Finish the sentinel is gone: Back no longer leads to a secret screen.
  expect(await page.evaluate(() => document.body.innerText.includes('Save your recovery code'))).toBe(false);
  await context.close();

  // Reload at step 2: the sign-up resumes without the secret (it was never stored).
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  page2.on('dialog', (d) => void d.accept());
  await page2.goto('/create');
  await page2.getByLabel('Username').fill(uniqueName('hal'));
  await page2.getByLabel('Password', { exact: true }).fill('a long enough password');
  await page2.getByLabel('Repeat password').fill('a long enough password');
  await page2.getByRole('button', { name: 'Continue' }).click();
  await expect(page2.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  await page2.reload();
  await expect(page2.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  await expect(page2.getByText('This page was reloaded during sign-up.')).toBeVisible();
  await expect(page2.locator('.create__key-value')).toHaveCount(0);
  await expect(page2.getByLabel('Password', { exact: true })).toBeVisible();
  await context2.close();
});

test('secrets: the recovery code, the TOTP secret and the password appear in no storage, URL, page text or console message outside their step', async ({ browser, world }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  const urls = watchUrls(page);
  const requestUrls: string[] = [];
  page.on('request', (r) => requestUrls.push(r.url()));
  const name = uniqueName('ivy');
  const password = `Zq-${name}-unique pass phrase 9`;

  await page.goto('/create');
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Repeat password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  const text = (): Promise<string> => page.evaluate(() => document.body.innerText);
  const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');
  const grouped = (await page.locator('.create__key-value').innerText()).trim();
  // The key is on screen at this step (that is its step), the password never is.
  expect(await text()).toContain(grouped);
  expect(await text()).not.toContain(password);

  await typeCode(page, world.nextTotp(key));
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
  const recoveryCode = (await page.locator('.create__recovery-group').allInnerTexts()).join('-');
  const recoveryText = await text();
  // Step 3 shows the recovery code and no longer the key or the password.
  expect(recoveryText).not.toContain(grouped);
  expect(recoveryText).not.toContain(key);
  expect(recoveryText).not.toContain(password);

  await page.getByLabel("I've stored my recovery code somewhere safe").check();
  await page.getByRole('button', { name: 'Finish and open Orbit' }).click();
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();

  /** Each secret in the forms a leak could take: as shown (grouped), ungrouped, and lower or upper case of both. */
  const variants = (value: string, separators: RegExp): Record<string, string> => {
    const forms = [value, value.replace(separators, '')];
    return Object.fromEntries(forms.flatMap((f, i) => [[`${i === 0 ? 'grouped' : 'ungrouped'}`, f], [`${i === 0 ? 'grouped' : 'ungrouped'}-lower`, f.toLowerCase()], [`${i === 0 ? 'grouped' : 'ungrouped'}-upper`, f.toUpperCase()]]));
  };
  const secrets: Record<string, string> = {};
  for (const [name, forms] of Object.entries({
    password: variants(password, /(?!)/g),
    recoveryCode: variants(recoveryCode, /-/g),
    totpSecret: variants(key, /\s+/g),
    totpSecretGrouped: variants(grouped, /\s+/g),
  })) {
    for (const [form, v] of Object.entries(forms)) secrets[`${name}/${form}`] = v;
  }
  expect(new Set(Object.values(secrets)).size).toBeGreaterThanOrEqual(8);
  const hits = (haystack: string): string[] => Object.entries(secrets).filter(([, v]) => haystack.includes(v)).map(([k]) => k);
  const every = async (): Promise<void> => {
    const local = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
    const session = await page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));
    expect(hits(local), 'localStorage').toEqual([]);
    expect(hits(session), 'sessionStorage').toEqual([]);
    expect(hits(await text()), 'document text').toEqual([]);
    expect(hits(await page.evaluate(() => Array.from(document.querySelectorAll('input, textarea')).map((i) => (i as HTMLInputElement).value).join('\n'))), 'field values').toEqual([]);
    expect(hits(await dumpIndexedDb(page)), 'IndexedDB').toEqual([]);
    // The encoded forms of the secrets in the URL history, request URLs and the history state.
    const where = [...urls, ...requestUrls, await page.evaluate(() => `${location.href}\n${JSON.stringify(history.state)}`)].join('\n');
    const encoded = Object.values(secrets).flatMap((v) => [v, encodeURIComponent(v), encodeURIComponent(v.replace(/\s+/g, ''))]);
    expect(encoded.filter((v) => where.includes(v)), 'URLs and history').toEqual([]);
    expect(messages.filter((m) => Object.values(secrets).some((v) => m.includes(v))), 'console').toEqual([]);
  };
  await every();
  // The same after a reload and after visiting every page.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  for (const link of ['Devices', 'Settings']) {
    await page.getByRole('link', { name: link }).first().click();
    await expect(page.getByRole('heading', { name: link, exact: true })).toBeVisible();
  }
  await every();
  expect(messages).toEqual([]);
  await context.close();
});
