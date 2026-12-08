import type { ScmCookie, TabContext } from '../services/types';

/**
 * Popup state: a tiny observable store. The whole popup re-renders from this
 * snapshot — at popup scale (≤ ~200 rows) a full re-render is simpler and
 * more testable than incremental DOM patching.
 */

export interface PopupState {
  /** Active-tab classification; null until the first load resolves. */
  ctx: TabContext | null;
  /** False until the first cookie listing settles — prevents empty-state flashes. */
  loaded: boolean;
  cookies: ScmCookie[];
  /** Search filter — matches name, value, or domain (case-insensitive). */
  query: string;
  /** Identity key of the expanded cookie row ('' = none expanded). */
  expandedKey: string;
  /** Identity key of the cookie being created ('' = none). */
  creating: boolean;
  /** True while the active site's domain lock is engaged. */
  lockedForSite: boolean;
}

export function cookieKey(cookie: Pick<ScmCookie, 'domain' | 'path' | 'name' | 'storeId'>): string {
  return `${cookie.storeId}|${cookie.domain}|${cookie.path}|${cookie.name}`;
}

export function initialState(): PopupState {
  return {
    ctx: null,
    loaded: false,
    cookies: [],
    query: '',
    expandedKey: '',
    creating: false,
    lockedForSite: false,
  };
}

/** Case-insensitive search across name, value, and domain. */
export function filterCookies(cookies: ScmCookie[], query: string): ScmCookie[] {
  const q = query.trim().toLowerCase();
  if (q === '') return cookies;
  return cookies.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.value.toLowerCase().includes(q) ||
      c.domain.toLowerCase().includes(q),
  );
}

export class Store {
  private state: PopupState = initialState();
  private listeners = new Set<(state: PopupState) => void>();

  get(): PopupState {
    return this.state;
  }

  set(patch: Partial<PopupState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  subscribe(listener: (state: PopupState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
