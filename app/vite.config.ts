import { defineConfig } from 'vite';
// @ts-expect-error plain JS build helper
import { serviceWorker } from './scripts/sw-plugin.mjs';

// Served from https://<user>.github.io/dumbo-notes/
export default defineConfig({
  base: '/dumbo-notes/',
  build: { target: 'es2022' },
  plugins: [serviceWorker()],
});
