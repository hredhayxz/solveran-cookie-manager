import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { resolveAliases } from './config/alias';

/**
 * Multi-entry build for the extension:
 *  - `popup`      → popup.html + hashed assets under dist/assets/
 *  - `background` → dist/background.js (MV3 service workers must live at the
 *                   dist root, so this entry gets a fixed output name)
 * Everything in `public/` (manifest.json, themeBoot.js, icons) is copied
 * verbatim into dist/.
 */
export default defineConfig({
  plugins: [tailwindcss()],
  resolve: {
    alias: resolveAliases,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome116',
    sourcemap: false,
    rollupOptions: {
      input: {
        popup: fileURLToPath(new URL('./popup.html', import.meta.url)),
        background: fileURLToPath(new URL('./src/background/main.ts', import.meta.url)),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
