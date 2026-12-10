import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: { target: 'es2022' },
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
