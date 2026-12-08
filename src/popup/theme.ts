/**
 * Theme manager: three modes (system / light / dark), persisted in
 * chrome.storage.local, with a synchronous localStorage cache that
 * themeBoot.js reads before first paint (zero flash).
 *
 * chrome.storage is the durable source of truth; localStorage is its
 * synchronous mirror for the pre-paint boot. `init()` re-applies the
 * persisted mode (chrome.storage wins over the boot-time localStorage read
 * if they ever diverge) and keeps system mode live-synced to the OS
 * preference via matchMedia.
 */

export type ThemeMode = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'scm.theme';
const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (THEME_MODES as readonly string[]).includes(value);
}

export function resolveDark(mode: ThemeMode, prefersDark: boolean): boolean {
  return mode === 'dark' || (mode === 'system' && prefersDark);
}

export class ThemeManager {
  private mode: ThemeMode = 'system';
  private media: MediaQueryList | null = null;
  private onModeChange: ((mode: ThemeMode) => void) | null = null;

  /**
   * Loads the persisted mode, applies it to <html>, mirrors it to
   * localStorage, and subscribes to OS preference changes for system mode.
   */
  async init(onModeChange?: (mode: ThemeMode) => void): Promise<ThemeMode> {
    this.onModeChange = onModeChange ?? null;
    let stored: unknown;
    try {
      const result = await chrome.storage.local.get(THEME_STORAGE_KEY);
      stored = result[THEME_STORAGE_KEY];
    } catch {
      stored = undefined; // fall back to the boot-time localStorage value
    }
    const mode: ThemeMode = isThemeMode(stored) ? stored : this.readLocalMode();
    this.apply(mode);
    this.watchSystemPreference();
    return mode;
  }

  getMode(): ThemeMode {
    return this.mode;
  }

  /** Applies the mode now (no persistence) — also used by tests. */
  apply(mode: ThemeMode): void {
    this.mode = mode;
    const root = document.documentElement;
    const dark = resolveDark(mode, this.systemPrefersDark());
    root.classList.remove('theme-light', 'theme-dark');
    root.classList.add(dark ? 'theme-dark' : 'theme-light');
    root.dataset.themeMode = mode;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, mode);
    } catch {
      /* storage may be unavailable; chrome.storage remains the truth */
    }
    this.onModeChange?.(mode);
  }

  /** Persists the mode and applies it. */
  async setMode(mode: ThemeMode): Promise<void> {
    this.apply(mode);
    try {
      await chrome.storage.local.set({ [THEME_STORAGE_KEY]: mode });
    } catch {
      /* keep the applied theme even if persistence fails */
    }
  }

  /** Re-applies the resolved theme when the OS preference flips. */
  private watchSystemPreference(): void {
    if (typeof window.matchMedia !== 'function') return;
    try {
      this.dispose();
      this.media = window.matchMedia('(prefers-color-scheme: dark)');
      this.media.addEventListener('change', this.onMediaChange);
    } catch {
      /* very old engines only have the deprecated addListener — fine to skip */
    }
  }

  /** Detaches the OS-preference listener so a disposed manager never repaints. */
  dispose(): void {
    try {
      this.media?.removeEventListener?.('change', this.onMediaChange);
    } catch {
      /* nothing to detach */
    }
    this.media = null;
  }

  private onMediaChange = (): void => {
    if (this.mode === 'system') {
      this.apply('system');
    }
  };

  private systemPrefersDark(): boolean {
    try {
      return (
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches
      );
    } catch {
      return false;
    }
  }

  private readLocalMode(): ThemeMode {
    try {
      const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      return isThemeMode(stored) ? stored : 'system';
    } catch {
      return 'system';
    }
  }
}
