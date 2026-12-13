// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { buildSw } from '../scripts/build-sw';

const API = 'https://api.orbit.example';
/** The CSP of the Global Constraints (api origin filled in), minus `frame-ancestors`, which a meta tag cannot carry. */
const EXPECTED_CSP =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; " +
  `connect-src 'self' ${API} wss://api.orbit.example; object-src 'none'; base-uri 'none'; form-action 'none'`;

/** `url` is `allowed`, or goes on from it at a boundary: an origin must not continue as a longer host or a port. */
const isAllowed = (url: string, allowed: string): boolean =>
  url.startsWith(allowed) && (allowed.endsWith('/') || url.length === allowed.length || /[^A-Za-z0-9.:_%-]/.test(url.charAt(allowed.length)));

let out = '';
let previousApi: string | undefined;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const files = (): string[] => walk(out).map((p) => relative(out, p).split('\\').join('/'));
const read = (rel: string): string => readFileSync(join(out, rel), 'utf8');
const textFiles = (): string[] => files().filter((f) => /\.(html|js|css|webmanifest|svg|json)$/.test(f));

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'orbit-dist-'));
  previousApi = process.env['VITE_ORBIT_API'];
  process.env['VITE_ORBIT_API'] = API;
  await build({ root: process.cwd(), logLevel: 'silent', build: { outDir: out, emptyOutDir: true } });
  await buildSw(out, API);
}, 120_000);

afterAll(() => {
  if (previousApi === undefined) delete process.env['VITE_ORBIT_API'];
  else process.env['VITE_ORBIT_API'] = previousApi;
  rmSync(out, { recursive: true, force: true });
});

describe('the production build', () => {
  it('has no inline <script> in index.html', () => {
    const html = read('index.html');
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\ssrc="/);
      expect((body ?? '').trim()).toBe('');
    }
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/<style\b/i);
  });

  it('no external origin appears in any built file', () => {
    // Allowed everywhere: our own API origin and the XML/SVG/MathML namespace URIs (identifiers, not requests).
    const allowed = [API, 'wss://api.orbit.example', 'http://www.w3.org/'];
    // Allowed in the React vendor chunk alone: documentation links inside warning and error messages, and the base of
    // a URL parse. They are string constants that are never requested (and the CSP would block it).
    const reactOnly = [
      'https://react.dev/',
      'https://reactjs.org/',
      'https://reactrouter.com/',
      'https://github.com/facebook/react/',
      'https://github.com/tc39/',
      'https://developer.mozilla.org/',
      'https://bugs.webkit.org/',
      'http://localhost',
    ];
    const found: string[] = [];
    for (const f of textFiles()) {
      const extra = /(^|\/)vendor-react-/.test(f) ? reactOnly : [];
      for (const m of read(f).matchAll(/(?:https?|wss?):\/\/[^\s"'`)<>\\,;]+/g)) {
        if (![...allowed, ...extra].some((a) => isAllowed(m[0], a))) found.push(`${f}: ${m[0]}`);
      }
    }
    expect(found).toEqual([]);
  });

  it('no console. call in the JavaScript bundles', () => {
    // The app's own chunks (ruling R12): only the two vendor chunks (libsodium, React) legitimately mention console.
    const app = files().filter((f) => f.endsWith('.js') && !/(^|\/)vendor-(?:libsodium|react)-/.test(f));
    expect(app.length).toBeGreaterThan(1);
    expect(app).toContain('sw.js');
    for (const f of app) expect(read(f), f).not.toMatch(/\bconsole\s*[.[]/);
  });

  it('manifest.webmanifest is valid (name, start_url, display standalone, three icons that exist)', () => {
    const m = JSON.parse(read('manifest.webmanifest')) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };
    expect(m.name).toBe('Orbit');
    expect(m.start_url).toBe('/');
    expect(m.display).toBe('standalone');
    expect(m.icons.map((i) => `${i.sizes}:${i.purpose ?? 'any'}`).sort()).toEqual([
      '192x192:any',
      '512x512:any',
      '512x512:maskable',
    ]);
    for (const i of m.icons) {
      expect(i.type).toBe('image/png');
      const png = readFileSync(join(out, i.src));
      expect(png.subarray(1, 4).toString()).toBe('PNG');
      const size = Number(i.sizes.split('x')[0]);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
    }
    expect(read('index.html')).toContain('<link rel="manifest" href="/manifest.webmanifest"');
  });

  it('sw.js exists at the root and lists every hashed asset and no API path', () => {
    const sw = read('sw.js');
    const m = /const\s+orbitSwConfig\s*=\s*(\{.*?\});/s.exec(sw) ?? /orbitSwConfig\s*=\s*(\{.*?\});/s.exec(sw);
    expect(m, 'the injected config').not.toBeNull();
    const cfg = JSON.parse(m?.[1] ?? '{}') as { version: string; precache: string[]; apiOrigin: string };
    expect(cfg.apiOrigin).toBe(API);
    const hashed = files().filter((f) => f.startsWith('assets/'));
    expect(hashed.length).toBeGreaterThan(3);
    for (const f of hashed) expect(cfg.precache).toContain(`/${f}`);
    for (const f of ['index.html', 'manifest.webmanifest', 'theme-init.js', 'icons/icon-192.png']) {
      expect(cfg.precache).toContain(`/${f}`);
    }
    expect(cfg.precache).not.toContain('/sw.js');
    expect(cfg.precache.filter((p) => p.includes('/v1'))).toEqual([]);
    for (const p of cfg.precache) expect(p === '/' || files().includes(p.slice(1)), p).toBe(true);
    const expectedVersion = createHash('sha256')
      .update(cfg.precache.map((p) => `${p}:${p === '/' ? '' : createHash('sha256').update(readFileSync(join(out, p.slice(1)))).digest('hex')}`).join('\n'))
      .digest('hex')
      .slice(0, 16);
    expect(cfg.version).toBe(expectedVersion);
  });

  it('the CSP meta equals the Global Constraints policy minus frame-ancestors', () => {
    const m = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i.exec(read('index.html'));
    // The serializer escapes quotes in attribute values; the browser decodes them back.
    expect(m?.[1]?.replaceAll('&#39;', "'")).toBe(EXPECTED_CSP);
  });

  it('libsodium WebAssembly is bundled into a named vendor chunk', () => {
    // Loadability under the CSP is proven in Chromium by the spike's CSP test (Task 2) and the e2e run.
    const sodium = files().filter((f) => /^assets\/vendor-libsodium-.*\.js$/.test(f));
    expect(sodium).toHaveLength(1);
    expect(read(sodium[0] ?? '')).toMatch(/WebAssembly|wasm/);
    expect(files().some((f) => f.startsWith('assets/') && f.endsWith('.js') && !f.includes('vendor-'))).toBe(true);
  });
});
