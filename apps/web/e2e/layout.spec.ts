import { mkdirSync, writeFileSync } from 'node:fs';
import type { Browser, Page, TestInfo } from '@playwright/test';
import { expect, test } from './fixtures';
import { LOOKS, sendThroughUi, setLook, signUpThroughUi, typeCode, uniqueName } from './helpers';
import { buildScenario, UNBROKEN_WORD, type Scenario } from './scenario';
import type { World } from './world';

const SIZES = [
  { name: '320', width: 320, height: 640, columns: 1 },
  { name: '390', width: 390, height: 844, columns: 1 },
  { name: '820', width: 820, height: 1180, columns: 3 },
  { name: '1280', width: 1280, height: 800, columns: 4 },
] as const;

const SCREENSHOTS = '/home/user/Orbit/.superpowers/sdd/2026-12-10-orbit-05-web-client/screenshots';

/** True when the page scrolls sideways (the document, or the body, is wider than the window). */
async function sideways(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const d = document.documentElement;
    const widest = Array.from(document.body.querySelectorAll('*'))
      .map((el) => ({ el, r: el.getBoundingClientRect() }))
      .filter(({ el, r }) => r.width > 0 && r.right > d.clientWidth + 1 && getComputedStyle(el).position !== 'fixed' && el.closest('[inert]') === null)
      .slice(0, 3)
      .map(({ el, r }) => `${el.tagName.toLowerCase()}.${el.className} right=${Math.round(r.right)}`);
    return d.scrollWidth > d.clientWidth || document.body.scrollWidth > d.clientWidth ? `scrollWidth ${d.scrollWidth} > ${d.clientWidth}; ${widest.join(', ')}` : null;
  });
}

/** Visible buttons, links and fields smaller than 44 px in either direction (a hidden radio or switch counts as its label). */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const visible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none' && el.closest('[inert], [aria-hidden="true"]') === null;
    };
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"]'))) {
      if (!visible(el)) continue;
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      // Segmented radios and switches are drawn by their label (or a wrapper): the label is the target.
      const target = el instanceof HTMLInputElement && (el.type === 'radio' || el.type === 'checkbox') ? (el.closest('label') ?? el) : el;
      const r = target.getBoundingClientRect();
      const r0 = el.getBoundingClientRect();
      const box = r0.width >= 44 && r0.height >= 44 ? r0 : r;
      if (box.width === 0 && box.height === 0) continue;
      if (Math.round(box.width) < 44 || Math.round(box.height) < 44) {
        out.push(`${el.tagName.toLowerCase()} "${el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 24) ?? ''}" ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
    }
    return out;
  });
}

/** Panes of the frame that are on screen: the rail, the list, the conversation and the details. */
async function columns(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const panes = ['.frame__rail', '.frame__list', '.frame__main', '.frame__details--open'];
    return panes.filter((sel) => {
      const el = document.querySelector(sel);
      if (el === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.closest('[inert]') === null && r.right > 0 && r.left < innerWidth && getComputedStyle(el).visibility !== 'hidden';
    });
  });
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const png = await page.screenshot();
  mkdirSync(SCREENSHOTS, { recursive: true });
  writeFileSync(`${SCREENSHOTS}/${name}.png`, png);
  await testInfo.attach(name, { body: png, contentType: 'image/png' });
}

/** A signed-out context at this size. */
async function signedOutPage(browser: Browser, size: { width: number; height: number }): Promise<{ page: Page; close(): Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
  return { page: await context.newPage(), close: () => context.close() };
}

async function walkCreateAccount(page: Page, world: World, each: (step: string) => Promise<void>): Promise<void> {
  await page.goto('/create');
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await each('create-1');
  const name = uniqueName('lay');
  const password = `pw ${name} correct horse battery`;
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Repeat password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Set up two-step login' })).toBeVisible();
  await each('create-2');
  const key = (await page.locator('.create__key-value').innerText()).replace(/\s+/g, '');
  await typeCode(page, world.nextTotp(key));
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  await expect(page.getByRole('heading', { name: 'Save your recovery code' })).toBeVisible();
  await each('create-3');
}

test.describe('layout', () => {
  test.describe.configure({ mode: 'serial' });
  let s: Scenario;
  let bob: string;

  test.beforeAll(async ({ browser, world }) => {
    s = await buildScenario(browser, world);
    bob = s.bob.account.username;
    // Bob's key changes, so the banner, the key-changed sheet and the changed-key details are all there to measure.
    await s.changeBobsKey();
  });
  test.afterAll(async () => {
    await s?.close();
  });

  for (const size of SIZES) {
    test.describe(`${size.name} px`, () => {
      const open = async (path: string): Promise<Page> => {
        const page = s.alice.page;
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(path);
        await expect(page.getByRole('heading', { name: /./ }).first()).toBeVisible();
        return page;
      };
      /** The conversation with Bob, and the contact details opened in the way this size shows them. */
      const openDetails = async (): Promise<Page> => {
        const page = await open(`/chats/${bob}`);
        await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible();
        if (size.columns !== 4) await page.getByRole('button', { name: /contact details/i }).click();
        await expect(page.getByText('Pinned key').last()).toBeVisible();
        return page;
      };

      test('signed-out screens do not scroll sideways and have 44 px targets', async ({ browser, world }) => {
        const { page, close } = await signedOutPage(browser, size);
        const check = async (screen: string): Promise<void> => {
          expect(await sideways(page), `${screen} at ${size.name}`).toBeNull();
          expect(await smallTargets(page), `${screen} at ${size.name}`).toEqual([]);
        };
        await page.goto('/');
        await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
        await check('sign-in');
        await walkCreateAccount(page, world, check);
        await close();
      });

      test('signed-in screens do not scroll sideways and have 44 px targets', async () => {
        const check = async (page: Page, screen: string): Promise<void> => {
          expect(await sideways(page), `${screen} at ${size.name}`).toBeNull();
          expect(await smallTargets(page), `${screen} at ${size.name}`).toEqual([]);
        };
        let page = await open('/');
        await check(page, 'chat list');

        page = await open(`/chats/${bob}`);
        await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible();
        await check(page, 'conversation');

        page = await openDetails();
        await check(page, 'contact details');
        if (size.columns === 1) {
          await page.keyboard.press('Escape');
        } else if (size.columns === 3) {
          await page.getByRole('button', { name: 'Close details' }).click();
        }

        page = await open(`/chats/${bob}`);
        await page.getByRole('button', { name: 'Review new key' }).click();
        await expect(page.getByRole('dialog', { name: 'Key changed' })).toBeVisible();
        await check(page, 'key-changed sheet');
        await page.keyboard.press('Escape');

        page = await open('/');
        await page.getByRole('button', { name: 'New chat' }).first().click();
        await expect(page.getByRole('dialog', { name: 'New chat' })).toBeVisible();
        await check(page, 'new chat sheet');
        await page.keyboard.press('Escape');

        page = await open('/devices');
        await expect(page.getByRole('list', { name: 'Your devices' })).toBeVisible();
        await check(page, 'devices');

        page = await open('/settings');
        await expect(page.getByRole('heading', { name: 'Appearance' })).toBeVisible();
        await check(page, 'settings');

        const second = await s.alice.context.newPage();
        await second.setViewportSize({ width: size.width, height: size.height });
        await second.goto('/');
        await expect(second.getByRole('heading', { name: 'Orbit is open in another tab' })).toBeVisible();
        await check(second, 'other-tab screen');
        await second.close();
      });

      test(`the frame shows ${size.columns} column${size.columns === 1 ? '' : 's'}`, async () => {
        let page = await open('/');
        expect((await columns(page)).length, `chat list at ${size.name}: ${(await columns(page)).join(',')}`).toBe(size.columns === 1 ? 1 : 3);
        page = await open(`/chats/${bob}`);
        await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible();
        expect(await columns(page), `conversation at ${size.name}`).toHaveLength(size.columns);
      });

      test('a 300-character word and an 8 000-unit message stay inside their bubbles', async () => {
        const page = await open(`/chats/${bob}`);
        const region = page.getByRole('region', { name: 'Messages' });
        await expect(region.getByText(UNBROKEN_WORD, { exact: false }).first()).toBeAttached();
        const problems = await region.evaluate((el) => {
          const out: string[] = [];
          const area = el.getBoundingClientRect();
          const bubbles = Array.from(el.querySelectorAll<HTMLElement>('.bubble'));
          for (const b of bubbles) {
            const r = b.getBoundingClientRect();
            const text = b.querySelector<HTMLElement>('.bubble__text');
            const label = (text?.textContent ?? '').slice(0, 20);
            if (r.left < area.left - 1 || r.right > area.right + 1) out.push(`bubble "${label}" leaves the message area (${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(area.left)}..${Math.round(area.right)})`);
            if (b.scrollWidth > b.clientWidth + 1) out.push(`bubble "${label}" scrolls (${b.scrollWidth} > ${b.clientWidth})`);
            if (text !== null && text.scrollWidth > text.clientWidth + 1) out.push(`text "${label}" overflows (${text.scrollWidth} > ${text.clientWidth})`);
            if (text !== null) {
              const t = text.getBoundingClientRect();
              if (t.right > r.right + 1 || t.left < r.left - 1) out.push(`text "${label}" outside its bubble`);
            }
          }
          if (bubbles.length < 5) out.push(`only ${bubbles.length} bubbles`);
          if (!bubbles.some((b) => (b.textContent ?? '').length > 8000)) out.push('the 8 000-unit message is not shown');
          if (el.scrollWidth > el.clientWidth + 1) out.push(`message area scrolls sideways (${el.scrollWidth} > ${el.clientWidth})`);
          return out;
        });
        expect(problems, `at ${size.name}`).toEqual([]);
      });

      test('chat rows keep a long name and long and right-to-left previews inside the row', async () => {
        const page = await open('/');
        await expect(page.locator('.chat-row')).toHaveCount(3);
        const problems = await page.evaluate(() => {
          const out: string[] = [];
          for (const row of Array.from(document.querySelectorAll<HTMLElement>('.chat-row'))) {
            const rr = row.getBoundingClientRect();
            const name = row.querySelector<HTMLElement>('.chat-row__name')?.textContent ?? '?';
            if (row.scrollWidth > row.clientWidth + 1) out.push(`row ${name} scrolls (${row.scrollWidth} > ${row.clientWidth})`);
            for (const part of ['.chat-row__text', '.chat-row__top', '.chat-row__bottom', '.chat-row__name', '.chat-row__preview', '.chat-row__time']) {
              const el = row.querySelector<HTMLElement>(part);
              if (el === null) continue;
              const r = el.getBoundingClientRect();
              if (r.right > rr.right + 1 || r.left < rr.left - 1) out.push(`${part} of ${name} leaves its row (${Math.round(r.left)}..${Math.round(r.right)} in ${Math.round(rr.left)}..${Math.round(rr.right)})`);
              if (el.parentElement !== null && el.parentElement.scrollWidth > el.parentElement.clientWidth + 1) out.push(`${part} of ${name} makes its parent scroll`);
            }
          }
          return out;
        });
        expect(problems, `at ${size.name}`).toEqual([]);
        // The long name and the Arabic preview are really the ones in the rows under test.
        await expect(page.locator('.chat-row__name', { hasText: s.longName.account.username })).toHaveCount(1);
        await expect(page.locator('.chat-row__preview', { hasText: 'مرحبا' })).toHaveCount(1);
      });
    });
  }

  test('the composer stays visible with a simulated keyboard, and pinch zoom is not mistaken for one', async ({ browser, world }) => {
    const page = s.alice.page;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/chats/${bob}`);
    const composer = page.getByRole('textbox', { name: `Message ${bob}` });
    const send = page.getByRole('button', { name: 'Send' });
    await expect(composer).toBeVisible();
    const visibleInWindow = async (): Promise<boolean> =>
      page.evaluate(() => {
        const box = document.querySelector('textarea, [role="textbox"]')?.getBoundingClientRect();
        return box !== undefined && box.top >= 0 && box.bottom <= innerHeight && box.height > 0;
      });
    expect(await visibleInWindow()).toBe(true);

    // The keyboard opens: the window shrinks by about 330 px (Android resizes the layout viewport like this).
    await composer.focus();
    await page.setViewportSize({ width: 390, height: 514 });
    await expect(composer).toBeInViewport({ ratio: 1 });
    await expect(send).toBeInViewport({ ratio: 1 });
    expect(await visibleInWindow()).toBe(true);
    // The latest message is still reachable above it, and the page itself does not scroll away from the composer.
    expect(await page.evaluate(() => document.documentElement.scrollTop)).toBe(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(composer).toBeInViewport({ ratio: 1 });

    // Pinch zoom: a signed-in mobile page scaled 2x halves the visual viewport, which is not a keyboard: the frame
    // must keep its height and carry no keyboard inset.
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const zoomed = await context.newPage();
    try {
      await signUpThroughUi(zoomed, world, uniqueName('zoom'));
      await sendThroughUi(zoomed, bob, 'zoom test');
      const frame = zoomed.locator('.frame');
      const before = (await frame.boundingBox())?.height ?? 0;
      expect(before).toBeGreaterThan(500);
      const cdp = await context.newCDPSession(zoomed);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 2 });
      await expect.poll(() => zoomed.evaluate(() => window.visualViewport?.scale ?? 1)).toBeGreaterThan(1.5);
      await zoomed.waitForTimeout(300);
      expect(await zoomed.evaluate(() => document.querySelector('[data-keyboard]') === null)).toBe(true);
      expect((await frame.boundingBox())?.height ?? 0).toBe(before);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    } finally {
      await context.close();
    }
  });

  test('screenshots of sign-in, create account, chats, conversation and contact details (light and dark)', async ({ browser }, testInfo) => {
    for (const size of SIZES.filter((z) => z.width !== 320)) {
      const { page: out, close } = await signedOutPage(browser, size);
      for (const look of LOOKS.slice(0, 2)) {
        await out.goto('/');
        await expect(out.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
        await setLook(out, look);
        await shot(out, testInfo, `signin-${size.name}-${look.name}`);
      }
      for (const look of LOOKS.slice(0, 2)) {
        await out.goto('/create');
        await expect(out.getByRole('heading', { name: 'Create your account' })).toBeVisible();
        await setLook(out, look);
        await shot(out, testInfo, `create-${size.name}-${look.name}`);
      }
      await close();
    }
    const page = s.alice.page;
    // The screenshots show the contact with a pinned key: accept the changed one first.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/chats/${bob}`);
    await page.getByRole('button', { name: 'Review new key' }).click();
    await page.getByRole('button', { name: 'Accept new key' }).click();
    await page.getByRole('button', { name: 'Yes, accept' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    for (const size of SIZES.filter((z) => z.width !== 320)) {
      await page.setViewportSize({ width: size.width, height: size.height });
      for (const look of LOOKS.slice(0, 2)) {
        await page.goto('/');
        await expect(page.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
        await setLook(page, look);
        await shot(page, testInfo, `chats-${size.name}-${look.name}`);

        await page.goto(`/chats/${bob}`);
        await expect(page.getByRole('region', { name: 'Messages' })).toBeVisible();
        await setLook(page, look);
        await shot(page, testInfo, `conversation-${size.name}-${look.name}`);

        if (size.columns !== 4) await page.getByRole('button', { name: /contact details/i }).click();
        await expect(page.getByText('Pinned key').last()).toBeVisible();
        await setLook(page, look);
        await shot(page, testInfo, `contact-details-${size.name}-${look.name}`);
      }
    }
  });
});
