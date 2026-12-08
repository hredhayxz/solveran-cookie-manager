import { describe, expect, it } from 'vitest';
import { ThemeManager, THEME_STORAGE_KEY, resolveDark } from '../../src/popup/theme';
import { installChromeMock } from '../mocks/chrome';
import { installMatchMediaStub, setSystemDark } from '../mocks/media';

const rootEl = document.documentElement;

beforeEach(() => {
  installMatchMediaStub(false);
  window.localStorage.clear();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

describe('ThemeManager', () => {
  it('resolves system mode against the OS preference', () => {
    expect(resolveDark('system', false)).toBe(false);
    expect(resolveDark('system', true)).toBe(true);
    expect(resolveDark('light', true)).toBe(false);
    expect(resolveDark('dark', false)).toBe(true);
  });

  it('applies the persisted mode from chrome.storage and mirrors it to localStorage', async () => {
    installChromeMock({ storageLocal: { [THEME_STORAGE_KEY]: 'dark' } });
    const theme = new ThemeManager();
    const mode = await theme.init();
    expect(mode).toBe('dark');
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('falls back to system mode when storage is empty', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    const mode = await theme.init();
    expect(mode).toBe('system');
    // OS preference is light (stub default) → light class.
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
  });

  it('ignores corrupt storage values', async () => {
    installChromeMock({ storageLocal: { [THEME_STORAGE_KEY]: 'neon' } });
    const theme = new ThemeManager();
    const mode = await theme.init();
    expect(mode).toBe('system');
    expect(rootEl.classList.contains('theme-light')).toBe(true);
  });

  it('setMode persists to chrome.storage and applies immediately', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init();
    await theme.setMode('dark');
    expect(theme.getMode()).toBe('dark');
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('live-syncs system mode when the OS preference flips', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init(); // system/light
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    setSystemDark(true);
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    // An explicit mode stops following the OS.
    await theme.setMode('light');
    setSystemDark(true);
    expect(rootEl.classList.contains('theme-light')).toBe(true);
  });

  it('notifies the subscriber on every applied change', async () => {
    installChromeMock();
    const seen: string[] = [];
    const theme = new ThemeManager();
    await theme.init((mode) => seen.push(mode));
    await theme.setMode('dark');
    expect(seen).toContain('system');
    expect(seen[seen.length - 1]).toBe('dark');
  });
});
