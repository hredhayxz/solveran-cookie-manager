import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  byteLength,
  cookieRequestUrl,
  cookieToScmCookie,
  decodeValuePreview,
  deleteAllForDomain,
  deleteCookie,
  jsonValuePreview,
  listCookiesForTab,
  saveCookie,
} from '../../src/services/cookieService';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { CookieDraft } from '../../src/services/types';
import { installChromeMock } from '../mocks/chrome';

const HTTPS_CTX = resolveTabUrl('https://example.com/');

function draft(overrides: Partial<CookieDraft> = {}): CookieDraft {
  return {
    name: 'test',
    value: 'v',
    domain: '',
    path: '/',
    expirationDate: null,
    session: true,
    hostOnly: true,
    httpOnly: false,
    secure: false,
    sameSite: 'lax',
    ...overrides,
  };
}

function futureSeconds(): number {
  return Math.floor(Date.now() / 1000) + 3600;
}

beforeEach(() => {
  installChromeMock({ activeTabUrl: 'https://example.com/' });
});

describe('cookieToScmCookie', () => {
  it('maps every attribute and drops mock-only bookkeeping fields', async () => {
    const handle = installChromeMock();
    const seeded = handle.seedCookie({
      url: 'https://example.com/',
      domain: 'example.com',
      name: 'a',
      value: '1',
      httpOnly: true,
      secure: true,
      expirationDate: 1_900_000_000,
      sameSite: 'strict',
    });
    const scm = cookieToScmCookie(seeded);
    expect(scm).toEqual({
      name: 'a',
      value: '1',
      domain: 'example.com',
      path: '/',
      expirationDate: 1_900_000_000,
      hostOnly: true,
      httpOnly: true,
      secure: true,
      session: false,
      sameSite: 'strict',
      storeId: '0',
    });
    expect('creationTime' in scm).toBe(false);
  });
});

describe('saveCookie', () => {
  it('creates a host-only session cookie and re-reads the stored result', async () => {
    const result = await saveCookie(draft({ name: 'session', value: 'abc' }), HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      name: 'session',
      value: 'abc',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
      session: true,
      secure: false,
      sameSite: 'lax',
    });
    const listed = await listCookiesForTab(HTTPS_CTX);
    expect(listed.success).toBe(true);
    if (listed.success) {
      expect(listed.data.map((c) => c.name)).toEqual(['session']);
    }
  });

  it('persists persistent cookies with expirationDate in seconds', async () => {
    const exp = futureSeconds();
    const result = await saveCookie(draft({ session: false, expirationDate: exp }), HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.session).toBe(false);
    expect(result.data.expirationDate).toBe(exp);
  });

  it('saves domain cookies with a leading dot and hosts them across subdomains', async () => {
    const result = await saveCookie(
      draft({ name: 'wide', value: '1', hostOnly: false, domain: 'example.com' }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.domain).toBe('.example.com');
    expect(result.data.hostOnly).toBe(false);
    const subCtx = resolveTabUrl('https://api.example.com/');
    const listed = await listCookiesForTab(subCtx);
    if (listed.success) {
      expect(listed.data.map((c) => c.name)).toEqual(['wide']);
    }
  });

  it('saves valid __Host- and __Secure- cookies', async () => {
    const host = await saveCookie(
      draft({ name: '__Host-a', value: 'v', secure: true, path: '/', hostOnly: true }),
      HTTPS_CTX,
    );
    expect(host.success).toBe(true);
    const secure = await saveCookie(
      draft({ name: '__Secure-a', value: 'v', secure: true, hostOnly: false, domain: 'example.com' }),
      HTTPS_CTX,
    );
    expect(secure.success).toBe(true);
    if (host.success) {
      expect(host.data).toMatchObject({ hostOnly: true, secure: true, path: '/' });
    }
  });

  it('overwrites an existing cookie on re-save (edit flow)', async () => {
    await saveCookie(draft({ name: 'session', value: 'v1' }), HTTPS_CTX);
    const second = await saveCookie(draft({ name: 'session', value: 'v2' }), HTTPS_CTX);
    expect(second.success).toBe(true);
    if (!second.success) return;
    expect(second.data.value).toBe('v2');
    const listed = await listCookiesForTab(HTTPS_CTX);
    if (listed.success) {
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0]?.value).toBe('v2');
    }
  });

  it('preserves httpOnly and sameSite through a save round-trip', async () => {
    const result = await saveCookie(
      draft({ httpOnly: true, sameSite: 'strict', session: false, expirationDate: futureSeconds() }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ httpOnly: true, sameSite: 'strict' });
  });

  it('rejects invalid drafts with the joined validation errors', async () => {
    const result = await saveCookie(draft({ name: '' }), HTTPS_CTX);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toContain('name is required');
  });

  it('rejects restricted contexts without touching the cookies API', async () => {
    const result = await saveCookie(draft(), resolveTabUrl('chrome://settings/'));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('chrome://') });
  });

  it('maps chrome API rejections to failed results (zero unhandled rejections)', async () => {
    vi.spyOn(chrome.cookies, 'set').mockRejectedValueOnce(new Error('boom'));
    const result = await saveCookie(draft(), HTTPS_CTX);
    expect(result).toMatchObject({ success: false, error: 'boom' });
  });

  it('keeps working after a failed call (spy was a one-shot)', async () => {
    vi.spyOn(chrome.cookies, 'set').mockRejectedValueOnce(new Error('boom'));
    await saveCookie(draft(), HTTPS_CTX);
    const retry = await saveCookie(draft({ name: 'retry' }), HTTPS_CTX);
    expect(retry.success).toBe(true);
  });
});

describe('listCookiesForTab', () => {
  it('sorts deterministically by name, then domain, then path', async () => {
    const handle = installChromeMock();
    // URL /app/page matches cookies at path '/' and '/app/' on the tab's host
    // (plus domain cookies of parent domains); other hosts are excluded.
    handle.seedCookie({ domain: 'example.com', name: 'c', value: '1' });
    handle.seedCookie({ domain: 'example.com', name: 'a', value: '1' });
    handle.seedCookie({ domain: '.example.com', name: 'a', value: '2' });
    handle.seedCookie({ domain: 'example.com', name: 'a', value: '4', path: '/app/' });
    handle.seedCookie({ domain: '.example.com', name: 'a', value: '5', path: '/app/' });
    const appCtx = resolveTabUrl('https://example.com/app/page');
    const listed = await listCookiesForTab(appCtx);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    const order = listed.data.map((c) => `${c.name}@${c.domain}${c.path}`);
    // Code-point order: '.' (0x2E) sorts before letters; '/' before '/app/'.
    expect(order).toEqual([
      'a@.example.com/',
      'a@.example.com/app/',
      'a@example.com/',
      'a@example.com/app/',
      'c@example.com/',
    ]);
  });

  it('shares one jar across localhost ports (cookies are host-scoped, not port-scoped)', async () => {
    const handle = installChromeMock({ activeTabUrl: 'http://localhost:3000/' });
    const ctx = resolveTabUrl('http://localhost:3000/');
    const result = await saveCookie(draft({ name: 'portable', value: '1' }), ctx);
    expect(result.success).toBe(true);
    const otherPort = resolveTabUrl('http://localhost:9999/');
    const listed = await listCookiesForTab(otherPort);
    if (listed.success) {
      expect(listed.data.map((c) => c.name)).toEqual(['portable']);
    }
    const raw = await chrome.cookies.getAll({ url: 'http://localhost:9999/' });
    expect(raw.map((c) => c.name)).toEqual(['portable']);
    void handle;
  });

  it('hides secure cookies from plain-HTTP pages', async () => {
    const handle = installChromeMock();
    handle.seedCookie({ domain: 'example.com', name: 'sec', value: '1', secure: true });
    handle.seedCookie({ domain: 'example.com', name: 'plain', value: '1' });
    const httpCtx = resolveTabUrl('http://example.com/');
    const listed = await listCookiesForTab(httpCtx);
    if (listed.success) {
      expect(listed.data.map((c) => c.name)).toEqual(['plain']);
    }
  });

  it('fails gracefully for restricted contexts', async () => {
    const result = await listCookiesForTab(resolveTabUrl('about:blank'));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('about:') });
  });

  it('maps getAll rejections to failed results', async () => {
    vi.spyOn(chrome.cookies, 'getAll').mockRejectedValueOnce(new Error('boom'));
    const result = await listCookiesForTab(HTTPS_CTX);
    expect(result).toMatchObject({ success: false, error: 'boom' });
  });
});

describe('deleteCookie', () => {
  it('deletes an existing cookie and confirms removal', async () => {
    const handle = installChromeMock();
    const seeded = handle.seedCookie({ domain: 'example.com', name: 'gone', value: '1' });
    const result = await deleteCookie(cookieToScmCookie(seeded));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.removed).toBe(true);
    const listed = await listCookiesForTab(HTTPS_CTX);
    if (listed.success) expect(listed.data).toHaveLength(0);
  });

  it('reports removed:false for cookies that were never there', async () => {
    const phantom: Parameters<typeof deleteCookie>[0] = {
      name: 'phantom',
      value: '',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
      httpOnly: false,
      secure: false,
      session: true,
      sameSite: 'lax',
      storeId: '0',
    };
    const result = await deleteCookie(phantom);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.removed).toBe(false);
  });

  it('maps remove rejections to failed results', async () => {
    const handle = installChromeMock();
    const seeded = handle.seedCookie({ domain: 'example.com', name: 'a', value: '1' });
    // Spy AFTER installing this test's mock (installChromeMock replaces the
    // global chrome object wholesale).
    vi.spyOn(chrome.cookies, 'remove').mockRejectedValueOnce(new Error('boom'));
    const result = await deleteCookie(cookieToScmCookie(seeded));
    expect(result).toMatchObject({ success: false, error: 'boom' });
  });
});

describe('deleteAllForDomain', () => {
  it('removes everything for the tab URL and returns the undo snapshot', async () => {
    const handle = installChromeMock();
    handle.seedCookie({ domain: 'example.com', name: 'a', value: '1' });
    handle.seedCookie({ domain: '.example.com', name: 'b', value: '2' });
    handle.seedCookie({ domain: 'other.com', name: 'z', value: '3' });
    const result = await deleteAllForDomain(HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.removed).toBe(2);
    expect(result.data.snapshot.map((c) => c.name).sort()).toEqual(['a', 'b']);
    const listed = await listCookiesForTab(HTTPS_CTX);
    if (listed.success) expect(listed.data).toHaveLength(0);
    // other.com untouched
    const raw = await chrome.cookies.getAll({ domain: 'other.com' });
    expect(raw).toHaveLength(1);
  });

  it('fails gracefully for restricted contexts', async () => {
    const result = await deleteAllForDomain(resolveTabUrl('file:///tmp/x'));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('file://') });
  });
});

describe('round-trip integrity', () => {
  it('save → list reproduces the same normalized attributes', async () => {
    const exp = futureSeconds();
    const saved = await saveCookie(
      draft({
        name: 'roundtrip',
        value: 'véry ünicode 🍪',
        session: false,
        expirationDate: exp,
        httpOnly: true,
        secure: true,
        sameSite: 'no_restriction',
        hostOnly: true,
      }),
      resolveTabUrl('https://example.com/'),
    );
    expect(saved.success).toBe(true);
    if (!saved.success) return;
    const listed = await listCookiesForTab(resolveTabUrl('https://example.com/'));
    if (!listed.success) {
      expect.unreachable('list failed');
      return;
    }
    const found = listed.data.find((c) => c.name === 'roundtrip');
    expect(found).toBeDefined();
    expect(found).toEqual(saved.data);
  });
});

describe('value utilities', () => {
  it('byteLength counts UTF-8 bytes, not code points', () => {
    expect(byteLength('abc')).toBe(3);
    expect(byteLength('é')).toBe(2); // U+00E9 → 2 bytes
    expect(byteLength('🍪')).toBe(4); // emoji → 4 bytes
    expect(byteLength('')).toBe(0);
  });

  it('decodeValuePreview decodes and returns null on malformed encoding', () => {
    expect(decodeValuePreview('a%20b')).toBe('a b');
    expect(decodeValuePreview('%E2%98%95')).toBe('☕');
    expect(decodeValuePreview('plain')).toBe('plain');
    expect(decodeValuePreview('%E0%A4%A')).toBeNull(); // truncated sequence
    expect(decodeValuePreview('100%')).toBeNull(); // bare % is malformed
  });

  it('jsonValuePreview pretty-prints JSON and returns null otherwise', () => {
    expect(jsonValuePreview('{"b":1,"a":2}')).toBe('{\n  "b": 1,\n  "a": 2\n}');
    expect(jsonValuePreview('[1,2,3]')).toBe('[\n  1,\n  2,\n  3\n]');
    expect(jsonValuePreview('not json {')).toBeNull();
    expect(jsonValuePreview('')).toBeNull();
  });
});

describe('cookieRequestUrl', () => {
  it('strips the domain dot and derives the scheme from secure', () => {
    expect(cookieRequestUrl({ domain: '.example.com', path: '/a/', secure: true })).toBe(
      'https://example.com/a/',
    );
    expect(cookieRequestUrl({ domain: 'example.com', path: '/', secure: false })).toBe(
      'http://example.com/',
    );
    expect(cookieRequestUrl({ domain: 'example.com', path: '', secure: false })).toBe(
      'http://example.com/',
    );
  });
});

describe('saveCookie-level enforcement (spec behaviors through the public API)', () => {
  it('auto-upgrades an un-fixed SameSite=None draft to Secure on save', async () => {
    // saveCookie must apply the fixes itself — the caller does not have to
    // pre-run applyAutoFixes for the Secure upgrade to happen.
    const result = await saveCookie(
      draft({ name: 'none', value: 'v', sameSite: 'no_restriction', secure: false }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.secure).toBe(true);
    expect(result.data.sameSite).toBe('no_restriction');
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'none' });
    expect(jar[0]?.secure).toBe(true);
  });

  it('blocks an invalid __Host- draft and leaves the jar untouched', async () => {
    const before = await chrome.cookies.getAll({ url: 'https://example.com/' });
    const result = await saveCookie(
      draft({ name: '__Host-bad', value: 'v', secure: false, path: '/app' }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(false);
    expect(result.success || result.error).toMatch(/__Host-/);
    const after = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(after).toHaveLength(before.length);
  });

  it('normalizes a millisecond expirationDate to seconds on save', async () => {
    const ms = Date.now() * 1000 + 3_600_000_000; // far beyond the seconds range
    const result = await saveCookie(
      draft({ name: 'persist', value: 'v', session: false, expirationDate: ms }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.session).toBe(false);
    expect(result.data.expirationDate).toBe(Math.round(ms / 1000));
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'persist' });
    expect(jar[0]?.expirationDate).toBe(Math.round(ms / 1000));
  });
});
