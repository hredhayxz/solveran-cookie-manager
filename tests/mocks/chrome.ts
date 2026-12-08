/**
 * In-memory mock of the chrome.* APIs used by Solveran Cookie Manager —
 * cookies, storage.local, tabs, runtime — with promise-style calls (the
 * MV3 baseline our source code targets) and Chrome-faithful cookie
 * semantics, cross-checked against Chromium's cookies API behavior:
 *
 *  - domain cookies (".example.com") vs host-only cookies ("example.com")
 *  - `secure` defaults to false exactly like Chrome's value_or(false), and
 *    secure cookies are only visible to cryptographic URLs (https/wss)
 *  - path-boundary matching ("/a" matches "/a/b" but not "/abc")
 *  - expired cookies excluded from reads
 *  - __Host- / __Secure- prefix validation requiring a cryptographic URL,
 *    the Secure flag, Path=/ (incl. derived default paths) and no Domain
 *  - default-path derivation from the URL ("/a/b" -> "/a/")
 *  - deterministic sort: most-specific path, then creation time (Chrome's
 *    canonical order), then a code-point name tiebreak
 *  - remove() always resolves with the removed cookie's details (Chrome
 *    never resolves remove with null, even for nonexistent cookies)
 *  - invalid URLs are rejected with "Invalid url: …" instead of returning []
 *  - storage values are structured clones on every read (IPC semantics) and
 *    change notifications use structural value equality
 *
 * installChromeMock() replaces the global `chrome` object; uninstallChromeMock()
 * removes the most recent install and restores the previous state exactly
 * (nested installs behave like a stack). tests/setup.ts installs a fresh
 * mock for every test.
 */

export const DEFAULT_STORE_ID = '0';

const SUPPORTED_SET_SCHEMES = new Set(['http', 'https']);
const SUPPORTED_READ_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);
const VALID_SAME_SITE = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);

/**
 * Mock-only bookkeeping field (creation order) attached to cookie objects.
 * Real chrome.cookies.Cookie has no such field; it exists purely so the
 * mock can reproduce Chrome's "longest path, then earliest creation time"
 * sort order deterministically.
 */
export type MockCookie = chrome.cookies.Cookie & { creationTime?: number };

export interface MockEvent<T extends (...args: never[]) => void> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
  hasListener(listener: T): boolean;
}

function createMockEvent<T extends (...args: never[]) => void>(): MockEvent<T> {
  const listeners = new Set<T>();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    hasListener: (listener) => listeners.has(listener),
  };
}

export interface FakeTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
  windowId: number;
}

export interface SeedCookieOptions {
  /** If given, derives host-only/secure/path defaults from this URL. */
  url?: string;
  /** ".example.com" → domain cookie; "example.com" → host-only cookie. */
  domain: string;
  name: string;
  value?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  /** Epoch seconds; omit for a session cookie. */
  expirationDate?: number;
  sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified';
  storeId?: string;
  hostOnly?: boolean;
}

export interface ChromeMockState {
  jar: Map<string, MockCookie>;
  storage: Map<string, unknown>;
  tabs: FakeTab[];
  nowSeconds: number;
}

export interface InstallChromeMockOptions {
  activeTabUrl?: string | null;
  nowSeconds?: number;
  cookies?: SeedCookieOptions[];
  storageLocal?: Record<string, unknown>;
}

export interface ChromeMockHandle {
  state: ChromeMockState;
  seedCookie(options: SeedCookieOptions): MockCookie;
  setActiveTab(url: string | null): void;
  addTab(url: string, options?: { windowId?: number; active?: boolean }): number;
  setNow(seconds: number): void;
  uninstall(): void;
}

export interface StorageChange {
  oldValue?: unknown;
  newValue?: unknown;
}

const storageChangeListeners = new Set<
  (changes: Record<string, StorageChange>, areaName: string) => void
>();

let state: ChromeMockState | null = null;
const installStack: ChromeMockHandle[] = [];
let nextTabId = 1;
let creationCounter = 0;

function requireState(): ChromeMockState {
  if (!state) throw new Error('chrome mock not installed — call installChromeMock() first');
  return state;
}

// ---------------------------------------------------------------- helpers

function cookieKey(cookie: Pick<chrome.cookies.Cookie, 'domain' | 'path' | 'name' | 'storeId'>): string {
  return `${cookie.storeId}|${cookie.domain}|${cookie.path}|${cookie.name}`;
}

function defaultPathFor(u: URL): string {
  const p = u.pathname;
  if (p === '' || p === '/') return '/';
  const idx = p.lastIndexOf('/');
  return idx <= 0 ? '/' : p.slice(0, idx + 1);
}

function pathMatches(cookiePath: string, urlPath: string): boolean {
  if (urlPath === cookiePath) return true;
  if (!urlPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || urlPath.charAt(cookiePath.length) === '/';
}

function cookieMatchesHost(cookie: chrome.cookies.Cookie, rawHost: string): boolean {
  // RFC 6265 §5.1.2: canonicalized host names drop a trailing dot.
  const host = rawHost.replace(/\.+$/, '').toLowerCase();
  const domain = cookie.domain.toLowerCase();
  const dottedDomain = domain.replace(/\.+$/, '');
  if (cookie.hostOnly) return host === dottedDomain;
  const bare = dottedDomain.replace(/^\./, '');
  return host === bare || host.endsWith(dottedDomain);
}

function cookieMatchesDomainFilter(cookieDomain: string, filterDomain: string): boolean {
  const filter = filterDomain.toLowerCase().replace(/^\./, '').replace(/\.+$/, '');
  const own = cookieDomain.toLowerCase().replace(/^\./, '').replace(/\.+$/, '');
  return own === filter || own.endsWith(`.${filter}`);
}

/** Chrome treats https/wss as cryptographic schemes for secure-cookie reads. */
function isCryptographic(scheme: string): boolean {
  return scheme === 'https' || scheme === 'wss';
}

function matchesUrl(cookie: chrome.cookies.Cookie, u: URL): boolean {
  const scheme = u.protocol.slice(0, -1);
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ws' && scheme !== 'wss') {
    return false;
  }
  if (!cookieMatchesHost(cookie, u.hostname.toLowerCase())) return false;
  if (cookie.secure && !isCryptographic(scheme)) return false;
  return pathMatches(cookie.path, u.pathname || '/');
}

function isLive(cookie: chrome.cookies.Cookie, now: number): boolean {
  if (cookie.session) return true;
  return cookie.expirationDate === undefined || cookie.expirationDate > now;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** Canonical form for structural value equality (key-order insensitive). */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      out[key] = canonicalize(source[key]);
    }
    return out;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
  } catch {
    return false;
  }
}

function structuredCloneSafe(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as unknown;
  }
}

// ------------------------------------------------------------------ state

function stampCreation(cookie: MockCookie): MockCookie {
  creationCounter += 1;
  cookie.creationTime = creationCounter;
  return cookie;
}

// ----------------------------------------------------------------- cookies

function setCookieImpl(details: chrome.cookies.SetDetails): Promise<chrome.cookies.Cookie> {
  const s = requireState();
  const fail = (message: string): Error =>
    new Error(`Failed to set cookie with url "${details.url}": ${message}`);

  if (!details.url) return Promise.reject(fail('"url" is required'));
  let u: URL;
  try {
    u = new URL(details.url);
  } catch {
    return Promise.reject(fail('invalid URL'));
  }
  const scheme = u.protocol.slice(0, -1);
  if (!SUPPORTED_SET_SCHEMES.has(scheme)) {
    return Promise.reject(fail(`cookies are not supported for the "${scheme}" scheme`));
  }
  if (details.sameSite !== undefined && !VALID_SAME_SITE.has(details.sameSite)) {
    return Promise.reject(fail(`invalid sameSite "${String(details.sameSite)}"`));
  }
  if (
    details.expirationDate !== undefined &&
    (typeof details.expirationDate !== 'number' || !Number.isFinite(details.expirationDate))
  ) {
    return Promise.reject(fail('expirationDate must be a finite number'));
  }

  // Chrome: details.secure.value_or(false) — the URL scheme does NOT imply it.
  const secure = details.secure ?? false;
  const urlIsCryptographic = isCryptographic(scheme);
  const name = details.name ?? '';
  const value = details.value ?? '';
  const effectivePath = details.path ?? defaultPathFor(u);

  // Chrome's cookie-prefix rules, enforced at set() time (IsCookiePrefixValid).
  // Prefixes match case-insensitively (base::CompareCase::INSENSITIVE_ASCII).
  const nameLower = name.toLowerCase();
  if (nameLower.startsWith('__host-')) {
    if (!urlIsCryptographic || !secure) {
      return Promise.reject(
        fail('__Host- cookies must be set over a cryptographic (https/wss) URL with the Secure flag'),
      );
    }
    if (effectivePath !== '/') {
      return Promise.reject(fail('__Host- cookies must have Path=/'));
    }
    if (details.domain !== undefined) {
      return Promise.reject(fail('__Host- cookies must not specify a Domain'));
    }
  }
  if (nameLower.startsWith('__secure-') && (!urlIsCryptographic || !secure)) {
    return Promise.reject(
      fail('__Secure- cookies must be set over a cryptographic (https/wss) URL with the Secure flag'),
    );
  }

  // Domain resolution: explicit domain → domain cookie; otherwise host-only.
  // (Trailing dots canonicalize away per RFC 6265 §5.1.2.)
  const host = u.hostname.toLowerCase().replace(/\.+$/, '');
  let domain: string;
  let hostOnly: boolean;
  if (details.domain !== undefined) {
    const requested = details.domain.toLowerCase();
    const bare = requested.replace(/^\./, '');
    if (host !== bare && !host.endsWith(`.${bare}`)) {
      return Promise.reject(fail(`the cookie domain "${requested}" does not match the URL host`));
    }
    domain = `.${bare}`;
    hostOnly = false;
  } else {
    domain = host;
    hostOnly = true;
  }

  const cookie: MockCookie = {
    name,
    value,
    domain,
    path: effectivePath,
    secure,
    httpOnly: details.httpOnly ?? false,
    hostOnly,
    session: details.expirationDate === undefined,
    sameSite: details.sameSite ?? 'unspecified',
    storeId: details.storeId ?? DEFAULT_STORE_ID,
    ...(details.expirationDate !== undefined
      ? { expirationDate: details.expirationDate }
      : {}),
  };
  s.jar.set(cookieKey(cookie), stampCreation(cookie));
  return Promise.resolve(cookie);
}

function getAllImpl(details: chrome.cookies.GetAllDetails = {}): Promise<chrome.cookies.Cookie[]> {
  const s = requireState();
  let candidates = [...s.jar.values()].filter((c) => isLive(c, s.nowSeconds));

  if (details.storeId !== undefined) {
    candidates = candidates.filter((c) => c.storeId === details.storeId);
  }
  if (details.url !== undefined) {
    let u: URL;
    try {
      u = new URL(details.url);
    } catch {
      return Promise.reject(new Error(`Invalid url: "${details.url}".`));
    }
    if (!SUPPORTED_READ_SCHEMES.has(u.protocol.slice(0, -1))) return Promise.resolve([]);
    candidates = candidates.filter((c) => matchesUrl(c, u));
  }
  const domainFilter = details.domain;
  if (domainFilter !== undefined) {
    candidates = candidates.filter((c) => cookieMatchesDomainFilter(c.domain, domainFilter));
  }
  if (details.name !== undefined) {
    candidates = candidates.filter((c) => c.name === details.name);
  }
  if (details.path !== undefined) {
    candidates = candidates.filter((c) => c.path === details.path);
  }
  if (details.secure !== undefined) {
    candidates = candidates.filter((c) => c.secure === details.secure);
  }
  if (details.session !== undefined) {
    candidates = candidates.filter((c) => c.session === details.session);
  }

  // Chrome's canonical order: most-specific path first, then earliest
  // creation time; code-point name comparison as a deterministic tiebreak.
  candidates.sort((a, b) => {
    if (b.path.length !== a.path.length) return b.path.length - a.path.length;
    const ca = a.creationTime ?? 0;
    const cb = b.creationTime ?? 0;
    if (ca !== cb) return ca - cb;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return Promise.resolve(candidates);
}

function getImpl(details: chrome.cookies.CookieDetails): Promise<chrome.cookies.Cookie | null> {
  if (!details.url) {
    return Promise.reject(new Error(`Invalid url: "${String(details.url)}".`));
  }
  return getAllImpl({ url: details.url, name: details.name, storeId: details.storeId }).then(
    (cookies) => cookies[0] ?? null,
  );
}

function removeImpl(
  details: chrome.cookies.CookieDetails,
): Promise<chrome.cookies.CookieDetails> {
  const s = requireState();
  if (!details.url) {
    return Promise.reject(new Error(`Invalid url: "${String(details.url)}".`));
  }
  return getImpl({ url: details.url, name: details.name, storeId: details.storeId }).then(
    (cookie) => {
      if (cookie) {
        s.jar.delete(cookieKey(cookie));
      }
      // Chrome's remove() always responds with the details, even when no
      // cookie matched.
      return { name: details.name, url: details.url, storeId: cookie?.storeId ?? details.storeId ?? DEFAULT_STORE_ID };
    },
  );
}

// ---------------------------------------------------------------- storage

function fireStorageChanges(changes: Record<string, StorageChange>): void {
  if (Object.keys(changes).length === 0) return;
  for (const listener of storageChangeListeners) {
    listener(changes, 'local');
  }
}

function storageLocalImpl() {
  return {
    async get(
      keys?: string | string[] | Record<string, unknown> | null,
    ): Promise<Record<string, unknown>> {
      const store = requireState().storage;
      // Chrome hands results across an IPC boundary: every read returns
      // fresh clones, never references into the backing store.
      if (keys === undefined || keys === null) {
        return Object.fromEntries([...store].map(([k, v]) => [k, structuredCloneSafe(v)]));
      }
      if (typeof keys === 'string') {
        return store.has(keys) ? { [keys]: structuredCloneSafe(store.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (store.has(k)) out[k] = structuredCloneSafe(store.get(k));
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, fallback] of Object.entries(keys)) {
        out[k] = store.has(k) ? structuredCloneSafe(store.get(k)) : fallback;
      }
      return out;
    },

    async set(items: Record<string, unknown>): Promise<void> {
      const store = requireState().storage;
      const changes: Record<string, StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        const oldValue = store.has(k) ? store.get(k) : undefined;
        if (!valuesEqual(oldValue, v)) {
          changes[k] = { oldValue: structuredCloneSafe(oldValue), newValue: structuredCloneSafe(v) };
          store.set(k, structuredCloneSafe(v));
        }
      }
      fireStorageChanges(changes);
    },

    async remove(keys: string | string[]): Promise<void> {
      const store = requireState().storage;
      const names = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, StorageChange> = {};
      for (const k of names) {
        if (store.has(k)) {
          changes[k] = { oldValue: structuredCloneSafe(store.get(k)) };
          store.delete(k);
        }
      }
      fireStorageChanges(changes);
    },

    async clear(): Promise<void> {
      const store = requireState().storage;
      const changes: Record<string, StorageChange> = {};
      for (const [k, v] of store) {
        changes[k] = { oldValue: structuredCloneSafe(v) };
      }
      store.clear();
      fireStorageChanges(changes);
    },
  };
}

// ------------------------------------------------------------------- tabs

function tabsImpl() {
  return {
    async query(queryInfo: chrome.tabs.QueryInfo = {}): Promise<chrome.tabs.Tab[]> {
      const s = requireState();
      // `active` means "active in their window" — one per window, no slicing.
      return s.tabs
        .filter((t) => {
          if (queryInfo.active !== undefined && t.active !== queryInfo.active) return false;
          if (queryInfo.windowId !== undefined && t.windowId !== queryInfo.windowId) return false;
          if (queryInfo.url !== undefined) {
            const patterns = Array.isArray(queryInfo.url) ? queryInfo.url : [queryInfo.url];
            if (!patterns.some((p) => globToRegExp(p).test(t.url))) return false;
          }
          return true;
        })
        .map(
          (t) =>
            ({
              id: t.id,
              url: t.url,
              title: t.title,
              active: t.active,
              windowId: t.windowId,
              index: 0,
              pinned: false,
              highlighted: t.active,
              incognito: false,
            }) as chrome.tabs.Tab,
        );
    },
  };
}

// ---------------------------------------------------------------- runtime

function runtimeImpl() {
  return {
    id: 'solveran-cookie-manager-test',
    getManifest(): chrome.runtime.ManifestV3 {
      return {
        manifest_version: 3,
        name: 'Solveran Cookie Manager',
        version: '0.1.0',
      };
    },
    onInstalled: createMockEvent<(details: { reason: string }) => void>(),
  };
}

// --------------------------------------------------------------- install

export function installChromeMock(options: InstallChromeMockOptions = {}): ChromeMockHandle {
  // Nested installs behave like a stack: uninstalling restores exactly what
  // the outer layer saw (chrome reference, jar/storage state, listeners).
  const globalScope = globalThis as unknown as { chrome?: unknown };
  const previousChrome = globalScope.chrome;
  const previousState = state;
  const previousListeners = Array.from(storageChangeListeners);

  const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  state = {
    jar: new Map(),
    storage: new Map(Object.entries(options.storageLocal ?? {})),
    tabs: [],
    nowSeconds,
  };
  nextTabId = 1;

  const fakeChrome = {
    cookies: {
      set: setCookieImpl,
      get: getImpl,
      getAll: getAllImpl,
      remove: removeImpl,
    },
    storage: {
      local: storageLocalImpl(),
      onChanged: {
        addListener: (
          listener: (changes: Record<string, StorageChange>, areaName: string) => void,
        ) => storageChangeListeners.add(listener),
        removeListener: (
          listener: (changes: Record<string, StorageChange>, areaName: string) => void,
        ) => storageChangeListeners.delete(listener),
        hasListener: (
          listener: (changes: Record<string, StorageChange>, areaName: string) => void,
        ) => storageChangeListeners.has(listener),
      },
    },
    tabs: tabsImpl(),
    runtime: runtimeImpl(),
  };

  globalScope.chrome = fakeChrome;

  const handle: ChromeMockHandle = {
    state,
    seedCookie(options: SeedCookieOptions) {
      const s = requireState();
      let hostOnly = options.hostOnly;
      let domain = options.domain.toLowerCase();
      if (domain.startsWith('.')) {
        hostOnly = hostOnly ?? false;
      } else {
        hostOnly = hostOnly ?? true;
      }
      if (!hostOnly) domain = `.${domain.replace(/^\./, '')}`;
      if (hostOnly) domain = domain.replace(/^\./, '');
      let secure = options.secure ?? false;
      let path = options.path ?? '/';
      if (options.url !== undefined) {
        const u = new URL(options.url);
        secure = options.secure ?? u.protocol === 'https:';
        path = options.path ?? defaultPathFor(u);
        if (options.hostOnly === undefined && options.domain === undefined) {
          hostOnly = true;
          domain = u.hostname.toLowerCase();
        }
      }
      const cookie: MockCookie = {
        name: options.name,
        value: options.value ?? '',
        domain,
        path,
        secure,
        httpOnly: options.httpOnly ?? false,
        hostOnly,
        session: options.expirationDate === undefined,
        sameSite: options.sameSite ?? 'unspecified',
        storeId: options.storeId ?? DEFAULT_STORE_ID,
        ...(options.expirationDate !== undefined
          ? { expirationDate: options.expirationDate }
          : {}),
      };
      s.jar.set(cookieKey(cookie), stampCreation(cookie));
      return cookie;
    },
    setActiveTab(url: string | null) {
      const s = requireState();
      for (const t of s.tabs) t.active = false;
      if (url === null) return;
      const existing = s.tabs.find((t) => t.url === url);
      if (existing) {
        existing.active = true;
      } else {
        s.tabs.unshift({ id: nextTabId++, url, title: url, active: true, windowId: 1 });
      }
    },
    addTab(url: string, tabOptions: { windowId?: number; active?: boolean } = {}) {
      const s = requireState();
      const id = nextTabId++;
      s.tabs.push({
        id,
        url,
        title: url,
        active: tabOptions.active ?? false,
        windowId: tabOptions.windowId ?? 1,
      });
      return id;
    },
    setNow(seconds: number) {
      requireState().nowSeconds = seconds;
    },
    uninstall() {
      globalScope.chrome = previousChrome;
      state = previousState;
      storageChangeListeners.clear();
      for (const listener of previousListeners) storageChangeListeners.add(listener);
      const stackIndex = installStack.lastIndexOf(handle);
      if (stackIndex >= 0) installStack.splice(stackIndex, 1);
    },
  };
  installStack.push(handle);

  if (options.activeTabUrl !== undefined) {
    handle.setActiveTab(options.activeTabUrl);
  } else {
    handle.setActiveTab('https://example.com/');
  }
  if (options.cookies) {
    for (const seed of options.cookies) handle.seedCookie(seed);
  }
  return handle;
}

export function uninstallChromeMock(): void {
  // Pop every remaining install (stack semantics) so the global chrome object
  // returns to whatever existed before the first install (usually undefined).
  while (installStack.length > 0) {
    const handle = installStack[installStack.length - 1];
    handle?.uninstall(); // uninstall() removes itself from the stack
  }
}
