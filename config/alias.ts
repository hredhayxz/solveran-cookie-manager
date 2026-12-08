import { fileURLToPath } from 'node:url';

/**
 * Single source of truth for the path aliases shared by the build pipeline
 * (vite.config.ts) and the test pipeline (vitest.config.ts) so they can
 * never drift apart.
 */
export const resolveAliases = {
  '@': fileURLToPath(new URL('../src', import.meta.url)),
};
