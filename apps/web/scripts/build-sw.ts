/**
 * Builds `dist/sw.js` after `vite build`: lists every file of `dist` (the precache), hashes the list into a version,
 * and bundles `src/sw/sw.ts` with that configuration. Run as `node scripts/build-sw.ts` (the `build` script does).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, loadEnv } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** The precache list of a built `dist` (root-relative paths, sorted), and the version hash over names and contents. */
export function precacheOf(dist: string): { precache: string[]; version: string } {
  const precache = walk(dist)
    .map((p) => `/${relative(dist, p).split('\\').join('/')}`)
    .filter((p) => p !== '/sw.js' && !p.endsWith('.map'))
    .sort();
  const hash = createHash('sha256');
  hash.update(
    precache
      .map((p) => `${p}:${createHash('sha256').update(readFileSync(join(dist, p))).digest('hex')}`)
      .join('\n'),
  );
  return { precache, version: hash.digest('hex').slice(0, 16) };
}

/** Writes `<dist>/sw.js`. `apiOrigin` is the API's origin, or '' when it shares the page's origin. */
export async function buildSw(dist: string, apiBase: string): Promise<void> {
  const { precache, version } = precacheOf(dist);
  const apiOrigin = apiBase === '' ? '' : new URL(apiBase).origin;
  const config = { version, precache, apiOrigin };
  await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: 'silent',
    // `__ORBIT_SW__` (src/sw/sw.ts) becomes the config declared on the first line of sw.js (below, after the bundler,
    // which would otherwise minify it).
    define: { __ORBIT_SW__: 'orbitSwConfig' },
    build: {
      target: 'es2022',
      outDir: dist,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: { entry: resolve(root, 'src/sw/sw.ts'), formats: ['iife'], name: 'orbitSw', fileName: () => 'sw.js' },
    },
  });
  const file = join(dist, 'sw.js');
  writeFileSync(file, `const orbitSwConfig = ${JSON.stringify(config)};\n${readFileSync(file, 'utf8')}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The same source as the CSP of `vite build` (vite.config.ts): .env files and the environment, mode `production`.
  await buildSw(resolve(root, 'dist'), loadEnv('production', root, 'VITE_')['VITE_ORBIT_API'] ?? '');
}
