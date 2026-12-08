/**
 * QA audit of the cookie core engine (src/services/cookieService.ts,
 * src/services/tabContext.ts) against the Chromium-faithful mock.
 *
 * Every test below PASSES and documents CURRENT engine behavior. Each
 * describe block names the defect the engine USED to have (file + line in
 * the pre-hardening source); the assertions pin the FIXED behavior, so a
 * regression re-introducing the old semantics turns these red.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import {
  cookieRequestUrl,
  cookieToScmCookie,
  deleteCookie,
  deleteAllForDomain,
  jsonValuePreview,
  listCookiesForTab,
  saveCookie,
  UndoBuffer,
  validateCookieDraft,
} from '../../src/services/cookieService';
import { getActiveTabContext, resolveTabUrl } from '../../src/services/tabContext';
import type { CookieDraft, ScmCookie } from '../../src/services/types';
import { installChromeMock } from '../mocks/chrome';

const HTTPS_CTX = resolveTabUrl('https://example.com/');
const NOW_MS = 1_000_000_000_000;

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

beforeEach(() => {
  installChromeMock({ activeTabUrl: 'https://example.com/' });
});

describe('path validation (was DEFECT 1: draft paths were concatenated raw into the request URL)', () => {
  it('a path without a leading slash is a validation error and saveCookie refuses it', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });

    // The old engine accepted 'foo' and built 'http://example.comfoo' — a
    // cookie under a fabricated host the tab could never see. Path shapes
    // that would orphan a cookie are now rejected up front.
    const validation = validateCookieDraft(draft({ name: 'k', path: 'foo' }), HTTPS_CTX);
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(' ')).toMatch(/must start with "/);

    const result = await saveCookie(draft({ name: 'k', value: 'v', path: 'foo' }), HTTPS_CTX);
    expect(result.success).toBe(false);
    expect([...handle.state.jar.values()]).toHaveLength(0); // nothing fabricated
  });

  it('a path with whitespace, "?" or "#" is a validation error (the cookie could never be re-read)', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });

    const spaced = validateCookieDraft(draft({ name: 'orphan', path: '/a b' }), HTTPS_CTX);
    expect(spaced.ok).toBe(false);
    expect(spaced.errors.join(' ')).toMatch(/must not contain whitespace/);

    const queried = validateCookieDraft(draft({ name: 'orphan', path: '/a?b' }), HTTPS_CTX);
    expect(queried.ok).toBe(false);
    expect(queried.errors.join(' ')).toMatch(/must not contain "\?" or "#"/);

    const hashed = validateCookieDraft(draft({ name: 'orphan', path: '/a#b' }), HTTPS_CTX);
    expect(hashed.ok).toBe(false);

    for (const path of ['/a b', '/a?b', '/a#b']) {
      const result = await saveCookie(draft({ name: 'orphan', value: 'v', path }), HTTPS_CTX);
      expect(result.success).toBe(false);
    }
    expect([...handle.state.jar.values()]).toHaveLength(0);
  });

  it('cookieRequestUrl canonicalizes paths through the URL parser ("/a b" → "/a%20b")', () => {
    // For paths that ARE legal-but-odd (percent-encodable), the derived URL is
    // canonicalized so it path-matches the stored cookie exactly.
    expect(cookieRequestUrl({ domain: 'example.com', path: '/a%20b', secure: false })).toBe(
      'http://example.com/a%20b',
    );
    expect(cookieRequestUrl({ domain: 'example.com', path: '', secure: false })).toBe(
      'http://example.com/',
    );
    expect(cookieRequestUrl({ domain: 'example.com', path: '/a/../b', secure: false })).toBe(
      'http://example.com/b',
    );
  });

  it('stores dot-segment and non-ASCII paths in canonical form so the cookie stays reachable', async () => {
    // The stored path must equal the canonicalized request-URL path — a raw
    // '/a/../b' or '/café' path would never path-match its own URL and the
    // cookie would be invisible to every engine operation. Reachability is
    // proven by reading the cookie back through its own request URL, then
    // deleting it through the engine.
    const dotSegment = await saveCookie(draft({ name: 'orphan', path: '/a/../b' }), HTTPS_CTX);
    expect(dotSegment.success).toBe(true);
    if (!dotSegment.success) return;
    expect(dotSegment.data.path).toBe('/b');
    const dotRead = await chrome.cookies.getAll({
      url: cookieRequestUrl(dotSegment.data),
      name: 'orphan',
    });
    expect(dotRead).toHaveLength(1);
    expect(await deleteCookie(dotSegment.data)).toMatchObject({
      success: true,
      data: { removed: true },
    });

    const unicode = await saveCookie(draft({ name: 'cafe', path: '/café' }), HTTPS_CTX);
    expect(unicode.success).toBe(true);
    if (!unicode.success) return;
    expect(unicode.data.path).toBe('/caf%C3%A9');
    const unicodeRead = await chrome.cookies.getAll({
      url: cookieRequestUrl(unicode.data),
      name: 'cafe',
    });
    expect(unicodeRead).toHaveLength(1);
    expect(await deleteCookie(unicode.data)).toMatchObject({
      success: true,
      data: { removed: true },
    });
  });
});

describe('cookie store preservation (was DEFECT 2: undo dropped storeId and wrote into store 0)', () => {
  it('restores an incognito-store (storeId "1") cookie back into store 1', async () => {
    const handle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      nowSeconds: NOW_MS / 1000,
    });
    handle.seedCookie({
      url: 'https://example.com/',
      domain: 'example.com',
      name: 'incognito',
      value: 'secret',
      expirationDate: NOW_MS / 1000 + 3600,
      storeId: '1',
    });

    // getAll without a storeId filter spans all stores the extension can see,
    // so the clear-all snapshot includes the incognito cookie...
    const listed = await listCookiesForTab(HTTPS_CTX);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    expect(listed.data.map((c) => c.storeId)).toEqual(['1']);

    const buffer = new UndoBuffer();
    buffer.pushSnapshot(listed.data, NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe.success).toBe(true);
    if (wipe.success) expect(wipe.data.removed).toBe(1);
    expect([...handle.state.jar.keys()]).toEqual([]); // gone from store '1'

    // ...and undo re-sets it WITH its storeId, so it lands back in store 1.
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });

    const keys = [...handle.state.jar.keys()];
    expect(keys).toEqual(['1|example.com|/|incognito']);
    expect(handle.state.jar.get('0|example.com|/|incognito')).toBeUndefined();
  });
});

describe('store-scoped deletion (was DEFECT 3: the existence pre-check ignored storeId, so removed:true could be a lie)', () => {
  it('reports removed:false when the target store has no such cookie (store 0 keeps its cookie)', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });
    // Plain (non-secure) cookie in the default store, so it matches the
    // http:// request URL the engine derives for a secure:false cookie.
    handle.seedCookie({ domain: 'example.com', name: 'a', value: '0' });

    // Caller targets store '1', where NO cookie with this name exists. The
    // pre-check is now store-scoped, so the unrelated same-name cookie in
    // store 0 no longer tricks it into "removed".
    const phantom: ScmCookie = {
      name: 'a',
      value: '',
      domain: 'example.com',
      path: '/',
      hostOnly: true,
      httpOnly: false,
      secure: false,
      session: true,
      sameSite: 'lax',
      storeId: '1',
    };
    const result = await deleteCookie(phantom);
    expect(result).toMatchObject({ success: true, data: { removed: false } });

    // Store '0' still holds the real cookie, untouched.
    expect([...handle.state.jar.keys()]).toEqual(['0|example.com|/|a']);
  });

  it('still deletes the real cookie when caller and cookie share the same store', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });
    const seeded = handle.seedCookie({ domain: 'example.com', name: 'a', value: '0', storeId: '0' });
    const result = await deleteCookie(cookieToScmCookie(seeded));
    expect(result).toMatchObject({ success: true, data: { removed: true } });
    expect([...handle.state.jar.keys()]).toEqual([]);
  });
});

describe('fresh save results (was DEFECT 4: the re-read could return a stale same-name cookie)', () => {
  it('returns the just-saved domain cookie even when an older host-only cookie exists', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });
    // Existing plain host-only cookie 'session' at path '/' (created first),
    // visible at the same http:// URL the engine will derive for the new one.
    handle.seedCookie({ domain: 'example.com', name: 'session', value: 'old' });

    // Save a DOMAIN cookie with the same name and path.
    const result = await saveCookie(
      draft({ name: 'session', value: 'new', hostOnly: false, domain: 'example.com' }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;

    // set() resolves with exactly the cookie that was stored — the result is
    // what the user typed, not an older same-name row of the jar.
    expect(result.data).toMatchObject({ value: 'new', domain: '.example.com', hostOnly: false });

    // The jar holds both cookies: the old host-only one and the new domain one.
    const jar = [...handle.state.jar.values()];
    expect(jar.map((c) => c.value).sort()).toEqual(['new', 'old']);
  });
});

describe('IDN domain normalization (was DEFECT 5: user-typed unicode domains were never punycoded)', () => {
  it('punycodes a unicode draft domain and saves the domain cookie cleanly', async () => {
    const idnCtx = resolveTabUrl('https://xn--mnchen-3ya.de/'); // münchen.de
    expect(idnCtx).toMatchObject({ kind: 'ok', domain: 'xn--mnchen-3ya.de' });

    // The unrelated-domain comparison runs on the PUNYCODED target, so the
    // unicode spelling of the site itself produces no warning at all.
    const validation = validateCookieDraft(
      draft({ name: 'wide', value: 'v', hostOnly: false, domain: 'münchen.de' }),
      idnCtx,
    );
    expect(validation.ok).toBe(true);
    expect(validation.warnings).toHaveLength(0);

    const result = await saveCookie(
      draft({ name: 'wide', value: 'v', hostOnly: false, domain: 'münchen.de' }),
      idnCtx,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.domain).toBe('.xn--mnchen-3ya.de');
  });

  it('rejects an unparseable draft domain with a validation error instead of a raw chrome error', async () => {
    const validation = validateCookieDraft(
      draft({ name: 'wide', value: 'v', hostOnly: false, domain: 'not a domain' }),
      HTTPS_CTX,
    );
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(' ')).toMatch(/Domain is not a valid hostname/);
  });
});

describe('active-tab focus scoping (was DEFECT 6: query({active:true}) spans all windows and tabs[0] is arbitrary)', () => {
  it('classifies a background window\'s tab when several windows have active tabs (the mock ignores lastFocusedWindow)', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('https://first.example/', { windowId: 1, active: true });
    handle.addTab('https://second.example/', { windowId: 2, active: true });

    // The API genuinely returns one active tab per window...
    const tabs = await chrome.tabs.query({ active: true });
    expect(tabs.map((t) => t.url).sort()).toEqual(['https://first.example/', 'https://second.example/']);

    // The engine now asks for {active: true, lastFocusedWindow: true} first
    // (correct in real Chrome) and falls back to {active: true}. This mock
    // ignores lastFocusedWindow, so both windows answer the first query and
    // tabs[0] still decides — pinned here as a mock limitation, not an
    // engine bug.
    const ctx = await getActiveTabContext();
    expect(ctx.kind).toBe('ok');
    if (ctx.kind === 'ok') expect(ctx.domain).toBe('first.example');
  });
});

describe('jsonValuePreview scalar policy (was a nit: bare JSON scalars were pretty-printed as "documents")', () => {
  it('returns null for bare scalars — numbers, null, strings, booleans', () => {
    expect(jsonValuePreview('123')).toBeNull();
    expect(jsonValuePreview('null')).toBeNull();
    expect(jsonValuePreview('"str"')).toBeNull();
    expect(jsonValuePreview('true')).toBeNull();
    expect(jsonValuePreview('42')).toBeNull();
  });

  it('still previews objects and arrays with 2-space indentation', () => {
    expect(jsonValuePreview('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(jsonValuePreview('[1,2]')).toBe('[\n  1,\n  2\n]');
  });
});
