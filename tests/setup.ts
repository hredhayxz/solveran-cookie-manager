import { afterEach } from 'vitest';
import { installMatchMediaStub, resetMatchMediaStub } from './mocks/media';
import { installChromeMock, uninstallChromeMock } from './mocks/chrome';

/**
 * Global test setup: every test file runs with a freshly installed chrome.*
 * mock, so any code touching chrome APIs never hits "chrome is undefined" —
 * installChromeMock() may be called again inside a test to reseed state.
 * DOM-specific stubs (matchMedia) apply only in browser-like environments.
 */

if (typeof window !== 'undefined') {
  installMatchMediaStub(false);
}

installChromeMock();

afterEach(() => {
  uninstallChromeMock();
  installChromeMock();
  if (typeof window !== 'undefined') {
    // Reset clears internal listeners; reinstalling also restores
    // window.matchMedia itself if a test replaced it with its own stub.
    resetMatchMediaStub();
    installMatchMediaStub(false);
    window.localStorage.clear();
    document.documentElement.className = '';
    delete document.documentElement.dataset.themeMode;
  }
});
