/**
 * The Content-Security-Policy of the app (Global Constraints). The same policy is sent as a header by the host (see
 * deploy/headers.md, with `frame-ancestors 'none'`) and baked into index.html as a `<meta>` tag, which cannot carry
 * `frame-ancestors`.
 */

/** The WebSocket origin of an http(s) origin: `http` → `ws`, `https` → `wss`. */
export function webSocketOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws');
}

/** `apiBase` is `VITE_ORBIT_API`: a URL, or '' when the API shares the page's origin (`'self'` then covers it). */
export function buildCsp(apiBase: string, opts: { frameAncestors: boolean } = { frameAncestors: false }): string {
  const api = apiBase === '' ? null : new URL(apiBase).origin;
  const connect = api === null ? "'self'" : `'self' ${api} ${webSocketOrigin(api)}`;
  const directives = [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  if (opts.frameAncestors) directives.push("frame-ancestors 'none'");
  return directives.join('; ');
}
