import { expect, type Page } from '@playwright/test';
import type { World } from './world';

export interface Account {
  username: string;
  password: string;
  recoveryCode: string;
  totpSecret: string;
}

let counter = 0;

/** A username that is valid (3 to 32 of a-z, 0-9, _) and unique within this world. */
export function uniqueName(prefix: string): string {
  counter += 1;
  return `${prefix}${Date.now().toString(36)}${counter}`.toLowerCase().slice(0, 32);
}

/** Types a six-digit code into the code boxes of the current screen. */
export async function typeCode(page: Page, code: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Digit 1 of 6' }).click();
  await page.keyboard.type(code);
}

/** Collects every console message and uncaught page error; assert `[]` at the end of a scenario. */
export function watchConsole(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (msg) => seen.push(`console.${msg.type()}: ${msg.text()}`));
  page.on('pageerror', (err) => seen.push(`pageerror: ${err.message}`));
  return seen;
}

/** Every URL the page's main frame has been at, in order (the page's own history, as the test saw it). */
export function watchUrls(page: Page): string[] {
  const urls: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) urls.push(frame.url());
  });
  return urls;
}

/**
 * Signs up through the three screens: reads the manual key and the recovery code from the DOM, computes the code with
 * the world's clock, and ends on the chat list.
 */
export async function signUpThroughUi(
  page: Page,
  world: World,
  name: string,
  opts: { password?: string; stopAtRecovery?: boolean } = {},
): Promise<Account> {
  const password = opts.password ?? `pw ${name} correct horse battery`;
  await page.goto('/create');
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Repeat password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');
  expect(key).toMatch(/^[A-Z2-7]{16,}$/);
  await typeCode(page, world.nextTotp(key));
  await page.getByRole('button', { name: 'Verify and continue' }).click();

  await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
  const groups = await page.locator('.create__recovery-group').allInnerTexts();
  const recoveryCode = groups.join('-');
  expect(recoveryCode).toMatch(/^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$/);
  const account = { username: name, password, recoveryCode, totpSecret: key };
  if (opts.stopAtRecovery === true) return account;
  await page.getByLabel("I've stored my recovery code somewhere safe").check();
  await page.getByRole('button', { name: 'Finish and open Orbit' }).click();
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  return account;
}

/** Fills the sign-in screen (`/`) and submits: types the username only when the browser does not remember it. */
async function submitSignIn(page: Page, world: World, account: Pick<Account, 'username' | 'password' | 'totpSecret'>): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  const username = page.getByLabel('Username');
  if ((await username.count()) > 0) await username.fill(account.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await typeCode(page, world.nextTotp(account.totpSecret));
  await page.getByRole('button', { name: 'Continue' }).click();
}

/** Signs in on the sign-in screen (`/`) of a browser that holds the account's identity; ends on the chat list. */
export async function signInThroughUi(page: Page, world: World, account: Pick<Account, 'username' | 'password' | 'totpSecret'>): Promise<void> {
  await submitSignIn(page, world, account);
  await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
}

/** Signs in on a browser that does not hold the account's identity: ends on "Link this browser" with its code shown. */
export async function signInToLinkScreen(page: Page, world: World, account: Pick<Account, 'username' | 'password' | 'totpSecret'>): Promise<void> {
  await submitSignIn(page, world, account);
  await expect(page.getByRole('heading', { name: 'Link this browser' })).toBeVisible();
  await expect(page.getByRole('group', { name: /^Link code:/ })).toBeVisible();
}

/** Opens the conversation with `peer` (from the chat list: its row, else New chat) and sends `text`. */
export async function sendThroughUi(page: Page, peer: string, text: string): Promise<void> {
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
  await composer.fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByRole('article', { name: /^You, .*/ }).filter({ hasText: text }).first()).toBeVisible();
}

/**
 * The recipient's side of a first contact: a stranger's first message arrives as a request, not a chat. Opens the
 * request from `username` and accepts it; ends on the chat list, where the accepted conversation is now a chat and the request is gone.
 */
export async function acceptRequest(page: Page, username: string): Promise<void> {
  const row = page.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${username}\\b`) });
  await row.click();
  await page.getByRole('button', { name: 'Accept' }).click();
  await expect(row).toHaveCount(0);
}

/** A bubble with this text, optionally in a given delivery state ("sent", "waiting to send", "failed to send"). */
export function bubble(page: Page, text: string, state?: string) {
  const own = page.getByRole('article').filter({ hasText: text });
  return state === undefined ? own : own.and(page.locator(`[aria-label$="${state}"]`));
}

/**
 * Every record of every IndexedDB database of the page's origin, as one string for substring searches: keys and values
 * serialised as JSON, binary values (ArrayBuffer, typed arrays) as latin1 text so their bytes can be searched too.
 */
export async function dumpIndexedDb(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const latin1 = (bytes: Uint8Array): string => {
      let out = '';
      for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i] ?? 0);
      return out;
    };
    const replacer = (_k: string, v: unknown): unknown => {
      if (v instanceof ArrayBuffer) return { bytes: latin1(new Uint8Array(v)) };
      if (ArrayBuffer.isView(v)) return { bytes: latin1(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
      return v;
    };
    const request = <T,>(r: IDBRequest<T>): Promise<T> =>
      new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    const names = (await indexedDB.databases()).map((d) => d.name ?? '');
    const parts: string[] = [JSON.stringify(names)];
    for (const name of names) {
      const db = await request(indexedDB.open(name));
      try {
        for (const store of Array.from(db.objectStoreNames)) {
          const tx = db.transaction(store, 'readonly');
          const os = tx.objectStore(store);
          const [keys, values] = await Promise.all([request(os.getAllKeys()), request(os.getAll())]);
          parts.push(JSON.stringify({ store, keys, values }, replacer));
        }
      } finally {
        db.close();
      }
    }
    return parts.join('\n');
  });
}

/**
 * Makes `target`'s browser a new device of the account `source` is signed in to, the way a person does: `target` signs
 * in and shows a link code, `source` types it under Devices, and `target` reaches the chat list on its own.
 */
export async function linkThroughUi(source: Page, target: Page, world: World, account: Pick<Account, 'username' | 'password' | 'totpSecret'>): Promise<void> {
  await signInToLinkScreen(target, world, account);
  const code = (await target.locator('.link-browser__code').innerText()).trim();
  expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  await source.getByRole('link', { name: 'Devices' }).first().click();
  await expect(source.getByRole('heading', { name: 'Devices', level: 1 })).toBeVisible();
  await source.getByLabel('Code from the new browser').fill(code);
  await source.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(source.getByText('Sent. The new browser finishes on its own.').or(source.getByText('Linked', { exact: true }))).toBeVisible();
  await expect(target.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible({ timeout: 30_000 });
}

/** The three looks of the app: light, dark with pure black, and dark with pure black off. */
export const LOOKS = [
  { name: 'light', theme: 'light', amoled: '1' },
  { name: 'dark', theme: 'dark', amoled: '1' },
  { name: 'dark with pure black off', theme: 'dark', amoled: '0' },
] as const;
export type Look = (typeof LOOKS)[number];

/** Stores the look the way Settings does and applies it to the open page (the data attributes `theme-init.js` sets). */
export async function setLook(page: Page, look: Look): Promise<void> {
  await page.evaluate(
    ({ theme, amoled }) => {
      localStorage.setItem('orbit.theme', theme);
      localStorage.setItem('orbit.amoled', amoled);
      const root = document.documentElement;
      root.setAttribute('data-theme', theme);
      root.setAttribute('data-amoled', amoled);
    },
    { theme: look.theme, amoled: look.amoled },
  );
  // Colours transition between looks: measure the settled page, not a blend of two themes.
  await page.evaluate(async () => {
    for (let i = 0; i < 20; i += 1) {
      const running = document.getAnimations().filter((a) => a instanceof CSSTransition);
      if (running.length === 0) return;
      await Promise.allSettled(running.map((a) => a.finished));
    }
  });
}

