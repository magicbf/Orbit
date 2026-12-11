/// <reference lib="webworker" />
import { activate, installAssets, respond, shouldHandle, type SwConfig } from './sw-core';

declare const self: ServiceWorkerGlobalScope;
/** Injected at build time by scripts/build-sw.ts. */
declare const __ORBIT_SW__: SwConfig;

const cfg: SwConfig = __ORBIT_SW__;

// A new worker waits until the page asks for it (the "Update available" toast), so a reload never swaps code under a
// running session.
self.addEventListener('install', (event) => {
  event.waitUntil(installAssets(cfg, self.caches));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(activate(cfg, self.caches).then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  const data: unknown = event.data;
  if (typeof data === 'object' && data !== null && (data as { type?: unknown }).type === 'skipWaiting') {
    void self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!shouldHandle(request, cfg, self.location.origin)) return;
  event.respondWith(respond(request, cfg, self.caches, fetch));
});
