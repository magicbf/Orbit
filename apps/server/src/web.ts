import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Serves the built web app (`apps/web/dist`) from the API server, for hosts that run one container
 * per app. Headers and caching follow apps/web/deploy/headers.md: the CSP header is the policy baked
 * into index.html's `<meta>` plus `frame-ancestors 'none'`, so the two can never disagree.
 */
export interface WebApp {
  /** Absolute path of the folder, without a trailing separator. */
  dir: string;
  /** The full Content-Security-Policy header value. */
  csp: string;
}

const META_CSP = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i;

const ENTITIES: Record<string, string> = { '&#39;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

/** Reads index.html once and derives the CSP header. Throws if the folder has no built app. */
export async function loadWebApp(dir: string): Promise<WebApp> {
  const abs = resolve(dir);
  let html: string;
  try {
    html = await readFile(join(abs, 'index.html'), 'utf8');
  } catch {
    throw new Error('ORBIT_WEB_DIR has no index.html');
  }
  const match = META_CSP.exec(html);
  if (match === null) throw new Error('index.html carries no Content-Security-Policy meta tag');
  const policy = (match[1] as string).replace(/&#39;|&quot;|&lt;|&gt;|&amp;/g, (e) => ENTITIES[e] as string);
  return { dir: abs, csp: `${policy}; frame-ancestors 'none'` };
}

function cacheControl(path: string): string {
  if (path.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (path.startsWith('/icons/')) return 'public, max-age=86400';
  return 'no-cache';
}

/** The file a URL path names inside `dir`, or null when the path is malformed or leaves the folder. */
function filePath(web: WebApp, url: string): { file: string; path: string } | null {
  const raw = url.split('?')[0] as string;
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (path.includes('\0') || !path.startsWith('/')) return null;
  const file = resolve(web.dir, `.${path}`);
  if (file !== web.dir && !file.startsWith(web.dir + sep)) return null;
  return { file, path };
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/**
 * Answers a GET or HEAD that no API route matched: the named file, or index.html for any other path
 * (client-side routes). `/v1/` paths never reach here (they stay the API's 404).
 */
export async function serveWeb(web: WebApp, req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const target = filePath(web, req.url);
  let file = join(web.dir, 'index.html');
  let path = '/index.html';
  if (target !== null && target.file !== web.dir && (await isFile(target.file))) {
    file = target.file;
    path = target.path;
  } else if (target !== null && (target.path.startsWith('/assets/') || target.path.startsWith('/icons/'))) {
    // A file that is gone (an old page asking for a replaced hash) is a plain 404, not the app's HTML.
    return reply.code(404).header('cache-control', 'no-cache').send({ error: 'invalid_request' });
  }
  reply
    .header('content-security-policy', web.csp)
    .header('referrer-policy', 'no-referrer')
    .header('x-content-type-options', 'nosniff')
    .header('permissions-policy', 'camera=(), microphone=(), geolocation=()')
    .header('cache-control', cacheControl(path))
    .type(TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
  return reply.code(200).send(createReadStream(file));
}
