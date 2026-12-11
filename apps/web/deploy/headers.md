# Response headers for the web app

The app is static files. The host (nginx, Caddy, a CDN) must send these headers. Replace `<api origin>` with the
origin the app was built against (`VITE_ORBIT_API`, for example `https://api.orbit.example`) and `<api ws origin>` with
the same origin on `wss:` (`wss://api.orbit.example`). The build also bakes the policy, without `frame-ancestors`, into
`index.html` as a `<meta>` tag (a meta tag cannot carry `frame-ancestors`), so the header is what forbids framing.

## All responses

```
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' <api origin> <api ws origin>; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

Build with `VITE_ORBIT_API` set to the absolute API origin. The CSP then lists that origin and its `wss:` twin
explicitly, and the header and the baked-in `<meta>` agree. A browser applies the header and the meta together and
intersects them, so the header can never widen what the meta forbids: the header CSP must be the same policy as the
meta (plus `frame-ancestors 'none'`) or a stricter one.

An empty `VITE_ORBIT_API` (API on the page's own origin) is not a supported deployment yet. The build would then carry
`connect-src 'self'` only, and `client-core`'s fetch transport opens its WebSocket with `new URL(base)` on the
configured base (`packages/client-core/src/fetch-transport.ts`), which throws for an empty or relative base. Task 15
resolves this.

`'wasm-unsafe-eval'` is there for libsodium's WebAssembly; there is no `'unsafe-inline'` and no `'unsafe-eval'`.

## Caching

| Path | `Cache-Control` | Why |
|---|---|---|
| `/sw.js` | `no-cache` | The browser must revalidate the worker on every visit, or an update never arrives. |
| `/index.html`, `/manifest.webmanifest`, `/theme-init.js` | `no-cache` | Entry points that name the hashed files. |
| `/assets/*` (hashed file names) | `public, max-age=31536000, immutable` | The name changes with the content. |
| `/icons/*` | `public, max-age=86400` | Stable names, rarely changed. |

Serve `/index.html` for every path that is not a file (client-side routes), except `/v1/`, which belongs to the API.
The service worker never handles the API origin, `/v1/` paths or WebSockets.
