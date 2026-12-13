import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { createInlineHasher } from '../src/hasher';
import { loadWebApp, type WebApp } from '../src/web';
import { testConfig } from './helpers/config';
import { createTestDatabase, type TestDatabase } from './helpers/testdb';

const META =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
const INDEX = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${META.replace(/'/g, '&#39;')}"></head><body>app</body></html>`;

describe('web app serving', () => {
  let db: TestDatabase;
  let dir: string;
  let web: WebApp;
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = await createTestDatabase();
    const root = mkdtempSync(join(tmpdir(), 'orbit-web-'));
    dir = join(root, 'dist');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'icons'));
    writeFileSync(join(dir, 'index.html'), INDEX);
    writeFileSync(join(dir, 'sw.js'), 'self.sw = 1;');
    writeFileSync(join(dir, 'assets', 'index-abc.js'), 'console.log(1);');
    writeFileSync(join(dir, 'icons', 'icon-192.png'), 'png');
    writeFileSync(join(dir, 'manifest.webmanifest'), '{}');
    writeFileSync(join(root, 'secret.txt'), 'outside');
    web = await loadWebApp(dir);
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await db.drop();
    rmSync(join(dir, '..'), { recursive: true, force: true });
  });

  async function make(withWeb = true): Promise<FastifyInstance> {
    const app = await buildApp({
      config: testConfig(),
      pool: db.pool,
      hasher: createInlineHasher(),
      ...(withWeb ? { web } : {}),
    });
    apps.push(app);
    return app;
  }

  it('derives the CSP header from the meta tag plus frame-ancestors', () => {
    expect(web.csp).toBe(`${META}; frame-ancestors 'none'`);
  });

  it('refuses a folder without index.html or without the CSP meta', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'orbit-web-empty-'));
    await expect(loadWebApp(empty)).rejects.toThrow('ORBIT_WEB_DIR has no index.html');
    writeFileSync(join(empty, 'index.html'), '<html></html>');
    await expect(loadWebApp(empty)).rejects.toThrow('no Content-Security-Policy');
    rmSync(empty, { recursive: true, force: true });
  });

  it('serves index.html at / with the security headers and no-cache', async () => {
    const app = await make();
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(INDEX);
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res.headers['content-security-policy']).toBe(`${META}; frame-ancestors 'none'`);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('serves index.html for a client-side route', async () => {
    const app = await make();
    const res = await app.inject({ method: 'GET', url: '/chats/alice?x=1' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(INDEX);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('applies the cache table', async () => {
    const app = await make();
    const sw = await app.inject({ method: 'GET', url: '/sw.js' });
    expect(sw.body).toBe('self.sw = 1;');
    expect(sw.headers['cache-control']).toBe('no-cache');
    expect(sw.headers['content-type']).toBe('text/javascript; charset=utf-8');
    const asset = await app.inject({ method: 'GET', url: '/assets/index-abc.js' });
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const icon = await app.inject({ method: 'GET', url: '/icons/icon-192.png' });
    expect(icon.headers['cache-control']).toBe('public, max-age=86400');
    expect(icon.headers['content-type']).toBe('image/png');
    const manifest = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
    expect(manifest.headers['content-type']).toBe('application/manifest+json');
    expect(manifest.headers['cache-control']).toBe('no-cache');
  });

  it('a missing file under /assets/ or /icons/ is a 404, not the app', async () => {
    const app = await make();
    for (const url of ['/assets/index-gone.js', '/icons/gone.png']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain('<html');
    }
  });

  it('answers HEAD with the headers and no body', async () => {
    const app = await make();
    const res = await app.inject({ method: 'HEAD', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toBe(web.csp);
    expect(res.body).toBe('');
  });

  it('never serves a file outside the folder', async () => {
    const app = await make();
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/%00', '/%zz']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.body, url).not.toContain('outside');
      if (res.statusCode === 200) expect(res.body, url).toBe(INDEX);
    }
  });

  it('keeps /v1/ paths on the API: an unknown one is the API 404, not the app', async () => {
    const app = await make();
    for (const url of ['/v1/nope', '/v1', '/v1?x=1']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: 'invalid_request' });
      expect(res.headers['content-security-policy'], url).toBeUndefined();
    }
    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.json()).toEqual({ ok: true });
  });

  it('does not serve the app for other methods', async () => {
    const app = await make();
    const res = await app.inject({ method: 'POST', url: '/', payload: {} });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'invalid_request' });
  });

  it('without a web app, every unknown path is the API 404', async () => {
    const app = await make(false);
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'invalid_request' });
  });
});
