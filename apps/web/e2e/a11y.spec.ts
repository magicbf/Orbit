import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { LOOKS, linkThroughUi, sendThroughUi, setLook, signInToLinkScreen, signUpThroughUi, typeCode, uniqueName } from './helpers';
import { buildScenario, type Scenario } from './scenario';

async function violations(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  return results.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.map((n) => `${n.target.join(' ')} ${n.any.map((a) => a.message).join('; ')}`).join(' | ')}`);
}

/** Zero axe violations on the screen as it is now, in each of the three looks. */
async function expectClean(page: Page, screen: string): Promise<void> {
  for (const look of LOOKS) {
    await setLook(page, look);
    expect(await violations(page), `${screen} in ${look.name}`).toEqual([]);
  }
}

const chats = (page: Page) => page.getByRole('heading', { name: 'Chats', exact: true });

test.describe('signed out and sign-up screens', () => {
  test('axe: sign-in and the three steps of create account have no violations in all looks', async ({ browser, world }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await expectClean(page, 'sign-in');

    await page.goto('/create');
    await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
    await expectClean(page, 'create account, step 1');
    const name = uniqueName('axe');
    const password = `pw ${name} correct horse battery`;
    await page.getByLabel('Username').fill(name);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByLabel('Repeat password').fill(password);
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
    await expectClean(page, 'create account, step 2');
    const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');
    await typeCode(page, world.nextTotp(key));
    await page.getByRole('button', { name: 'Verify and continue' }).click();

    await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
    await expectClean(page, 'create account, step 3');
    await context.close();
  });
});

test.describe('linking and recovery screens', () => {
  test('axe: Link this browser (code and recovery form), Recover steps 1 and 2', async ({ browser, world }) => {
    const owner = await browser.newContext();
    const ownerPage = await owner.newPage();
    const account = await signUpThroughUi(ownerPage, world, uniqueName('axl'));

    const context = await browser.newContext();
    const page = await context.newPage();
    await signInToLinkScreen(page, world, account);
    await expectClean(page, 'link this browser');
    await page.getByRole('button', { name: 'Use your recovery code instead' }).click();
    await expect(page.getByLabel('Recovery code')).toBeVisible();
    await expectClean(page, 'link this browser, recovery code form');
    await context.close();

    const recover = await browser.newContext();
    const rpage = await recover.newPage();
    await rpage.goto('/recover');
    await expect(rpage.getByRole('heading', { name: 'Recover your account' })).toBeVisible();
    await expectClean(rpage, 'recover, step 1');
    await rpage.getByLabel('Username').fill(account.username);
    await rpage.getByLabel('Recovery code').fill(account.recoveryCode);
    await rpage.getByRole('button', { name: 'Continue' }).click();
    await expect(rpage.getByRole('heading', { name: 'Set up a new authenticator and password' })).toBeVisible();
    await expectClean(rpage, 'recover, step 2');
    await recover.close();
    await owner.close();
  });

  test('axe: Devices with the link form and a waiting device; Settings backup on and off; the new recovery code panel', async ({ browser, world }) => {
    const ownerContext = await browser.newContext();
    const owner = await ownerContext.newPage();
    const account = await signUpThroughUi(owner, world, uniqueName('axd'));
    const secondContext = await browser.newContext();
    const second = await secondContext.newPage();
    await linkThroughUi(owner, second, world, account);
    // Keep the linked browser from receiving the new backup key later: it has no live connection.
    await second.routeWebSocket(/.*/, (ws) => void ws.close());
    await second.reload();
    await expect(second.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
    const peer = await browser.newContext();
    const peerPage = await peer.newPage();
    const peerAccount = await signUpThroughUi(peerPage, world, uniqueName('axp'));

    // A browser that signed in and shows its code is listed as waiting to link.
    const waitingContext = await browser.newContext();
    await signInToLinkScreen(await waitingContext.newPage(), world, account);
    // The Devices screen is still open from linking: leave it and come back to read the list afresh.
    await owner.getByRole('link', { name: 'Chats' }).first().click();
    await owner.getByRole('link', { name: 'Devices' }).first().click();
    await expect(owner.getByRole('heading', { name: 'Devices', level: 1 })).toBeVisible();
    await expect(owner.getByText('Waiting to link')).toBeVisible();
    await expect(owner.getByRole('heading', { name: 'Link a device' })).toBeVisible();
    await expectClean(owner, 'devices with the link form');

    await owner.getByRole('link', { name: 'Settings' }).first().click();
    await expect(owner.getByText('Contact backup: on')).toBeVisible();
    await expectClean(owner, 'settings, backup on');
    await owner.getByRole('button', { name: 'Enter your recovery code' }).click();
    await expectClean(owner, 'settings, enter your recovery code');
    await owner.getByRole('button', { name: 'Cancel' }).click();

    await owner.getByRole('button', { name: 'Make a new recovery code' }).click();
    await owner.getByLabel('Your password').fill(account.password);
    await owner.getByRole('button', { name: 'Make a new recovery code' }).last().click();
    await expect(owner.getByText("It's shown only once.")).toBeVisible();
    await expectClean(owner, 'settings, new recovery code');
    await owner.getByLabel("I've stored my recovery code somewhere safe").check();
    await owner.getByRole('button', { name: 'Done' }).click();

    // The other device never got the new backup key. Its next upload (a new contact) finds the backup under another key.
    const attempted = second.waitForResponse((r) => r.url().endsWith('/v1/backup') && r.request().method() === 'GET');
    await sendThroughUi(second, peerAccount.username, 'a new contact for the backup');
    await attempted;
    await second.getByRole('link', { name: 'Settings' }).first().click();
    await expect(second.getByText('Contact backup: off')).toBeVisible({ timeout: 30_000 });
    await expectClean(second, 'settings, backup off');

    await peer.close();
    await waitingContext.close();
    await secondContext.close();
    await ownerContext.close();
  });
});

test.describe('signed-in screens', () => {
  test.describe.configure({ mode: 'serial' });
  let s: Scenario;

  test.beforeAll(async ({ browser, world }) => {
    s = await buildScenario(browser, world);
  });
  test.afterAll(async () => {
    await s?.close();
  });

  test('axe: chat list, conversation with the contact details column, devices and settings', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(chats(page)).toBeVisible();
    await expectClean(page, 'chat list');

    await page.goto(`/chats/${s.bob.account.username}`);
    await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Contact details' })).toBeVisible();
    await expectClean(page, 'conversation and contact details (desktop)');

    await page.goto('/devices');
    await expect(page.getByRole('heading', { name: 'Devices', level: 1 }).or(page.getByRole('heading', { name: 'Devices' }).first())).toBeVisible();
    await expectClean(page, 'devices');

    await page.goto('/settings');
    await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Privacy' })).toBeVisible();
    await expect(page.getByRole('switch', { name: 'Send read receipts' })).toBeVisible();
    await expectClean(page, 'settings');
  });

  test('axe: contact details as a sheet on a phone, and the new chat sheet', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/chats/${s.bob.account.username}`);
    await page.getByRole('button', { name: /contact details/i }).click();
    await expect(page.getByRole('dialog', { name: 'Contact details' })).toBeVisible();
    await expectClean(page, 'contact details sheet');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.goto('/');
    await page.getByRole('button', { name: 'New chat' }).first().click();
    await expect(page.getByRole('dialog', { name: 'New chat' })).toBeVisible();
    await expectClean(page, 'new chat sheet');
    await page.keyboard.press('Escape');
  });

  test('axe: the other-tab screen', async () => {
    const second = await s.alice.context.newPage();
    await second.goto('/');
    await expect(second.getByRole('heading', { name: 'Orbit is open in another tab' })).toBeVisible();
    await expectClean(second, 'other-tab screen');
    await second.close();
  });

  test('keyboard only: tab order reaches every control of the chat list, conversation, devices and settings', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const path of [`/chats/${s.bob.account.username}`, '/devices', '/settings']) {
      await page.goto(path);
      await expect(chats(page)).toBeVisible();
      await expectEveryControlReachable(page, path);
    }
  });

  test('keyboard only: the new chat sheet traps focus and returns it', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(chats(page)).toBeVisible();
    const opener = page.getByRole('button', { name: 'New chat' }).first();
    await opener.focus();
    await expectSheetTrapsFocus(page, () => page.keyboard.press('Enter'), 'New chat', opener);
  });

  test('keyboard only: the contact details sheet traps focus and returns it', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/chats/${s.bob.account.username}`);
    const opener = page.getByRole('button', { name: /contact details/i });
    await opener.focus();
    await expectSheetTrapsFocus(page, () => page.keyboard.press('Enter'), 'Contact details', opener);
  });

  test('a changed contact key: banner, key-changed sheet (axe, focus trap) and a failed delivery mark', async () => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(chats(page)).toBeVisible();
    await s.changeBobsKey();
    await page.goto(`/chats/${s.bob.account.username}`);
    await expect(page.getByRole('region', { name: 'Key changed' })).toBeVisible();
    await expectClean(page, 'conversation with the key-changed banner');

    // Contact details name the changed key.
    await expect(page.getByRole('complementary', { name: 'Contact details' }).getByText('Key changed')).toBeVisible();
    await expectClean(page, 'contact details of a changed key');

    const review = page.getByRole('button', { name: 'Review new key' });
    await review.focus();
    await expectSheetTrapsFocus(page, () => page.keyboard.press('Enter'), 'Key changed', review);

    await review.click();
    await expect(page.getByRole('dialog', { name: 'Key changed' })).toBeVisible();
    await expectClean(page, 'key-changed sheet');
    await page.getByRole('button', { name: 'Reject', exact: true }).click();
    await expectClean(page, 'key-changed sheet, confirm step');
    await page.getByRole('button', { name: 'Back' }).click();
    await page.keyboard.press('Escape');

    // A message that waits for the decision fails when the key is rejected: the red mark on the bubble.
    await page.getByRole('textbox', { name: `Message ${s.bob.account.username}` }).fill('this will fail');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.locator('[data-mark="queued"]')).toHaveCount(1);
    await review.click();
    await page.getByRole('button', { name: 'Reject', exact: true }).click();
    await page.getByRole('button', { name: 'Yes, reject' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const failed = page.locator('.bubble--failed [data-mark="failed"]');
    await expect(failed).toHaveCount(1);
    await expectClean(page, 'conversation with a failed message');

    // The mark is an icon (axe does not measure it): the danger colour meets 3:1 on the bubble surface in every look.
    for (const look of LOOKS) {
      await setLook(page, look);
      const ratio = await failed.evaluate((el) => {
        const rgb = (css: string): [number, number, number, number] => {
          const m = /rgba?\(([^)]+)\)/.exec(css);
          const p = (m?.[1] ?? '0,0,0').split(/[ ,/]+/).map(Number);
          return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 1];
        };
        const lin = (c: number): number => {
          const v = c / 255;
          return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        };
        const lum = ([r, g, b]: number[]): number => 0.2126 * lin(r ?? 0) + 0.7152 * lin(g ?? 0) + 0.0722 * lin(b ?? 0);
        // The first non-transparent background up the tree, blended over the page background.
        let bg: [number, number, number, number] = [0, 0, 0, 0];
        for (let n: Element | null = el; n !== null; n = n.parentElement) {
          const c = rgb(getComputedStyle(n).backgroundColor);
          if (c[3] > 0) {
            bg = c;
            break;
          }
        }
        const fg = rgb(getComputedStyle(el).color);
        const hi = Math.max(lum(fg), lum(bg));
        const lo = Math.min(lum(fg), lum(bg));
        return (hi + 0.05) / (lo + 0.05);
      });
      expect(ratio, `failed mark in ${look.name}`).toBeGreaterThanOrEqual(3);
    }
    expect(s.console).toEqual([]);
  });
});

test('axe: the Requests list, a request, the block dialog and the safety code sheet have no violations in all looks', async ({ browser, world }) => {
  const make = async (prefix: string) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const account = await signUpThroughUi(page, world, uniqueName(prefix));
    return { context, page, account };
  };
  const alice = await make('axa');
  const bob = await make('axb');
  const page = bob.page;
  await page.setViewportSize({ width: 1280, height: 800 });
  await sendThroughUi(alice.page, bob.account.username, 'hello from a stranger');

  const row = page.getByRole('list', { name: 'Message requests' }).getByRole('link', { name: new RegExp(`^${alice.account.username}\\b`) });
  await expect(row).toBeVisible();
  await expectClean(page, 'requests section above the chat list');

  await row.click();
  await expect(page.getByRole('button', { name: 'Accept' })).toBeVisible();
  await expectClean(page, 'request view');

  await page.getByRole('button', { name: 'Block', exact: true }).click();
  await expect(page.getByRole('dialog', { name: `Block ${alice.account.username}?` })).toBeVisible();
  await expectClean(page, 'block dialog');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // The phone's Requests tab.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/requests');
  await expect(page.getByRole('heading', { name: 'Requests', exact: true })).toBeVisible();
  await expectClean(page, 'requests tab');
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto(`/requests/${alice.account.username}`);
  await page.getByRole('button', { name: 'Accept' }).click();
  await sendThroughUi(page, alice.account.username, 'hi, accepted');
  await page.getByRole('link', { name: 'Chats' }).first().click();
  await page.getByRole('link', { name: new RegExp(`^${alice.account.username}\\b`) }).click();
  await page.getByRole('complementary', { name: 'Contact details' }).getByRole('button', { name: 'Verify safety code' }).click();
  await expect(page.getByRole('dialog', { name: `Safety code with ${alice.account.username}` }).getByRole('img', { name: 'QR code of the safety code' })).toBeVisible();
  await expectClean(page, 'safety code sheet');
  await page.keyboard.press('Escape');

  await alice.context.close();
  await bob.context.close();
});

test('prefers-reduced-motion stops the star animations; Star effects off hides the stars', async ({ browser, world }) => {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  const page = await context.newPage();
  await signUpThroughUi(page, world, uniqueName('mot'));
  await page.evaluate(() => {
    localStorage.setItem('orbit.theme', 'dark');
    localStorage.setItem('orbit.stars', '1');
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();

  const near = page.locator('.orbit-stars__layer--near').first();
  const shoot = page.locator('.orbit-stars__shoot').first();
  const animations = async () =>
    page.evaluate(() => {
      const css = (sel: string) => getComputedStyle(document.querySelector(sel) as Element);
      return {
        near: css('.orbit-stars__layer--near').animationName,
        far: css('.orbit-stars__layer--far').animationName,
        shoot: css('.orbit-stars__shoot').animationName,
        display: css('.orbit-stars__layer--near').display,
        starsDisplay: css('.orbit-stars').display,
        pattern: document.querySelectorAll('.orbit-stars__layer pattern circle, .orbit-stars__layer pattern path').length,
        attr: document.documentElement.getAttribute('data-stars'),
      };
    });

  // On: the twinkle and the shooting star run.
  expect(await animations()).toMatchObject({ near: 'orbit-twinkle', far: 'orbit-twinkle', shoot: 'orbit-shoot', attr: 'on' });
  await expect(near).toBeAttached();
  await expect(shoot).toBeAttached();

  // Star effects off (the switch): the stars are not shown at all.
  await page.getByRole('switch', { name: 'Star effects' }).uncheck();
  const off = await animations();
  expect(off).toMatchObject({ attr: 'off', starsDisplay: 'none' });
  await expect(page.locator('.orbit-stars').first()).toBeHidden();
  await page.getByRole('switch', { name: 'Star effects' }).check();
  expect((await animations()).near).toBe('orbit-twinkle');

  // The device asks for reduced motion: same, with the setting still on, live and after a reload.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await animations()).near).toBe('none');
  const reduced = await animations();
  expect(reduced).toMatchObject({ near: 'none', far: 'none', shoot: 'none' });
  expect(reduced.display).not.toBe('none');
  expect(reduced.starsDisplay).not.toBe('none');
  expect(reduced.pattern).toBeGreaterThan(20);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
  expect(await animations()).toMatchObject({ near: 'none', far: 'none', shoot: 'none', attr: 'still' });
  await context.close();
});

test('the saved look is applied before first paint (theme-init) from the documented storage keys', async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  for (const look of LOOKS) {
    await page.evaluate((l) => {
      localStorage.setItem('orbit.theme', l.theme);
      localStorage.setItem('orbit.amoled', l.amoled);
    }, look);
    await page.reload();
    const attrs = await page.evaluate(() => ({
      theme: document.documentElement.getAttribute('data-theme'),
      amoled: document.documentElement.getAttribute('data-amoled'),
    }));
    expect(attrs, look.name).toEqual({ theme: look.theme, amoled: look.amoled });
  }
  await context.close();
});

/** Tab through the page: every visible, enabled control gets focus at least once (radio groups through their checked radio). */
async function expectEveryControlReachable(page: Page, where: string): Promise<void> {
  const total = await page.evaluate(() => {
    const selector = 'a[href], button, input, select, textarea, [tabindex]';
    const visible = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && el.closest('[inert], [aria-hidden="true"]') === null;
    };
    const wanted = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
      (el) =>
        visible(el) &&
        !(el as HTMLButtonElement).disabled &&
        el.getAttribute('tabindex') !== '-1' &&
        !(el instanceof HTMLInputElement && el.type === 'radio' && !el.checked),
    );
    wanted.forEach((el, i) => el.setAttribute('data-e2e-tab', String(i)));
    (window as unknown as { __visited: Set<string> }).__visited = new Set();
    document.addEventListener('focusin', (e) => {
      const mark = (e.target as Element).closest('[data-e2e-tab]')?.getAttribute('data-e2e-tab');
      if (mark !== null && mark !== undefined) (window as unknown as { __visited: Set<string> }).__visited.add(mark);
    });
    (document.activeElement as HTMLElement | null)?.blur();
    return wanted.length;
  });
  expect(total, where).toBeGreaterThan(3);
  for (let i = 0; i < total + 6; i += 1) await page.keyboard.press('Tab');
  const missed = await page.evaluate(() => {
    const seen = (window as unknown as { __visited: Set<string> }).__visited;
    return Array.from(document.querySelectorAll('[data-e2e-tab]'))
      .filter((el) => !seen.has(el.getAttribute('data-e2e-tab') ?? ''))
      .map((el) => `${el.tagName.toLowerCase()} "${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 30) ?? ''}"`);
  });
  expect(missed, `controls Tab never reached on ${where}`).toEqual([]);
}

/**
 * Opens a sheet with `open` and checks that focus moves into it, that Tab and Shift+Tab wrap inside it, that Escape
 * closes it and that focus is back on `opener`.
 */
async function expectSheetTrapsFocus(page: Page, open: () => Promise<void>, name: string, opener: ReturnType<Page['locator']>): Promise<void> {
  await open();
  const dialog = page.getByRole('dialog', { name });
  await expect(dialog).toBeVisible();
  const inside = () => dialog.evaluate((d) => d.contains(document.activeElement));
  expect(await inside(), 'focus moved into the sheet').toBe(true);
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab');
    expect(await inside(), `after Tab ${i + 1}`).toBe(true);
  }
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Shift+Tab');
    expect(await inside(), `after Shift+Tab ${i + 1}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
}
