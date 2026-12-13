import AxeBuilder from '@axe-core/playwright';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import { acceptRequest, sendThroughUi, signUpThroughUi, uniqueName, watchConsole, type Account } from './helpers';
import type { World } from './world';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const ROTATED_JPEG = join(FIXTURES, 'photo-rotated-gps.jpg');
const TRANSPARENT_PNG = join(FIXTURES, 'transparent.png');
/** The stored pixel size of `photo-rotated-gps.jpg` (EXIF Orientation 6: it is shown 64 wide, 96 high). */
const STORED = { width: 96, height: 64 };

interface User {
  page: Page;
  context: BrowserContext;
  account: Account;
  console: string[];
}

async function newUser(browser: Browser, world: World, prefix: string, bypassCSP = false): Promise<User> {
  const context = await browser.newContext({ bypassCSP });
  const page = await context.newPage();
  const messages = watchConsole(page);
  const account = await signUpThroughUi(page, world, uniqueName(prefix));
  return { page, context, account, console: messages };
}

const messages = (page: Page) => page.getByRole('region', { name: 'Messages' });

/** Opens the conversation with `peer` (chat row, else New chat), attaches `file`, adds `caption` and sends it. */
async function sendPhoto(page: Page, peer: string, file: string, caption: string): Promise<void> {
  const composer = page.getByRole('textbox', { name: `Message ${peer}` });
  if (!(await composer.isVisible())) {
    const row = page.getByRole('link', { name: new RegExp(`^${peer}\\b`) });
    if ((await row.count()) > 0) {
      await row.first().click();
    } else {
      await page.getByRole('button', { name: 'New chat' }).first().click();
      await page.getByRole('dialog').getByLabel('Username').fill(peer);
      await page.getByRole('button', { name: 'Start chat' }).click();
    }
  }
  await expect(composer).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles(file);
  const sheet = page.getByRole('dialog');
  if (caption !== '') await sheet.getByLabel('Add a caption').fill(caption);
  await sheet.getByRole('button', { name: 'Send' }).click();
  await expect(sheet).toHaveCount(0);
}

/** The bytes of the photo an `<img>` shows (its `blob:` URL is read inside the page), as a plain byte array. */
/** Needs a context made with `bypassCSP`: the app's CSP (rightly) does not let the page `fetch` a `blob:` URL. */
async function shownBytes(page: Page, alt: string): Promise<number[]> {
  return page.getByRole('img', { name: alt }).first().evaluate(async (el) => {
    const res = await fetch((el as HTMLImageElement).src);
    return Array.from(new Uint8Array(await res.arrayBuffer()));
  });
}

/** Marker bytes of the JPEG's segments up to the start of scan. */
function jpegMarkers(bytes: number[]): number[] {
  expect(bytes.slice(0, 2)).toEqual([0xff, 0xd8]);
  const markers: number[] = [];
  let i = 2;
  while (i + 4 <= bytes.length) {
    expect(bytes[i]).toBe(0xff);
    const marker = bytes[i + 1] as number;
    markers.push(marker);
    if (marker === 0xda) break;
    i += 2 + (((bytes[i + 2] as number) << 8) | (bytes[i + 3] as number));
  }
  return markers;
}

async function makeContacts(alice: User, bob: User): Promise<void> {
  await sendThroughUi(alice.page, bob.account.username, 'hello bob');
  await acceptRequest(bob.page, alice.account.username);
  await sendThroughUi(bob.page, alice.account.username, 'hello alice');
  await expect(messages(alice.page).getByText('hello alice', { exact: true })).toBeVisible();
}

test('alice sends a photo with a caption; bob sees it, opens the viewer with Save, and alice sees "Read"', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  await makeContacts(alice, bob);
  const bobName = bob.account.username;
  const aliceName = alice.account.username;
  await bob.page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first().click();

  await sendPhoto(alice.page, bobName, ROTATED_JPEG, 'look at this');
  await expect(alice.page.getByRole('img', { name: 'Your photo' })).toBeVisible();

  await expect(messages(bob.page).getByText('look at this', { exact: true })).toBeVisible();
  const photo = bob.page.getByRole('img', { name: `Photo from ${aliceName}` });
  await expect(photo).toBeVisible();
  // Bob has the chat open, so the photo is read as it arrives.
  await expect(alice.page.getByRole('article', { name: /^You, .*/ }).filter({ hasText: 'look at this' }).getByRole('img', { name: 'Read' })).toBeVisible();

  await bob.page.getByRole('button', { name: `Photo from ${aliceName}` }).click();
  const viewer = bob.page.getByRole('dialog', { name: 'Photo' });
  await expect(viewer).toBeVisible();
  const save = viewer.getByRole('link', { name: 'Save' });
  await expect(save).toBeVisible();
  await expect(save).toHaveAttribute('download', /^orbit-photo-\d{4}-\d{2}-\d{2}\.jpg$/);
  await viewer.getByRole('button', { name: 'Close' }).click();
  await expect(viewer).toHaveCount(0);

  // The chat list shows the caption as the preview.
  await bob.page.goto('/');
  await expect(bob.page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first()).toContainText('look at this');

  expect(alice.console).toEqual([]);
  expect(bob.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});

test('what bob receives is upright, has no EXIF segment (the fixture has GPS), and a transparent PNG gets a white background', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob', true);
  await makeContacts(alice, bob);
  const aliceName = alice.account.username;
  await bob.page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first().click();

  // The fixture really carries an EXIF APP1 segment (GPS, orientation 6), so its absence below means something.
  expect(jpegMarkers([...readFileSync(ROTATED_JPEG)])).toContain(0xe1);

  await sendPhoto(alice.page, bob.account.username, ROTATED_JPEG, 'rotated');
  const photo = bob.page.getByRole('img', { name: `Photo from ${aliceName}` });
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  const bytes = await shownBytes(bob.page, `Photo from ${aliceName}`);
  expect(jpegMarkers(bytes)).not.toContain(0xe1);
  const size = await photo.evaluate((el) => ({ width: (el as HTMLImageElement).naturalWidth, height: (el as HTMLImageElement).naturalHeight }));
  // Upright: the dimensions are swapped relative to the stored pixels.
  expect(size).toEqual({ width: STORED.height, height: STORED.width });

  await sendPhoto(alice.page, bob.account.username, TRANSPARENT_PNG, 'see-through');
  const second = bob.page.getByRole('article').filter({ hasText: 'see-through' }).getByRole('img', { name: `Photo from ${aliceName}` });
  await expect(second).toBeVisible();
  await expect.poll(() => second.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const pixel = await second.evaluate((el) => {
    const img = el as HTMLImageElement;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D;
    ctx.drawImage(img, 0, 0);
    // Inside the transparent top half, away from the edge; and inside the opaque green bottom half.
    return { clear: Array.from(ctx.getImageData(32, 8, 1, 1).data), solid: Array.from(ctx.getImageData(32, 56, 1, 1).data) };
  });
  for (const channel of pixel.clear.slice(0, 3)) expect(channel).toBeGreaterThanOrEqual(250);
  expect(pixel.solid[1]).toBeGreaterThan(pixel.solid[0] as number);

  expect(alice.console).toEqual([]);
  expect(bob.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});

test('a stranger\'s photo shows "Photo" in Requests, nothing is fetched until Accept, then the photo shows', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  const aliceName = alice.account.username;
  const fetched: string[] = [];
  bob.page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    if (req.method() === 'GET' && pathname.startsWith('/v1/blobs/')) fetched.push(pathname);
  });

  await sendPhoto(alice.page, bob.account.username, ROTATED_JPEG, '');

  const row = bob.page.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${aliceName}\\b`) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Photo');
  await row.click();
  await expect(bob.page.getByRole('list', { name: `Messages from ${aliceName}` }).getByText('Photo', { exact: true })).toBeVisible();
  await expect(bob.page.getByRole('img', { name: `Photo from ${aliceName}` })).toHaveCount(0);
  await bob.page.waitForTimeout(1500);
  expect(fetched).toEqual([]);

  await bob.page.getByRole('button', { name: 'Accept' }).click();
  await expect(row).toHaveCount(0);
  await bob.page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first().click();
  await expect(bob.page.getByRole('img', { name: `Photo from ${aliceName}` })).toBeVisible();
  expect(fetched).toHaveLength(1);
  // A photo without a caption shows as "Photo" in the chat list.
  await bob.page.goto('/');
  await expect(bob.page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first()).toContainText('Photo');

  expect(alice.console).toEqual([]);
  expect(bob.console).toEqual([]);
  await alice.context.close();
  await bob.context.close();
});

test('axe: a conversation with a photo and the open viewer have no violations', async ({ browser, world }) => {
  const alice = await newUser(browser, world, 'alice');
  const bob = await newUser(browser, world, 'bob');
  await makeContacts(alice, bob);
  const aliceName = alice.account.username;
  await sendPhoto(alice.page, bob.account.username, ROTATED_JPEG, 'for the audit');

  const page = bob.page;
  await page.getByRole('link', { name: new RegExp(`^${aliceName}\\b`) }).first().click();
  await expect(page.getByRole('img', { name: `Photo from ${aliceName}` })).toBeVisible();
  const scan = async (): Promise<string[]> =>
    (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze()).violations.map(
      (v) => `${v.id}: ${v.help} -> ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`,
    );
  expect(await scan(), 'conversation with a photo').toEqual([]);

  await page.getByRole('button', { name: `Photo from ${aliceName}` }).click();
  await expect(page.getByRole('dialog', { name: 'Photo' })).toBeVisible();
  expect(await scan(), 'photo viewer').toEqual([]);

  await alice.context.close();
  await bob.context.close();
});
