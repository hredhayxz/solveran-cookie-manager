// @vitest-environment node
// Structural build-config assertions run in the pure Node realm: importing
// vite.config.ts pulls in esbuild, which cannot execute inside the JSDOM realm
// (esbuild's Uint8Array/TextEncoder realm invariant fails there).
import { describe, expect, it } from 'vitest';
import viteConfig from '../../vite.config';

describe('vite build configuration', () => {
  it('builds both the popup and the background service worker entries', () => {
    const build = viteConfig.build;
    expect(build).toBeDefined();
    const rollup = build?.rollupOptions ?? {};
    const input = rollup.input as Record<string, string> | undefined;
    expect(input).toBeDefined();
    expect(Object.keys(input ?? {}).sort()).toEqual(['background', 'popup']);

    const output = rollup.output as
      | { entryFileNames: (chunk: { name?: string }) => string }
      | undefined;
    const entryFileNames = output?.entryFileNames;
    expect(typeof entryFileNames).toBe('function');
    // MV3 requires the service worker at the dist root with a fixed name.
    expect(entryFileNames?.({ name: 'background' })).toBe('background.js');
    expect(entryFileNames?.({ name: 'popup' })).toContain('assets/');
  });
});
