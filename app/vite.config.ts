import { defineConfig } from 'vite';
// @ts-expect-error plain JS build helper
import { serviceWorker } from './scripts/sw-plugin.mjs';

// Served from https://<user>.github.io/dumbo-notes/
// Shown in the library, so the iPad can tell which version it runs (local time of the build).
const now = new Date();
const pad = (n: number) => String(n).padStart(2, '0');
const BUILD = `${now.getMonth() + 1}/${now.getDate()} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

export default defineConfig({
  base: '/dumbo-notes/',
  define: { __BUILD__: JSON.stringify(BUILD) },
  build: { target: 'es2022' },
  plugins: [serviceWorker()],
});
