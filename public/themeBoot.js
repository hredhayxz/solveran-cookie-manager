/**
 * Solveran Cookie Manager — zero-flash theme boot.
 *
 * Runs as a classic script in <head> BEFORE first paint (MV3 CSP forbids
 * inline scripts, so this ships as a packaged file). It reads the persisted
 * theme from localStorage synchronously — chrome.storage is async-only and
 * would paint the wrong color first — and applies the theme class to <html>.
 *
 * localStorage is the synchronous cache; the durable source of truth is
 * chrome.storage.local, which the popup keeps in sync on every change.
 */
(function () {
  'use strict';
  var THEME_KEY = 'scm.theme';
  var mode = 'system';
  try {
    var stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      mode = stored;
    }
  } catch (_err) {
    /* storage can throw in rare privacy modes; fall back to system */
  }
  var prefersDark = false;
  try {
    prefersDark =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch (_err) {
    /* treat as light */
  }
  var resolvedDark = mode === 'dark' || (mode === 'system' && prefersDark);
  var root = document.documentElement;
  root.classList.remove('theme-light', 'theme-dark');
  root.classList.add(resolvedDark ? 'theme-dark' : 'theme-light');
  root.dataset.themeMode = mode;
})();
