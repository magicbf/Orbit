import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { acceptRequest, sendThroughUi, signUpThroughUi, uniqueName, watchConsole, type Account } from './helpers';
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
const own = (page: Page, text: string) => page.getByRole('article', { name: /^You, .*/ }).filter({ hasText: text });

/** alice writes first, bob accepts and answers, so both are trusted contacts with a session both ways. */
async function makeContacts(alice: User, bob: User): Promise<void> {
  await sendThroughUi(alice.page, bob.account.username, 'hello bob');
  await acceptRequest(bob.page, alice.account.username);
  await sendThroughUi(bob.page, alice.account.username, 'hello alice');
  await expect(messages(alice.page).getByText('hello alice', { exact: true })).toBeVisible();
}

async function openChat(page: Page, peer: string): Promise<void> {
  await page.getByRole('link', { name: new RegExp(`^${peer}\\b`) }).first().click();
  await expect(page.getByRole('textbox', { name: `Message ${peer}` })).toBeVisible();
}

test('bob reads alice\'s message and it shows "Read"; with receipts off the next one stays at one tick', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  await makeContacts(alice, bob);

  // Bob has the chat open, so alice's next message is read as it arrives.
  await sendThroughUi(alice.page, bob.account.username, 'read me');
  await expect(own(alice.page, 'read me').getByRole('img', { name: 'Read' })).toBeVisible();

  await bob.page.getByRole('link', { name: 'Settings' }).first().click();
  await bob.page.getByRole('switch', { name: 'Send read receipts' }).click();
  await expect(bob.page.getByRole('switch', { name: 'Send read receipts' })).not.toBeChecked();
  await openChat(bob.page, alice.account.username);

  await sendThroughUi(alice.page, bob.account.username, 'quiet read');
  await expect(messages(bob.page).getByText('quiet read', { exact: true })).toBeVisible();
  await expect(own(alice.page, 'quiet read').locator('[data-mark="sent"]')).toBeVisible();
  await expect(own(alice.page, 'quiet read').getByRole('img', { name: 'Read' })).toHaveCount(0);
  // Give a receipt time to arrive if one were wrongly sent.
  await alice.page.waitForTimeout(1500);
  await expect(own(alice.page, 'quiet read').getByRole('img', { name: 'Read' })).toHaveCount(0);

  expect(alice.console).toEqual([]);
  expect(bob.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});

test('bob types and alice sees "typing…" in the header until bob sends', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  await makeContacts(alice, bob);
  await openChat(alice.page, bob.account.username);
  await openChat(bob.page, alice.account.username);

  // Typing while bob wrote his first message used up the 5 s throttle of the core; wait it out.
  await bob.page.waitForTimeout(5_200);
  const typing = alice.page.locator('p.conv__typing');
  await expect(typing).toHaveText('');
  await bob.page.getByRole('textbox', { name: `Message ${alice.account.username}` }).pressSequentially('on my way');
  await expect(typing).toHaveText('typing…');

  await bob.page.getByRole('button', { name: 'Send' }).click();
  await expect(messages(alice.page).getByText('on my way', { exact: true })).toBeVisible();
  await expect(typing).toHaveText('');

  expect(alice.console).toEqual([]);
  expect(bob.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});
