/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// What pdf.js's worker needs for scanned pages (fax, JBIG2 and JPEG 2000
// pictures) and colour profiles. It asks for them by these names
// (src/lib/app/pdf.ts, PDF_DECODERS), so they are not bundled.
const PDF_DECODERS = ['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm'];
function pdfDecoders(): Plugin {
  const read = (name: string) => readFileSync(at(`./node_modules/pdfjs-dist/wasm/${name}`));
  return {
    name: 'pdf-decoders',
    generateBundle() {
      for (const name of PDF_DECODERS) this.emitFile({ type: 'asset', fileName: `pdfjs/${name}`, source: read(name) });
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const name = PDF_DECODERS.find((n) => req.url === `/${n}`);
        if (!name) return next();
        res.setHeader('Content-Type', 'application/wasm');
        res.end(read(name));
      });
    },
  };
}

// One bundle for the full window (index.html), the hotkey overlay
// (overlay.html), what is around the pages in Prep's browser (browser.html)
// and the hidden window a PDF is printed from (print.html).
export default defineConfig({
  plugins: [react(), pdfDecoders()],
  resolve: { alias: [{ find: '@', replacement: at('./src') }] },
  clearScreen: false,
  server: {
    // Also in tauri.conf.json (devUrl, devCsp) and lib.rs (DEV_PORT).
    port: 1450,
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**', '**/fixtures/**'] },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: { main: at('./index.html'), overlay: at('./overlay.html'), browser: at('./browser.html'), print: at('./print.html') },
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Vitest empties style sheets, also the ones the exported HTML takes in as text.
    css: { include: [/\.css\?raw$/] },
  },
});
