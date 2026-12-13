import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { acceptRequest, sendThroughUi, signUpThroughUi, uniqueName } from './helpers';
import type { World } from './world';

const UNREADABLE = "Orbit can't read its data in this browser";

async function signedUp(browser: Browser, world: World): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signUpThroughUi(page, world, uniqueName('ann'));
  return { context, page };
}

/** Runs `change` on the page's `orbit` database (kv and meta stores) in one write transaction. */
async function editDatabase(page: Page, change: 'delete-key' | 'corrupt-value'): Promise<void> {
  await page.evaluate(async (what) => {
    const request = <T,>(r: IDBRequest<T>): Promise<T> =>
      new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const db = await request(indexedDB.open('orbit'));
    const tx = db.transaction(['kv', 'meta'], 'readwrite');
    if (what === 'delete-key') {
      tx.objectStore('meta').delete('key');
    } else {
      const kv = tx.objectStore('kv');
      const record = (await request(kv.get('account'))) as { iv: Uint8Array<ArrayBuffer>; data: Uint8Array<ArrayBuffer> };
      record.data[0] = (record.data[0] ?? 0) ^ 0xff;
      kv.put(record, 'account');
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, change);
}

async function expectEraseOnly(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: UNREADABLE })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Erase this browser…' })).toBeVisible();
  // Never a sign-in or sign-up over data that cannot be read.
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Digit 1 of 6' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Create account' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toHaveCount(0);
}

test('deleting the key record from IndexedDB shows the unreadable screen with erase only and no sign-in form', async ({ browser, world }) => {
  const { context, page } = await signedUp(browser, world);
  await editDatabase(page, 'delete-key');
  await page.reload();
  await expectEraseOnly(page);
  await expect(page.getByText('encryption key')).toBeVisible();
  // A deep link does not get around it.
  await page.goto('/create');
  await expectEraseOnly(page);
  await context.close();
});

test('corrupting a value shows the same', async ({ browser, world }) => {
  const { context, page } = await signedUp(browser, world);
  await editDatabase(page, 'corrupt-value');
  await page.reload();
  await expectEraseOnly(page);
  await expect(page.getByText('could not be decrypted')).toBeVisible();
  await context.close();
});

test('erasing from that screen restores a working sign-up', async ({ browser, world }) => {
  const { context, page } = await signedUp(browser, world);
  await editDatabase(page, 'corrupt-value');
  await page.reload();
  await expectEraseOnly(page);

  await page.getByRole('button', { name: 'Erase this browser…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Erase this browser?' });
  await dialog.getByLabel('Type erase to confirm').fill('erase');
  await dialog.getByRole('button', { name: 'Erase this browser' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

  const fresh = await signUpThroughUi(page, world, uniqueName('fay'));
  await page.getByRole('link', { name: 'Settings' }).first().click();
  await expect(page.getByText(fresh.username, { exact: true })).toBeVisible();
  // And it is readable again after a reload.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await context.close();
});

test('a quota error on write (stubbed) shows an error', async ({ browser, world }) => {
  const context = await browser.newContext();
  // The stub fails every write while `window.name` is `orbit-quota` (it survives the reload, a global would not).
  await context.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (window.name === 'orbit-quota') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return put.apply(this, args);
    };
  });
  const page = await context.newPage();
  const peer = await browser.newContext();
  const peerPage = await peer.newPage();
  const bob = await signUpThroughUi(peerPage, world, uniqueName('bob'));
  await signUpThroughUi(page, world, uniqueName('ann'));
  await sendThroughUi(page, bob.username, 'before the quota');
  await expect(page.locator('.bubble--out [data-mark="sent"]')).toHaveCount(1);

  // 1) Nothing can be written: the send is refused with a message, the text stays in the box, nothing is queued.
  await page.evaluate(() => {
    window.name = 'orbit-quota';
  });
  const box = page.getByRole('textbox', { name: `Message ${bob.username}` });
  await box.fill('does not fit');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('alert')).toHaveText("Orbit's storage in this browser is full. Free up space and try again.");
  await expect(box).toHaveValue('does not fit');
  await expect(page.getByRole('article')).toHaveCount(1);
  await page.evaluate(() => {
    window.name = '';
  });
  await context.close();
  await peer.close();
});

test('a write that fails after the server accepted a message (quota, stubbed) leaves it waiting, sent again after reload and delivered once', async ({ browser, world }) => {
  const context = await browser.newContext();
  // The stub fails every write while `window.name` is `orbit-quota` (it survives the reload, a global would not).
  await context.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (window.name === 'orbit-quota') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      return put.apply(this, args);
    };
  });
  const page = await context.newPage();
  const peer = await browser.newContext();
  const peerPage = await peer.newPage();
  const bob = await signUpThroughUi(peerPage, world, uniqueName('bob'));
  const ann = await signUpThroughUi(page, world, uniqueName('ann'));
  await sendThroughUi(page, bob.username, 'before the quota');
  await expect(page.locator('.bubble--out [data-mark="sent"]')).toHaveCount(1);

  // The write that queued the message goes through, the one after the server accepted it does not: the message stays
  // waiting (it is sent again, and the recipient drops the duplicate), also after a reload.
  await page.route('**/v1/messages/*', async (route) => {
    // A typing signal (ephemeral send) is not the message under test.
    if (route.request().postData()?.includes('"ephemeral":true') === true) return route.continue();
    await page.evaluate(() => {
      window.name = 'orbit-quota';
    });
    await route.continue();
  });
  await page.getByRole('textbox', { name: `Message ${bob.username}` }).fill('does not fit');
  await page.getByRole('button', { name: 'Send' }).click();
  const queued = page.getByRole('article', { name: /^You, .*waiting to send$/ }).filter({ hasText: 'does not fit' });
  await expect(queued).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(queued).toBeVisible();

  await page.unroute('**/v1/messages/*');
  await page.evaluate(() => {
    window.name = '';
  });
  await page.reload();
  await page.getByRole('link', { name: new RegExp(`^${bob.username}\\b`) }).click();
  await expect(page.getByRole('article', { name: /^You, .*, sent$/ }).filter({ hasText: 'does not fit' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('article').filter({ hasText: 'does not fit' })).toHaveCount(1);

  // Bob does not know ann: the message is in his request, and the conversation opens when he accepts it.
  await acceptRequest(peerPage, ann.username);
  await peerPage.getByRole('link', { name: new RegExp(`^${ann.username}\\b`) }).click();
  const received = peerPage.getByRole('region', { name: 'Messages' }).getByText('does not fit', { exact: true });
  await expect(received).toHaveCount(1);
  await peerPage.waitForTimeout(1000);
  await expect(received).toHaveCount(1);
  await context.close();
  await peer.close();
});

test('IndexedDB blocked (private window stub) shows the unavailable screen', async ({ browser }) => {
  const context = await browser.newContext();
  // As some private windows: opening a database fails outright.
  await context.addInitScript(() => {
    IDBFactory.prototype.open = function () {
      throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError');
    };
  });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { name: UNREADABLE })).toBeVisible();
  await expect(page.getByText("isn't letting Orbit use its storage")).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Erase this browser…' })).toBeVisible();
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);
  await context.close();
});
