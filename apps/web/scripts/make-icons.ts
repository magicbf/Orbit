/**
 * Renders the brand app icon (src/ui/brand/app-icon.svg) to the PWA icons in public/icons with Chromium
 * (Playwright). Run `node scripts/make-icons.ts` after the artwork changes and commit the PNGs. Set
 * `PLAYWRIGHT_CHROMIUM_PATH` to use a specific Chromium binary.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(resolve(root, 'src/ui/brand/app-icon.svg'), 'utf8').replace(/ width="100" height="100"/, '');
const out = resolve(root, 'public/icons');

/**
 * Maskable icons are cropped by the platform to a shape inside the central 80%: the artwork is shrunk to 80% on a
 * background that bleeds to the edge (the sky and glow rectangles grow past the viewBox; their gradients stretch).
 */
const maskable = svg
  .replace('viewBox="0 0 100 100"', 'viewBox="-12.5 -12.5 125 125"')
  .replaceAll('<rect width="100" height="100"', '<rect x="-50" y="-50" width="200" height="200"');

const jobs = [
  { file: 'icon-192.png', size: 192, art: svg },
  { file: 'icon-512.png', size: 512, art: svg },
  { file: 'icon-maskable-512.png', size: 512, art: maskable },
];

const chromiumPath = process.env['PLAYWRIGHT_CHROMIUM_PATH'];
const browser = await chromium.launch(
  chromiumPath === undefined || chromiumPath === '' ? {} : { executablePath: chromiumPath },
);
try {
  mkdirSync(out, { recursive: true });
  for (const { file, size, art } of jobs) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<!doctype html><style>html,body{margin:0;background:#0E0730}svg{display:block;width:${size}px;height:${size}px}</style>${art}`,
    );
    await page.screenshot({ path: resolve(out, file), clip: { x: 0, y: 0, width: size, height: size } });
    await page.close();
  }
} finally {
  await browser.close();
}
