import { defineConfig } from 'vite';

// Served from https://<user>.github.io/dumbo-notes/
export default defineConfig({
  base: '/dumbo-notes/',
  build: { target: 'es2022' },
});
