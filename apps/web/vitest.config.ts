import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    // Process CSS (off by default) so that `?raw` imports of the style sheets return their text: the contrast and
    // effects tests read tokens.css and effects.css.
    css: true,
    setupFiles: ['test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}', 'test-dist/**/*.test.ts'],
    exclude: ['e2e/**', 'node_modules/**'],
  },
});
