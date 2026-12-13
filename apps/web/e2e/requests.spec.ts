import type { Browser, BrowserContext, Page, Request } from '@playwright/test';
import { expect, test } from './fixtures';
import { sendThroughUi, signUpThroughUi, uniqueName, watchConsole, type Account } from './helpers';
import type { World } from './world';

interface User {
  page: Page;
  context: BrowserContext;
  account: Account;
  console: string[];
}

async function newUser(browser: Browser, world: World, prefix: string): Promise<User> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { page, context, account, console: messages };
}

const messages = (page: Page) => page.getByRole('region', { name: 'Messages' });
const requestRow = (page: Page, name: string) => page.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${name}\\b`) });

/** Every sealed send (path and header names) the page makes, read once the browser has the full header set. */
function watchSealedSends(page: Page): () => Promise<Array<{ path: string; headers: string[] }>> {
  const pending: Array<Promise<{ path: string; headers: string[] } | null>> = [];
  page.on('request', (req: Request) => {
    const path = new URL(req.url()).pathname;
    if (!path.startsWith('/v1/sealed/messages/')) return;
    pending.push(req.allHeaders().then((h) => ({ path, headers: Object.keys(h).map((k) => k.toLowerCase()) })));
  });
  return async () => (await Promise.all(pending)).filter((x) => x !== null);
}

test('a stranger writes: one request without a chat; accept, reply on the sealed route, and the sender sees the reply', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  const sealedSends = watchSealedSends(bob.page);

  await sendThroughUi(alice.page, bob.account.username, 'hello from a stranger');

  // Bob: one request carrying the text, and no chat with alice.
  await expect(requestRow(bob.page, alice.account.username)).toHaveCount(1);
  await expect(requestRow(bob.page, alice.account.username)).toContainText('hello from a stranger');
  await expect(bob.page.getByRole('list', { name: 'Chats' }).getByRole('link', { name: new RegExp(`^${alice.account.username}\\b`) })).toHaveCount(0);

  await requestRow(bob.page, alice.account.username).click();
  await expect(bob.page.getByRole('list', { name: `Messages from ${alice.account.username}` }).getByText('hello from a stranger')).toBeVisible();
  await bob.page.getByRole('button', { name: 'Accept' }).click();
  await expect(requestRow(bob.page, alice.account.username)).toHaveCount(0);

  // Bob replies; it goes to the sealed route with the delivery token and no Authorization header.
  await sendThroughUi(bob.page, alice.account.username, 'hi alice, got it');
  await expect(bob.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(1);
  await expect(messages(alice.page).getByText('hi alice, got it', { exact: true })).toBeVisible();

  const sends = await sealedSends();
  expect(sends.length).toBeGreaterThan(0);
  for (const s of sends) {
    expect(s.path).toBe(`/v1/sealed/messages/${alice.account.username}`);
    expect(s.headers).toContain('orbit-delivery-token');
    expect(s.headers).not.toContain('authorization');
  }

  expect(bob.console).toEqual([]);
  expect(alice.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});

test('a blocked stranger: their next message never appears; Settings lists them and Unblock removes them', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');

  await sendThroughUi(alice.page, bob.account.username, 'let me in');
  await requestRow(bob.page, alice.account.username).click();
  await bob.page.getByRole('button', { name: 'Block', exact: true }).click();
  const dialog = bob.page.getByRole('dialog', { name: `Block ${alice.account.username}?` });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Block', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(requestRow(bob.page, alice.account.username)).toHaveCount(0);

  // A later message from the blocked person is dropped: no request, no chat. A message from a second stranger,
  // sent afterwards, shows that the queue has been processed.
  await sendThroughUi(alice.page, bob.account.username, 'are you there?');
  const carol = await newUser(browser, world, 'carol');
  await sendThroughUi(carol.page, bob.account.username, 'a marker message');
  await expect(requestRow(bob.page, carol.account.username)).toHaveCount(1);
  await expect(requestRow(bob.page, alice.account.username)).toHaveCount(0);
  await expect(bob.page.getByText('are you there?')).toHaveCount(0);

  await bob.page.getByRole('link', { name: 'Settings' }).first().click();
  const blocked = bob.page.getByRole('heading', { name: 'Blocked people' });
  await expect(blocked).toBeVisible();
  await expect(bob.page.locator('.blocked-list__name', { hasText: alice.account.username })).toBeVisible();
  await bob.page.getByRole('button', { name: `Unblock ${alice.account.username}` }).click();
  await expect(blocked).toHaveCount(0);

  await alice.context.close();
  await bob.context.close();
  await carol.context.close();
});

test('safety codes: both sides see the same digits; verifying shows the Verified pill', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  await sendThroughUi(alice.page, bob.account.username, 'first');
  await requestRow(bob.page, alice.account.username).click();
  await bob.page.getByRole('button', { name: 'Accept' }).click();
  await sendThroughUi(bob.page, alice.account.username, 'second');
  await expect(messages(alice.page).getByText('second', { exact: true })).toBeVisible();

  const codeOf = async (page: Page, peer: string): Promise<string> => {
    // The details column reads the pinned key when it opens: open the chat anew so that it has the pin made by the
    // messages above (a pin made while the column is open is not announced).
    await page.getByRole('link', { name: 'Chats' }).first().click();
    await page.getByRole('link', { name: new RegExp(`^${peer}\\b`) }).click();
    const details = page.getByRole('complementary', { name: 'Contact details' });
    await details.getByRole('button', { name: 'Verify safety code' }).click();
    const sheet = page.getByRole('dialog', { name: `Safety code with ${peer}` });
    await expect(sheet).toBeVisible();
    const grid = sheet.getByRole('list').first();
    await expect(grid).toHaveAttribute('aria-label', /^(\d{5} ){11}\d{5}$/);
    await expect(sheet.getByRole('img', { name: 'QR code of the safety code' })).toBeVisible();
    return (await grid.getAttribute('aria-label')) ?? '';
  };

  const bobsView = await codeOf(bob.page, alice.account.username);
  await bob.page.keyboard.press('Escape');
  const alicesView = await codeOf(alice.page, bob.account.username);
  expect(alicesView).toBe(bobsView);

  const sheet = alice.page.getByRole('dialog', { name: `Safety code with ${bob.account.username}` });
  await sheet.getByRole('button', { name: 'I compared the numbers' }).click();
  await expect(sheet.getByRole('button', { name: 'Mark as not verified' })).toBeVisible();
  await alice.page.keyboard.press('Escape');
  await expect(alice.page.getByRole('complementary', { name: 'Contact details' }).getByText('Verified', { exact: true })).toBeVisible();
  await expect(alice.page.getByRole('banner').or(alice.page.locator('header')).getByText('Verified', { exact: true }).first()).toBeVisible();

  await alice.context.close();
  await bob.context.close();
});
