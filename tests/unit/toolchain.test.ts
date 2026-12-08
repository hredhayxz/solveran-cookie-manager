import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { installMatchMediaStub } from '../mocks/media';

// Vitest serves test modules over its own server, so import.meta.url is not a
// file:// URL in the JSDOM realm; npm scripts always run from the repo root.
const ROOT = process.cwd();
const read = (relativePath: string): string =>
  readFileSync(join(ROOT, relativePath), 'utf8');

/** Decodes our filter-free RGBA PNGs into raw pixel scanlines. */
function decodePng(buf: Buffer): { width: number; height: number; pixels: Buffer } {
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    }
    offset += 12 + length;
  }
  return { width, height, pixels: inflateSync(Buffer.concat(idatParts)) };
}

/** Pixel (x, y) RGBA — rows are filter-type 0, so scanlines are direct. */
function pixelAt(
  png: { width: number; pixels: Buffer },
  x: number,
  y: number,
): number[] {
  const stride = 1 + png.width * 4;
  const o = y * stride + 1 + x * 4;
  return [
    png.pixels[o] ?? 0,
    png.pixels[o + 1] ?? 0,
    png.pixels[o + 2] ?? 0,
    png.pixels[o + 3] ?? 0,
  ];
}

describe('Manifest V3 skeleton', () => {
  const manifest = JSON.parse(read('public/manifest.json')) as {
    manifest_version: number;
    name: string;
    version: string;
    permissions: string[];
    host_permissions: string[];
    action: { default_popup: string; default_icon: Record<string, string> };
    background: { service_worker: string };
    content_security_policy: { extension_pages: string };
    icons: Record<string, string>;
  };

  it('is a valid MV3 manifest with the exact minimal permission set', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.name).toBe('Solveran Cookie Manager');
    expect(manifest.version).toBe('0.1.0');
    expect(manifest.permissions).toHaveLength(4);
    expect(manifest.permissions).toEqual(
      expect.arrayContaining(['cookies', 'activeTab', 'tabs', 'storage']),
    );
    expect(manifest.host_permissions).toContain('<all_urls>');
  });

  it('wires the popup, service worker, and strict CSP', () => {
    expect(manifest.action.default_popup).toBe('popup.html');
    expect(manifest.background.service_worker).toBe('background.js');
    expect(manifest.content_security_policy.extension_pages).toContain("script-src 'self'");
    expect(manifest.content_security_policy.extension_pages).toContain("object-src 'self'");
  });

  it.each([16, 32, 48, 128])('ships a valid %ipx PNG icon', (size) => {
    const png = readFileSync(join(ROOT, `public/icons/icon${size}.png`));
    const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(png.readUInt32BE(16)).toBe(size); // IHDR width
    expect(png.readUInt32BE(20)).toBe(size); // IHDR height
  });

  it('renders opaque pixels: the icon center is fully opaque white', () => {
    // Regression guard for the icon generator's alpha channel: an alpha
    // scaling bug once shipped icons that were ~99.6% transparent.
    const decoded = decodePng(readFileSync(join(ROOT, 'public/icons/icon48.png')));
    const center = pixelAt(decoded, 24, 24);
    expect(center[3]).toBe(255); // alpha
    expect(center[0]).toBe(255); // r — white cookie disc
    expect(center[1]).toBe(255);
    expect(center[2]).toBe(255);
    // Rounded-rect corner must be fully transparent.
    expect(pixelAt(decoded, 0, 0)[3]).toBe(0);
    // Background edge pixel is opaque Google Blue.
    const edge = pixelAt(decoded, 4, 24);
    expect(edge[3]).toBe(255);
    expect(edge).toEqual([11, 87, 208, 255]);
  });
});

describe('popup.html wiring', () => {
  const html = read('popup.html');

  it('references the zero-flash theme boot and the module entry', () => {
    expect(html).toContain('<script src="/themeBoot.js"></script>');
    expect(html).toContain('src="/src/popup/main.ts"');
    expect(html).toContain('<title>Solveran Cookie Manager</title>');
  });

  it('contains no inline scripts (MV3 CSP forbids them)', () => {
    expect(html).not.toMatch(/<script(?![^>]*src)[^>]*>/);
  });
});

describe('zero-flash theme boot', () => {
  const bootSource = read('public/themeBoot.js');
  const runBoot = (): void => {
    // Executed as a plain script, exactly like a classic <script src> tag.
    new Function(bootSource)();
  };
  const rootEl = document.documentElement;

  beforeEach(() => {
    // Restore the default (light) matchMedia stub — individual tests may have
    // overridden the OS preference.
    installMatchMediaStub(false);
    window.localStorage.clear();
    rootEl.className = '';
    delete rootEl.dataset.themeMode;
  });

  it('applies the persisted dark theme before first paint', () => {
    window.localStorage.setItem('scm.theme', 'dark');
    runBoot();
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.classList.contains('theme-light')).toBe(false);
    expect(rootEl.dataset.themeMode).toBe('dark');
  });

  it('applies the persisted light theme', () => {
    window.localStorage.setItem('scm.theme', 'light');
    runBoot();
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('light');
  });

  it('resolves system mode against prefers-color-scheme: dark', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: query.includes('dark'), media: query }),
    });
    window.localStorage.setItem('scm.theme', 'system');
    runBoot();
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
  });

  it('defaults to system mode (light when the OS is light)', () => {
    runBoot();
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
  });

  it('falls back to system mode on a corrupt stored value', () => {
    window.localStorage.setItem('scm.theme', 'neon-pink');
    runBoot();
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
  });
});

describe('design tokens', () => {
  const css = read('src/styles/popup.css');

  it('declares both light and dark palettes as CSS custom properties', () => {
    expect(css).toContain("@import 'tailwindcss'");
    expect(css).toMatch(/@custom-variant dark/);
    for (const token of ['--scm-surface:', '--scm-on-surface:', '--scm-primary:', '--scm-border:']) {
      // Declared once per theme (light defaults + .theme-dark override).
      expect(css.split(token).length - 1).toBeGreaterThanOrEqual(2);
    }
  });

  it('uses the Google Chrome palette anchors in both themes', () => {
    expect(css).toContain('--scm-surface: #ffffff'); // light surface
    expect(css).toContain('--scm-surface: #1e1f20'); // dark surface
    expect(css).toContain('--scm-primary: #0b57d0'); // light Google Blue
    expect(css).toContain('--scm-primary: #a8c7fa'); // dark accent
    expect(css).toContain('--scm-border: #dadce0'); // light hairline
    expect(css).toContain('--scm-border: #444746'); // dark hairline
  });

  it('maps semantic tokens onto Tailwind utility names', () => {
    expect(css).toMatch(/@theme inline/);
    expect(css).toContain('--color-surface: var(--scm-surface)');
    expect(css).toContain('--color-on-surface: var(--scm-on-surface)');
    expect(css).toContain('--color-hairline: var(--scm-border)');
  });
});

describe('build tooling', () => {
  it('declares the required npm scripts', () => {
    const pkg = JSON.parse(read('package.json')) as { name: string; scripts: Record<string, string> };
    expect(pkg.name).toBe('solveran-cookie-manager');
    expect(pkg.scripts.build).toContain('vite build');
    expect(pkg.scripts.test).toContain('vitest run');
    expect(pkg.scripts.icons).toContain('generate-icons');
  });
});
