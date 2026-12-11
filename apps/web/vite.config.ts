import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { buildCsp } from './scripts/csp.ts';

/**
 * Adds the Content-Security-Policy `<meta>` to production builds only (ruling R4): the dev server needs inline
 * scripts for HMR, so it runs without. The policy names the API origin of the build (`VITE_ORBIT_API`).
 */
function cspMeta(): Plugin {
  let apiBase = '';
  return {
    name: 'orbit-csp-meta',
    apply: 'build',
    configResolved(config) {
      apiBase = loadEnv(config.mode, config.envDir, 'VITE_')['VITE_ORBIT_API'] ?? '';
    },
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: { 'http-equiv': 'Content-Security-Policy', content: buildCsp(apiBase) },
          injectTo: 'head-prepend',
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [react(), cspMeta()],
  build: {
    target: 'es2022',
    // libsodium (WebAssembly inlined) is one file of about 530 kB; that is expected.
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        // Third-party code gets named vendor chunks: the dist check for `console.` calls scans the app's own chunks
        // only (ruling R12), and libsodium's WebAssembly stays one file of its own.
        manualChunks(id: string): string | undefined {
          const path = id.replaceAll('\\', '/');
          if (/\/node_modules\/(?:[^/]*libsodium[^/]*)\//.test(path)) return 'vendor-libsodium';
          if (/\/node_modules\/(react|react-dom|scheduler|react-router)\//.test(path)) return 'vendor-react';
          return undefined;
        },
      },
    },
  },
  optimizeDeps: {
    // Reached only through the linked workspace packages (@orbit/crypto). Listed so that the dev server pre-bundles
    // it up front: discovered at runtime (a stale dep cache), it triggers an "optimized dependencies changed" reload.
    include: ['@orbit/crypto > libsodium-wrappers-sumo'],
  },
  server: {
    proxy: {
      '/v1': { target: 'http://127.0.0.1:8080', ws: true },
    },
  },
});
