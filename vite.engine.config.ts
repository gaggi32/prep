import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The exercise engine as one script for the exported HTML (src/engine/
// standalone.ts). src/lib/export/html.ts takes it in as text, so it is built
// before everything else (`npm run engine`).
export default defineConfig({
  resolve: { alias: [{ find: '@', replacement: at('./src') }] },
  publicDir: false,
  logLevel: 'warn',
  build: {
    target: 'es2022',
    outDir: at('./src/engine/dist'),
    emptyOutDir: true,
    lib: {
      entry: at('./src/engine/standalone.ts'),
      formats: ['iife'],
      name: 'PrepExercises',
      fileName: () => 'engine.iife.js',
    },
  },
});
