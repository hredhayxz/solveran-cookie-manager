/**
 * matchMedia stub for JSDOM (which does not implement it).
 *
 * Lets theme tests control the OS-level color-scheme preference that
 * `prefers-color-scheme` queries observe, and notifies listeners when the
 * preference flips (mirroring real OS theme changes).
 */

export type MediaQueryListener = (event: { matches: boolean; media: string }) => void;

let prefersDark = false;
const listeners = new Set<MediaQueryListener>();

export function installMatchMediaStub(initialDark = false): void {
  prefersDark = initialDark;
  const impl = (query: string): MediaQueryList => {
    const mql = {
      matches: evaluateQuery(query),
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: MediaQueryListener): void => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: MediaQueryListener): void => {
        listeners.delete(listener);
      },
      addListener: (listener: MediaQueryListener): void => {
        listeners.add(listener);
      },
      removeListener: (listener: MediaQueryListener): void => {
        listeners.delete(listener);
      },
      dispatchEvent: (): boolean => false,
    } as unknown as MediaQueryList;
    return mql;
  };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: impl,
  });
}

function evaluateQuery(query: string): boolean {
  if (query.includes('prefers-color-scheme: dark')) return prefersDark;
  if (query.includes('prefers-color-scheme: light')) return !prefersDark;
  return false;
}

/** Flips the fake OS preference and notifies listeners (live theme sync). */
export function setSystemDark(dark: boolean): void {
  prefersDark = dark;
  for (const listener of listeners) {
    listener({ matches: dark, media: '(prefers-color-scheme: dark)' });
  }
}

export function resetMatchMediaStub(): void {
  listeners.clear();
  prefersDark = false;
}
