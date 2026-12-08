import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { resolveAliases } from './config/alias';

export default defineConfig({
  resolve: {
    alias: resolveAliases,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/**/*.test.ts'],
    setupFiles: [fileURLToPath(new URL('./tests/setup.ts', import.meta.url))],
    restoreMocks: true,
    clearMocks: true,
    css: false,
    coverage: {
      // Count only testable source; entry points are exercised by build/E2E.
      // Coverage thresholds are introduced with the cookie engine milestone.
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/popup/main.ts', 'src/background/main.ts'],
    },
  },
});
