import { describe, expect, it } from 'vitest';
import {
  installChromeMock,
  uninstallChromeMock,
  type StorageChange,
} from '../mocks/chrome';

describe('chrome mock: cookies.set validation', () => {
  it('rejects missing, unparseable, and unsupported-scheme URLs', async () => {
    installChromeMock();
    await expect(
      chrome.cookies.set({ url: '', name: 'a', value: 'v' }),
    ).rejects.toThrow(/"url" is required/);
    await expect(
      chrome.cookies.set({ url: 'not a url at all', name: 'a', value: 'v' }),
    ).rejects.toThrow(/invalid URL/);
    await expect(
      chrome.cookies.set({ url: 'chrome://settings/', name: 'a', value: 'v' }),
    ).rejects.toThrow(/scheme/);
    await expect(
      chrome.cookies.set({ url: 'file:///tmp/x', name: 'a', value: 'v' }),
    ).rejects.toThrow(/scheme/);
    await expect(
      chrome.cookies.set({ url: 'moz-extension://abc/index.html', name: 'a', value: 'v' }),
    ).rejects.toThrow(/scheme/);
    await expect(
      chrome.cookies.set({ url: 'about:blank', name: 'a', value: 'v' }),
    ).rejects.toThrow(/scheme/);
  });

  it('rejects invalid sameSite and non-finite expirationDate values', async () => {
    installChromeMock();
    await expect(
      chrome.cookies.set({
        url: 'https://example.com/',
        name: 'a',
        value: 'v',
        sameSite: 'aggressive' as unknown as chrome.cookies.SameSiteStatus,
      }),
    ).rejects.toThrow(/sameSite/);
    await expect(
      chrome.cookies.set({
        url: 'https://example.com/',
        name: 'a',
        value: 'v',
        expirationDate: Number.NaN,
      }),
    ).rejects.toThrow(/expirationDate/);
    await expect(
      chrome.cookies.set({
        url: 'https://example.com/',
        name: 'a',
        value: 'v',
        expirationDate: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow(/expirationDate/);
  });

  it('enforces the __Host- prefix rules', async () => {
    installChromeMock();
    // Must be Secure.
    await expect(
      chrome.cookies.set({ url: 'http://example.com/', name: '__Host-a', value: 'v', path: '/' }),
    ).rejects.toThrow(/Secure/);
    // Must be set over a cryptographic URL even with an explicit Secure flag.
    await expect(
      chrome.cookies.set({
        url: 'http://example.com/',
        name: '__Host-a',
        value: 'v',
        path: '/',
        secure: true,
      }),
    ).rejects.toThrow(/cryptographic/);
    // Must have Path=/.
    await expect(
      chrome.cookies.set({
        url: 'https://example.com/',
        name: '__Host-a',
        value: 'v',
        path: '/app',
        secure: true,
      }),
    ).rejects.toThrow(/Path=\//);
    // Must not specify a Domain.
    await expect(
      chrome.cookies.set({
        url: 'https://example.com/',
        name: '__Host-a',
        value: 'v',
        path: '/',
        secure: true,
        domain: 'example.com',
      }),
    ).rejects.toThrow(/Domain/);
    // Valid __Host- cookie succeeds and lands host-only + secure at '/'.
    const cookie = await chrome.cookies.set({
      url: 'https://example.com/',
      name: '__Host-a',
      value: 'v',
      path: '/',
      secure: true,
    });
    expect(cookie).toMatchObject({ hostOnly: true, secure: true, path: '/', domain: 'example.com' });
  });

  it('accepts a __Host- cookie whose Path=/ comes from the URL default path', async () => {
    installChromeMock();
    const cookie = await chrome.cookies.set({
      url: 'https://example.com/',
      name: '__Host-a',
      value: 'v',
      secure: true,
    });
    expect(cookie).toMatchObject({ hostOnly: true, secure: true, path: '/' });
  });

  it('enforces the __Secure- prefix rule', async () => {
    installChromeMock();
    await expect(
      chrome.cookies.set({ url: 'http://example.com/', name: '__Secure-a', value: 'v' }),
    ).rejects.toThrow(/__Secure-/);
    await expect(
      chrome.cookies.set({ url: 'https://example.com/', name: '__Secure-a', value: 'v' }),
    ).rejects.toThrow(/__Secure-/);
    await expect(
      chrome.cookies.set({ url: 'https://example.com/', name: '__Secure-a', value: 'v', secure: true }),
    ).resolves.toMatchObject({ secure: true });
  });

  it("defaults secure to false even on https URLs (Chrome's value_or(false))", async () => {
    installChromeMock();
    const cookie = await chrome.cookies.set({ url: 'https://example.com/', name: 'a', value: 'v' });
    expect(cookie?.secure).toBe(false);
    expect(await chrome.cookies.getAll({ url: 'http://example.com/' })).toHaveLength(1);
  });

  it('rejects a cookie domain that does not match the URL host', async () => {
    installChromeMock();
    await expect(
      chrome.cookies.set({
        url: 'https://api.example.com/',
        name: 'a',
        value: 'v',
        domain: 'other.com',
      }),
    ).rejects.toThrow(/does not match/);
  });

  it('derives the default path from the URL directory', async () => {
    installChromeMock();
    const deep = await chrome.cookies.set({ url: 'https://example.com/a/b', name: 'a', value: 'v' });
    expect(deep?.path).toBe('/a/');
    const rootish = await chrome.cookies.set({ url: 'https://example.com/index.html', name: 'b', value: 'v' });
    expect(rootish?.path).toBe('/');
  });
});

describe('chrome mock: cookie matching semantics', () => {
  it('round-trips set/get/remove for a host-only cookie', async () => {
    installChromeMock();
    const created = await chrome.cookies.set({
      url: 'https://example.com/',
      name: 'session',
      value: 'abc',
    });
    expect(created?.hostOnly).toBe(true);
    const got = await chrome.cookies.get({ url: 'https://example.com/', name: 'session' });
    expect(got?.value).toBe('abc');
    const removed = await chrome.cookies.remove({ url: 'https://example.com/', name: 'session' });
    expect(removed).toMatchObject({ name: 'session', url: 'https://example.com/' });
    expect(await chrome.cookies.get({ url: 'https://example.com/', name: 'session' })).toBeNull();
    // Chrome resolves remove() with details even when nothing matched.
    expect(await chrome.cookies.remove({ url: 'https://example.com/', name: 'session' })).toMatchObject({
      name: 'session',
    });
  });

  it('domain cookies match subdomains; host-only cookies do not', async () => {
    installChromeMock({
      cookies: [
        { domain: '.example.com', name: 'domainCookie', value: '1' },
        { domain: 'example.com', name: 'hostCookie', value: '1' },
      ],
    });
    const sub = await chrome.cookies.getAll({ url: 'https://api.example.com/' });
    expect(sub.map((c) => c.name)).toEqual(['domainCookie']);
    const apex = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(apex.map((c) => c.name).sort()).toEqual(['domainCookie', 'hostCookie']);
  });

  it('hides secure cookies from plain-HTTP URLs', async () => {
    installChromeMock({
      cookies: [
        { domain: 'example.com', name: 'sec', value: '1', secure: true },
        { domain: 'example.com', name: 'plain', value: '1' },
      ],
    });
    const http = await chrome.cookies.getAll({ url: 'http://example.com/' });
    expect(http.map((c) => c.name)).toEqual(['plain']);
    const https = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(https.map((c) => c.name).sort()).toEqual(['plain', 'sec']);
  });

  it('matches cookie paths at path boundaries only', async () => {
    installChromeMock({
      cookies: [{ domain: 'example.com', name: 'a', value: '1', path: '/a' }],
    });
    const nested = await chrome.cookies.getAll({ url: 'https://example.com/a/b' });
    expect(nested.map((c) => c.name)).toEqual(['a']);
    const sibling = await chrome.cookies.getAll({ url: 'https://example.com/abc' });
    expect(sibling).toEqual([]);
  });

  it('excludes expired cookies and keeps session cookies live', async () => {
    const handle = installChromeMock({ nowSeconds: 1_000_000 });
    handle.seedCookie({
      domain: 'example.com',
      name: 'stale',
      value: '1',
      expirationDate: 999_999,
    });
    handle.seedCookie({ domain: 'example.com', name: 'fresh', value: '1', expirationDate: 1_000_001 });
    handle.seedCookie({ domain: 'example.com', name: 'session', value: '1' });
    const cookies = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(cookies.map((c) => c.name).sort()).toEqual(['fresh', 'session']);
  });

  it('filters by domain suffix, name, secure, and session flags', async () => {
    installChromeMock({
      cookies: [
        { domain: '.example.com', name: 'a', value: '1' },
        { domain: 'api.example.com', name: 'b', value: '1', secure: true },
        { domain: 'other.com', name: 'a', value: '1' },
        { domain: '.example.com', name: 'c', value: '1', expirationDate: 9_999_999_999 },
      ],
    });
    const byDomain = await chrome.cookies.getAll({ domain: 'example.com' });
    expect(byDomain.map((c) => `${c.name}@${c.domain}`).sort()).toEqual([
      'a@.example.com',
      'b@api.example.com',
      'c@.example.com',
    ]);
    const byName = await chrome.cookies.getAll({ domain: 'example.com', name: 'a' });
    expect(byName.map((c) => `${c.name}@${c.domain}`)).toEqual(['a@.example.com']);
    const secure = await chrome.cookies.getAll({ domain: 'example.com', secure: true });
    expect(secure.map((c) => c.name)).toEqual(['b']);
    const session = await chrome.cookies.getAll({ domain: 'example.com', session: true });
    expect(session.map((c) => c.name).sort()).toEqual(['a', 'b']);
  });

  it('returns [] for restricted browser schemes instead of throwing', async () => {
    installChromeMock({ cookies: [{ domain: 'example.com', name: 'a', value: '1' }] });
    for (const url of ['chrome://settings/', 'about:blank', 'file:///tmp/x', 'edge://version/']) {
      expect(await chrome.cookies.getAll({ url })).toEqual([]);
    }
  });

  it('sorts most-specific path first', async () => {
    installChromeMock({
      cookies: [
        { domain: 'example.com', name: 'root', value: '1', path: '/' },
        { domain: 'example.com', name: 'deep', value: '1', path: '/a/b/' },
        { domain: 'example.com', name: 'mid', value: '1', path: '/a/' },
      ],
    });
    const cookies = await chrome.cookies.getAll({ url: 'https://example.com/a/b/page' });
    expect(cookies.map((c) => c.name)).toEqual(['deep', 'mid', 'root']);
  });

  it('tie-breaks equal-path cookies by creation time', async () => {
    const handle = installChromeMock();
    handle.seedCookie({ domain: 'example.com', name: 'first', value: '1', path: '/' });
    handle.seedCookie({ domain: 'example.com', name: 'second', value: '1', path: '/' });
    handle.seedCookie({ domain: 'example.com', name: 'third', value: '1', path: '/' });
    const cookies = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(cookies.map((c) => c.name)).toEqual(['first', 'second', 'third']);
  });

  it('matches secure cookies on wss reads and excludes them from ws reads', async () => {
    installChromeMock({
      cookies: [
        { domain: 'example.com', name: 'sec', value: '1', secure: true },
        { domain: 'example.com', name: 'plain', value: '1' },
      ],
    });
    const wss = await chrome.cookies.getAll({ url: 'wss://example.com/' });
    expect(wss.map((c) => c.name).sort()).toEqual(['plain', 'sec']);
    const ws = await chrome.cookies.getAll({ url: 'ws://example.com/' });
    expect(ws.map((c) => c.name)).toEqual(['plain']);
  });

  it('rejects invalid URLs on get/getAll instead of returning empty results', async () => {
    installChromeMock();
    await expect(chrome.cookies.getAll({ url: '::not-a-url::' })).rejects.toThrow(/Invalid url/);
    await expect(
      chrome.cookies.get({ url: '::not-a-url::', name: 'a' }),
    ).rejects.toThrow(/Invalid url/);
    await expect(
      chrome.cookies.get({ name: 'a' } as unknown as chrome.cookies.CookieDetails),
    ).rejects.toThrow(/Invalid url/);
  });
});

describe('chrome mock: storage.local', () => {
  it('implements get/set/clear merge semantics', async () => {
    installChromeMock();
    await chrome.storage.local.set({ a: 1, nested: { x: 1 } });
    await chrome.storage.local.set({ nested: { x: 2, y: 3 } }); // replaces whole key
    expect(await chrome.storage.local.get('a')).toEqual({ a: 1 });
    expect(await chrome.storage.local.get('missing')).toEqual({});
    expect(await chrome.storage.local.get(['a', 'missing'])).toEqual({ a: 1 });
    expect(await chrome.storage.local.get({ a: 'fallback', b: 'fallback' })).toEqual({
      a: 1,
      b: 'fallback',
    });
    expect(await chrome.storage.local.get(null)).toMatchObject({ a: 1, nested: { x: 2, y: 3 } });
    await chrome.storage.local.clear();
    expect(await chrome.storage.local.get(null)).toEqual({});
  });

  it('fires onChanged only when a value actually changes', async () => {
    installChromeMock();
    const received: Array<Record<string, StorageChange>> = [];
    chrome.storage.onChanged.addListener((changes) => received.push(changes));
    await chrome.storage.local.set({ k: 1 });
    await chrome.storage.local.set({ k: 1 }); // no-op
    await chrome.storage.local.set({ k: 2 });
    await chrome.storage.local.remove('k');
    await chrome.storage.local.remove('k'); // no-op
    expect(received).toHaveLength(3);
    expect(received[0]).toEqual({ k: { newValue: 1 } });
    expect(received[1]).toEqual({ k: { oldValue: 1, newValue: 2 } });
    expect(received[2]).toEqual({ k: { oldValue: 2 } });
  });

  it('returns fresh clones on every read (IPC semantics)', async () => {
    installChromeMock();
    await chrome.storage.local.set({ a: { x: 1 } });
    const first = await chrome.storage.local.get('a');
    (first['a'] as { x: number }).x = 99;
    const second = await chrome.storage.local.get('a');
    expect(second['a']).toEqual({ x: 1 });
  });

  it('compares values structurally: reordered keys do not fire onChanged', async () => {
    installChromeMock();
    const received: Array<Record<string, StorageChange>> = [];
    chrome.storage.onChanged.addListener((changes) => received.push(changes));
    await chrome.storage.local.set({ a: { x: 1, y: 2 } });
    await chrome.storage.local.set({ a: { y: 2, x: 1 } });
    expect(received).toHaveLength(1);
  });

  it('reports the storage area name and removes listeners', async () => {
    installChromeMock();
    const listener = (changes: Record<string, StorageChange>, areaName: string): void => {
      expect(areaName).toBe('local');
      expect(changes).toEqual({ k: { newValue: true } });
    };
    chrome.storage.onChanged.addListener(listener);
    expect(chrome.storage.onChanged.hasListener(listener)).toBe(true);
    await chrome.storage.local.set({ k: true });
    chrome.storage.onChanged.removeListener(listener);
    expect(chrome.storage.onChanged.hasListener(listener)).toBe(false);
    await chrome.storage.local.set({ k: false }); // no listener left to fire
  });
});

describe('chrome mock: tabs & runtime', () => {
  it('serves the seeded active tab and additional tabs', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.setActiveTab('https://foo.dev/');
    handle.addTab('https://bar.dev/');
    const active = await chrome.tabs.query({ active: true });
    expect(active).toHaveLength(1);
    expect(active[0]?.url).toBe('https://foo.dev/');
    const all = await chrome.tabs.query({});
    expect(all).toHaveLength(2);
  });

  it('supports an empty tab list (no active tab state)', async () => {
    installChromeMock({ activeTabUrl: null });
    expect(await chrome.tabs.query({ active: true })).toEqual([]);
  });

  it('returns one active tab per window ("active in their window")', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.setActiveTab('https://one.dev/');
    handle.addTab('https://two.dev/', { windowId: 2, active: true });
    handle.addTab('https://three.dev/', { windowId: 2 });
    const active = await chrome.tabs.query({ active: true });
    expect(active).toHaveLength(2);
    expect(active.map((t) => t.url).sort()).toEqual(['https://one.dev/', 'https://two.dev/']);
    const windowTwo = await chrome.tabs.query({ active: true, windowId: 2 });
    expect(windowTwo.map((t) => t.url)).toEqual(['https://two.dev/']);
  });

  it('exposes runtime.getManifest with the product identity', async () => {
    installChromeMock();
    expect(chrome.runtime.getManifest().name).toBe('Solveran Cookie Manager');
    expect(chrome.runtime.id).toBeTruthy();
  });
});

describe('chrome mock: lifecycle', () => {
  it('uninstall restores the previous install exactly (stack semantics)', async () => {
    const first = installChromeMock();
    first.seedCookie({ domain: 'example.com', name: 'a', value: '1' });
    const second = installChromeMock();
    expect(second.state.jar.size).toBe(0); // fresh state on reinstall
    second.uninstall();
    // The outer mock is fully functional again — jar, storage, and chrome ref.
    const restored = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(restored.map((c) => c.name)).toEqual(['a']);
    await chrome.storage.local.set({ k: 'v' });
    expect(await chrome.storage.local.get('k')).toEqual({ k: 'v' });
    uninstallChromeMock();
    expect((globalThis as { chrome?: unknown }).chrome).toBeUndefined();
  });
});
