import { describe, expect, it } from 'vitest';
import { cookieKey, filterCookies, initialState, Store } from '../../src/popup/store';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { ScmCookie } from '../../src/services/types';

function cookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
  return {
    name: 'sid',
    value: 'abc',
    domain: 'example.com',
    path: '/',
    expirationDate: undefined,
    hostOnly: true,
    httpOnly: false,
    secure: false,
    session: true,
    sameSite: 'lax',
    storeId: '0',
    ...overrides,
  };
}

describe('Store', () => {
  it('starts from the initial state and notifies subscribers on set', () => {
    const store = new Store();
    expect(store.get()).toEqual(initialState());
    const states: string[] = [];
    store.subscribe((state) => states.push(state.query));
    store.set({ query: 'x' });
    store.set({ query: 'xy' });
    expect(states).toEqual(['x', 'xy']);
    expect(store.get().query).toBe('xy');
  });

  it('unsubscribe stops notifications and set patches preserve other fields', () => {
    const store = new Store();
    store.set({ ctx: resolveTabUrl('https://example.com/') });
    const off = store.subscribe(() => {
      throw new Error('should not fire');
    });
    off();
    store.set({ query: 'q' });
    expect(store.get().ctx?.kind).toBe('ok');
    expect(store.get().query).toBe('q');
  });
});

describe('cookieKey', () => {
  it('is identity-stable across store/domain/path/name', () => {
    const a = cookie({ domain: 'example.com', name: 'a', path: '/', storeId: '0' });
    expect(cookieKey(a)).toBe('0|example.com|/|a');
    expect(cookieKey(cookie({ ...a, value: 'changed' }))).toBe(cookieKey(a));
    expect(cookieKey(cookie({ ...a, domain: '.example.com' }))).not.toBe(cookieKey(a));
    expect(cookieKey(cookie({ ...a, storeId: '1' }))).not.toBe(cookieKey(a));
  });
});

describe('filterCookies', () => {
  const cookies = [
    cookie({ name: 'session_id', value: 'abc123', domain: 'example.com' }),
    cookie({ name: 'prefs', value: 'dark-mode', domain: 'api.example.com' }),
    cookie({ name: 'tracking', value: 'xyz', domain: 'other.net' }),
  ];

  it('returns everything for blank/whitespace queries', () => {
    expect(filterCookies(cookies, '')).toHaveLength(3);
    expect(filterCookies(cookies, '   ')).toHaveLength(3);
  });

  it('matches name, value, or domain case-insensitively', () => {
    expect(filterCookies(cookies, 'SESSION').map((c) => c.name)).toEqual(['session_id']);
    expect(filterCookies(cookies, 'dark-mode').map((c) => c.name)).toEqual(['prefs']);
    expect(filterCookies(cookies, 'OTHER.NET').map((c) => c.name)).toEqual(['tracking']);
    expect(filterCookies(cookies, 'EXAMPLE').map((c) => c.name)).toEqual(['session_id', 'prefs']);
  });

  it('returns [] when nothing matches', () => {
    expect(filterCookies(cookies, 'nope')).toEqual([]);
  });
});
