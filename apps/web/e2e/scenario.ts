import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect } from './fixtures';
import { acceptRequest, sendThroughUi, signUpThroughUi, uniqueName, watchConsole, type Account } from './helpers';
import type { World } from './world';

export interface Peer {
  context: BrowserContext;
  page: Page;
  account: Account;
}

/** A 300-character word with no break opportunity, and a message of exactly 8 000 UTF-16 units. */
export const UNBROKEN_WORD = `x${'abcdefghij'.repeat(29)}y`;
export const MAX_MESSAGE = 'word '.repeat(1600);
export const LONG_PREVIEW = 'This is a long message preview that is much longer than any chat row can show on a very narrow phone screen, ' + 'and it keeps going. '.repeat(6);
export const RTL_PREVIEW = 'مرحبا بكم في أوربت، هذه رسالة طويلة جدا مكتوبة بالعربية لاختبار اتجاه النص في معاينة المحادثة. '.repeat(3);

async function newPeer(browser: Browser, world: World, prefix: string): Promise<Peer> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { context, page, account };
}

export interface Scenario {
  /** The account under test, signed in on `page` (its own context). */
  alice: Peer;
  /** Alice's pinned contact. */
  bob: Peer;
  /** A contact with a 32-character name, and one whose preview is right-to-left. */
  longName: Peer;
  rtl: Peer;
  /** Console messages of Alice's page (assert `[]`). */
  console: string[];
  /** Bob's key changes (an impostor claims his name) and Alice's client reports it. */
  changeBobsKey(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Alice signs up and chats with Bob (both ways, with a 300-character word and an 8 000-unit message), with a contact
 * whose name is 32 characters long and one that writes Arabic, each leaving a long preview in Alice's list.
 */
export async function buildScenario(browser: Browser, world: World): Promise<Scenario> {
  const alice = await newPeer(browser, world, 'alice');
  const consoleLog = watchConsole(alice.page);
  const bob = await newPeer(browser, world, 'bob');
  // A 32-character username (the limit), so the name has to truncate in a 320 px row.
  const longContext = await browser.newContext();
  const longPage = await longContext.newPage();
  const longAccount = await signUpThroughUi(longPage, world, `${uniqueName('long').slice(0, 24)}_abcdefghijklmnopqrstuvwx`.slice(0, 32));
  const longName: Peer = { context: longContext, page: longPage, account: longAccount };
  const rtl = await newPeer(browser, world, 'rtl');

  await sendThroughUi(alice.page, bob.account.username, 'Hello Bob, this is the first message.');
  await expect(alice.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(1);
  await acceptRequest(bob.page, alice.account.username);
  await sendThroughUi(bob.page, alice.account.username, 'Hi Alice. Reply with the answer.');
  await expect(alice.page.getByRole('region', { name: 'Messages' }).getByText('Hi Alice. Reply with the answer.')).toBeVisible();
  await sendThroughUi(alice.page, bob.account.username, `Unbroken: ${UNBROKEN_WORD}`);
  await sendThroughUi(alice.page, bob.account.username, MAX_MESSAGE);
  await expect(alice.page.locator('.bubble--out :is([data-mark="sent"], [data-mark="read"])')).toHaveCount(3);
  await sendThroughUi(bob.page, alice.account.username, `Unbroken back: ${UNBROKEN_WORD}`);
  await expect(alice.page.getByRole('region', { name: 'Messages' }).getByText(`Unbroken back: ${UNBROKEN_WORD}`)).toBeVisible();

  await sendThroughUi(longName.page, alice.account.username, LONG_PREVIEW);
  await acceptRequest(alice.page, longName.account.username);
  await sendThroughUi(rtl.page, alice.account.username, RTL_PREVIEW);
  await acceptRequest(alice.page, rtl.account.username);
  await alice.page.getByRole('link', { name: 'Chats' }).first().click().catch(() => {});

  return {
    alice,
    bob,
    longName,
    rtl,
    console: consoleLog,
    async changeBobsKey() {
      await world.deliverFromImpostor({ claim: bob.account.username, to: alice.account.username, text: 'I am Bob, really.' });
      await expect(alice.page.getByRole('region', { name: 'Key changed' }).or(alice.page.getByRole('img', { name: 'Security key changed' }))).not.toHaveCount(0);
    },
    async close() {
      for (const p of [alice, bob, longName, rtl]) await p.context.close();
    },
  };
}
