import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveTabContext, isLocalHost, resolveTabUrl } from '../../src/services/tabContext';
import {
  bareDomain,
  cookieRequestUrl,
  cookieToScmCookie,
  deleteCookie,
  listCookiesForTab,
  saveCookie,
} from '../../src/services/cookieService';
import type { CookieDraft } from '../../src/services/types';
import { installChromeMock } from '../mocks/chrome';

/**
 * Domain/protocol QA suite: hammers resolveTabUrl/getActiveTabContext and the
 * URL/domain derivation used by saveCookie/deleteCookie
 * (cookieRequestUrl/bareDomain) with hostile and exotic URL shapes.
 *
 * Facts below were cross-checked against Node's WHATWG URL implementation:
 *  - scheme and hostname are lowercased; default ports (80/443) are stripped
 *  - userinfo ("user:pass@") is stripped from hostname but KEPT in toString()
 *  - IPv6 serializes as bracketed lowercase compressed form ("[::1]")
 *  - a trailing dot is preserved for domain hosts ("example.com.") but the
 *    IPv4 parser strips it ("127.0.0.1." -> "127.0.0.1")
 *  - IDN labels are auto-punycoded ("пример.испытание" -> "xn--e1afmkfd.xn--80akhbyknj4f")
 */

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

/** Drains pending microtasks/timers so a swallowed rejection cannot hide as an unhandled one. */
async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  installChromeMock({ activeTabUrl: 'https://example.com/' });
});

// ---------------------------------------------------------------------
// resolveTabUrl: case and port normalization
// ---------------------------------------------------------------------

describe('resolveTabUrl: case and port normalization', () => {
  it('lowercases an uppercase scheme and host, normalizing the serialized URL', () => {
    const ctx = resolveTabUrl('HTTPS://EXAMPLE.COM');
    expect(ctx).toMatchObject({
      kind: 'ok',
      url: 'https://example.com/',
      domain: 'example.com',
      scheme: 'https',
      isLocal: false,
    });
  });

  it('keeps path case while lowercasing only scheme and host', () => {
    const ctx = resolveTabUrl('https://EXAMPLE.com/PaTh?Q=1');
    expect(ctx).toMatchObject({ kind: 'ok', url: 'https://example.com/PaTh?Q=1', domain: 'example.com' });
  });

  it('strips the default port 80 from http and 443 from https URLs', () => {
    expect(resolveTabUrl('HTTP://EXAMPLE.COM:80/')).toMatchObject({
      url: 'http://example.com/',
      domain: 'example.com',
    });
    expect(resolveTabUrl('https://example.com:443/')).toMatchObject({
      url: 'https://example.com/',
      domain: 'example.com',
    });
  });

  it('preserves non-default ports in the context URL (cookies stay host-scoped)', () => {
    const ctx = resolveTabUrl('https://example.com:8443/app');
    expect(ctx).toMatchObject({ kind: 'ok', url: 'https://example.com:8443/app', domain: 'example.com' });
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: trailing-dot hosts
// ---------------------------------------------------------------------

describe('resolveTabUrl: trailing-dot hosts', () => {
  it('canonicalizes the derived domain but keeps the serialized URL verbatim', () => {
    // WHATWG URL keeps the trailing dot in toString(); the engine strips it
    // from the domain (RFC 6265 §5.1.2) so both spellings share one scope.
    const ctx = resolveTabUrl('https://example.com./');
    expect(ctx).toMatchObject({ kind: 'ok', domain: 'example.com', url: 'https://example.com./' });
  });

  it('canonicalizes the loopback spelling to "localhost" — but the isLocal check misses the dotted form (documented gap)', () => {
    // The domain is stripped to "localhost", yet isLocalHost receives the raw
    // hostname ("localhost.") and its checks do not strip trailing dots, so
    // this context is internally inconsistent: domain "localhost", isLocal false.
    // Reported to the orchestrator — isLocalHost should strip trailing dots.
    expect(resolveTabUrl('https://localhost./')).toMatchObject({ kind: 'ok', isLocal: false, domain: 'localhost' });
  });

  it('shares one cookie scope between trailing-dot and canonical hosts', async () => {
    const handle = installChromeMock();
    // Cookie for the canonical host, seeded from a canonical-host tab.
    handle.seedCookie({ domain: 'example.com', name: 'canonical', value: '1' });

    const dotCtx = resolveTabUrl('https://example.com./');
    const listed = await listCookiesForTab(dotCtx);
    expect(listed.success).toBe(true);
    if (listed.success) {
      // Canonicalized hosts share one jar (RFC 6265 §5.1.2, like Chromium).
      expect(listed.data.map((c) => c.name)).toEqual(['canonical']);
    }
  });

  it('round-trips a save through a trailing-dot tab into the canonical scope', async () => {
    const dotCtx = resolveTabUrl('https://example.com./');
    const result = await saveCookie(draft({ name: 'stranded' }), dotCtx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.domain).toBe('example.com');
    // Both spellings of the host see the same cookie.
    const canonical = await listCookiesForTab(resolveTabUrl('https://example.com/'));
    if (canonical.success) expect(canonical.data.map((c) => c.name)).toEqual(['stranded']);
    const dot = await listCookiesForTab(dotCtx);
    if (dot.success) expect(dot.data.map((c) => c.name)).toEqual(['stranded']);
  });

  it('the IPv4 parser DOES strip a trailing dot ("127.0.0.1." -> "127.0.0.1")', () => {
    const ctx = resolveTabUrl('http://127.0.0.1./');
    expect(ctx).toMatchObject({ kind: 'ok', domain: '127.0.0.1', isLocal: true });
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl + cookie ops: IPv6 literals
// ---------------------------------------------------------------------

describe('resolveTabUrl: IPv6 literals', () => {
  it('keeps the brackets in the domain for [::1] and marks it local', () => {
    const ctx = resolveTabUrl('http://[::1]:3000/');
    expect(ctx).toMatchObject({ kind: 'ok', domain: '[::1]', scheme: 'http', isLocal: true });
    expect(ctx.url).toBe('http://[::1]:3000/');
  });

  it('marks a global unicast IPv6 host as not local', () => {
    expect(resolveTabUrl('http://[2001:db8::1]/')).toMatchObject({
      kind: 'ok',
      domain: '[2001:db8::1]',
      isLocal: false,
    });
  });

  it('recognizes the expanded zero form [0:0:0:0:0:0:0:1] as compressed [::1] (local)', () => {
    expect(resolveTabUrl('http://[0:0:0:0:0:0:0:1]/')).toMatchObject({
      kind: 'ok',
      domain: '[::1]',
      isLocal: true,
    });
  });

  it('recognizes the IPv4-mapped loopback [::ffff:127.0.0.1] as local (URL serializes it as [::ffff:7f00:1])', () => {
    // The dotted form compresses to hex form in the serialized host; the
    // engine's loopback check handles both spellings.
    expect(resolveTabUrl('http://[::ffff:127.0.0.1]/')).toMatchObject({
      kind: 'ok',
      domain: '[::ffff:7f00:1]',
      isLocal: true,
    });
    expect(resolveTabUrl('http://[::ffff:7f00:1]/')).toMatchObject({
      kind: 'ok',
      domain: '[::ffff:7f00:1]',
      isLocal: true,
    });
  });

  it('cookieRequestUrl keeps IPv6 brackets intact', () => {
    expect(cookieRequestUrl({ domain: '[::1]', path: '/', secure: false })).toBe('http://[::1]/');
    expect(cookieRequestUrl({ domain: '[::1]', path: '/', secure: true })).toBe('https://[::1]/');
  });

  it('save/list/delete round-trips a cookie on an [::1] tab', async () => {
    const ctx = resolveTabUrl('http://[::1]:3000/');
    const result = await saveCookie(draft({ name: 'six' }), ctx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ domain: '[::1]', hostOnly: true });

    const listed = await listCookiesForTab(ctx);
    if (listed.success) expect(listed.data.map((c) => c.name)).toEqual(['six']);

    const removed = await deleteCookie(cookieToScmCookie(result.data));
    expect(removed).toMatchObject({ success: true, data: { removed: true } });
    const after = await listCookiesForTab(ctx);
    if (after.success) expect(after.data).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: IPv4 shapes
// ---------------------------------------------------------------------

describe('resolveTabUrl: IPv4 shapes', () => {
  it('marks 127.0.0.1:8080 as local', () => {
    expect(resolveTabUrl('http://127.0.0.1:8080/')).toMatchObject({ domain: '127.0.0.1', isLocal: true });
  });

  it('does not mark 0.0.0.0 as local (documented engine behavior)', () => {
    expect(resolveTabUrl('http://0.0.0.0/')).toMatchObject({ kind: 'ok', domain: '0.0.0.0', isLocal: false });
  });

  it('normalizes IPv4 shorthand 127.1 to 127.0.0.1 and marks it local', () => {
    expect(resolveTabUrl('http://127.1/')).toMatchObject({ domain: '127.0.0.1', isLocal: true });
  });

  it('normalizes zero-padded octets (127.00.00.01) to 127.0.0.1', () => {
    expect(resolveTabUrl('http://127.00.00.01/')).toMatchObject({ domain: '127.0.0.1', isLocal: true });
  });

  it('rejects out-of-range octets as unparseable instead of classifying them', () => {
    const ctx = resolveTabUrl('http://127.999.999.999/');
    expect(ctx).toMatchObject({ kind: 'restricted' });
    if (ctx.kind === 'restricted') expect(ctx.reason).toContain('Unparseable');
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: userinfo
// ---------------------------------------------------------------------

describe('resolveTabUrl: userinfo URLs', () => {
  it('strips user:pass from the derived domain but keeps it in the context URL', () => {
    const ctx = resolveTabUrl('https://user:pass@example.com/');
    expect(ctx).toMatchObject({
      kind: 'ok',
      domain: 'example.com',
      url: 'https://user:pass@example.com/',
    });
  });

  it('sees cookies for the underlying host and saves host-only cookies there', async () => {
    const handle = installChromeMock();
    handle.seedCookie({ domain: 'example.com', name: 'plain', value: '1' });
    const ctx = resolveTabUrl('https://user:pass@example.com/');
    const listed = await listCookiesForTab(ctx);
    if (listed.success) expect(listed.data.map((c) => c.name)).toEqual(['plain']);

    const saved = await saveCookie(draft({ name: 'authed' }), ctx);
    expect(saved.success).toBe(true);
    if (saved.success) expect(saved.data.domain).toBe('example.com');
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: IDN / punycode consistency
// ---------------------------------------------------------------------

describe('resolveTabUrl: IDN / punycode consistency', () => {
  const UNICODE = 'https://пример.испытание/';
  const PUNY = 'https://xn--e1afmkfd.xn--80akhbyknj4f/';

  it('auto-punycodes non-ASCII input', () => {
    const ctx = resolveTabUrl(UNICODE);
    expect(ctx).toMatchObject({ kind: 'ok', domain: 'xn--e1afmkfd.xn--80akhbyknj4f' });
    expect(ctx.url).toBe(PUNY);
  });

  it('yields the identical domain for punycode-typed input (both spellings converge)', () => {
    expect(resolveTabUrl(PUNY)).toMatchObject({ domain: 'xn--e1afmkfd.xn--80akhbyknj4f' });
    expect(resolveTabUrl(UNICODE)).toMatchObject(resolveTabUrl(PUNY));
  });

  it('lowercases uppercase punycode labels', () => {
    expect(resolveTabUrl('https://XN--E1AFMKFD.XN--80AKHBYKNJ4F/')).toMatchObject({
      domain: 'xn--e1afmkfd.xn--80akhbyknj4f',
    });
  });

  it('accepts any valid punycode label verbatim (xn--e1afmkfd.xn--p1ai)', () => {
    expect(resolveTabUrl('https://xn--e1afmkfd.xn--p1ai/')).toMatchObject({
      kind: 'ok',
      domain: 'xn--e1afmkfd.xn--p1ai',
    });
  });

  it('round-trips a host-only cookie saved from the unicode spelling of an IDN site', async () => {
    const unicodeCtx = resolveTabUrl(UNICODE);
    const saved = await saveCookie(draft({ name: 'idn' }), unicodeCtx);
    expect(saved.success).toBe(true);
    if (!saved.success) return;
    expect(saved.data.domain).toBe('xn--e1afmkfd.xn--80akhbyknj4f');
    // The punycode-typed context and the unicode-typed context see the same jar.
    const viaPuny = await listCookiesForTab(resolveTabUrl(PUNY));
    if (viaPuny.success) expect(viaPuny.data.map((c) => c.name)).toEqual(['idn']);
  });

  // Fixed: draft.domain is punycoded through normalizeDomainInput before the
  // save, so the user can type the domain in whichever spelling the browser
  // shows and it lands in the canonical (punycode) scope.
  it('saves a domain cookie whose domain the user typed in unicode for the IDN site they are on', async () => {
    const unicodeCtx = resolveTabUrl(UNICODE);
    const saved = await saveCookie(
      draft({ name: 'wide', hostOnly: false, domain: 'пример.испытание' }),
      unicodeCtx,
    );
    expect(saved.success).toBe(true);
    if (saved.success) expect(saved.data.domain).toBe('.xn--e1afmkfd.xn--80akhbyknj4f');
  });

  it('saves a domain cookie whose domain was typed in UPPERCASE (ASCII case is normalized by the API)', async () => {
    const saved = await saveCookie(
      draft({ name: 'wide', hostOnly: false, domain: 'EXAMPLE.COM' }),
      resolveTabUrl('https://example.com/'),
    );
    expect(saved.success).toBe(true);
    if (saved.success) expect(saved.data.domain).toBe('.example.com');
  });
});

// ---------------------------------------------------------------------
// isLocalHost: substring traps and host shapes
// ---------------------------------------------------------------------

describe('isLocalHost: substring traps', () => {
  it.each([
    'localhost.inner.example.com',
    'devlocalhost',
    'xlocalhost.com',
    'localhost.com',
    'notlocalhost',
    '0.0.0.0',
    'example.com.',
  ])('does not mark %s as local', (host) => {
    expect(isLocalHost(host)).toBe(false);
  });

  it.each([
    'localhost',
    'a.localhost',
    'x.y.localhost',
    '::1',
    '127.0.0.1',
    '127.255.255.255',
    // IPv4-mapped IPv6 loopback, dotted and hex spellings (also lowercase hex).
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::FFFF:7F00:1',
  ])('marks %s as local', (host) => {
    expect(isLocalHost(host)).toBe(true);
  });

  it('a mapped non-loopback address stays non-local (::ffff:8080:8080)', () => {
    expect(isLocalHost('::ffff:8080:8080')).toBe(false);
    expect(isLocalHost('::ffff:8.8.8.8')).toBe(false);
  });

  it('substring traps stay non-local when they arrive as real tab URLs', () => {
    expect(resolveTabUrl('https://localhost.inner.example.com/')).toMatchObject({ isLocal: false });
    expect(resolveTabUrl('http://devlocalhost/')).toMatchObject({ isLocal: false });
    expect(resolveTabUrl('http://xlocalhost.com/')).toMatchObject({ isLocal: false });
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: degenerate inputs
// ---------------------------------------------------------------------

describe('resolveTabUrl: degenerate inputs', () => {
  it('treats the string "null" as unparseable, not as an absence of a tab', () => {
    const ctx = resolveTabUrl('null');
    expect(ctx).toMatchObject({ kind: 'restricted' });
    if (ctx.kind === 'restricted') expect(ctx.reason).toContain('Unparseable');
  });

  it('treats whitespace-only input (tabs/newlines/NBSP) as "no active tab"', () => {
    expect(resolveTabUrl('\t \n')).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
    expect(resolveTabUrl(' ')).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('accepts a whitespace-padded URL (the URL parser trims C0 and space)', () => {
    expect(resolveTabUrl('  https://example.com/  ')).toMatchObject({
      kind: 'ok',
      url: 'https://example.com/',
      domain: 'example.com',
    });
  });

  it('classifies whatwg-quirk URLs like https:///a/b by their parsed host "a"', () => {
    // The URL spec collapses consecutive slashes into the host slot, so this
    // parses with host "a" instead of failing; the engine inherits that.
    expect(resolveTabUrl('https:///a/b')).toMatchObject({ kind: 'ok', domain: 'a' });
  });

  it('treats a garbage port as unparseable without throwing', () => {
    expect(resolveTabUrl('https://example.com:notaport/')).toMatchObject({ kind: 'restricted' });
  });

  it('treats an overflowing IPv6 port as unparseable without throwing', () => {
    expect(resolveTabUrl('http://[::1]:99999/')).toMatchObject({ kind: 'restricted' });
  });
});

// ---------------------------------------------------------------------
// resolveTabUrl: restricted schemes (task shapes)
// ---------------------------------------------------------------------

describe('resolveTabUrl: restricted schemes (task shapes)', () => {
  it('restricts chrome-extension pages with the dedicated reason', () => {
    const ctx = resolveTabUrl('chrome-extension://abc/popup.html');
    expect(ctx).toMatchObject({ kind: 'restricted', scheme: 'chrome-extension' });
    if (ctx.kind === 'restricted') {
      expect(ctx.reason).toContain('Extension pages');
    }
  });

  it('restricts about:config as an internal page', () => {
    const ctx = resolveTabUrl('about:config');
    expect(ctx).toMatchObject({ kind: 'restricted', scheme: 'about' });
    if (ctx.kind === 'restricted') expect(ctx.reason).toContain('about:');
  });

  it('restricts file:///a/b with the file reason', () => {
    const ctx = resolveTabUrl('file:///a/b');
    expect(ctx).toMatchObject({ kind: 'restricted', scheme: 'file' });
    if (ctx.kind === 'restricted') expect(ctx.reason).toContain('file://');
  });

  it('restricts ftp:// with the generic unsupported-scheme reason', () => {
    const ctx = resolveTabUrl('ftp://example.com/');
    expect(ctx).toMatchObject({ kind: 'restricted', scheme: 'ftp' });
    if (ctx.kind === 'restricted') {
      expect(ctx.reason).toContain('ftp');
      expect(ctx.reason).toContain('does not support');
    }
  });
});

// ---------------------------------------------------------------------
// Cookie ops from ws/wss pages
// ---------------------------------------------------------------------

describe('cookie operations from ws/wss pages', () => {
  it('saves and lists cookies from a wss tab regardless of the secure flag', async () => {
    const wssCtx = resolveTabUrl('wss://ws.example.com/');
    expect(wssCtx).toMatchObject({ kind: 'ok', scheme: 'wss', domain: 'ws.example.com' });

    const secure = await saveCookie(draft({ name: 'sec', secure: true }), wssCtx);
    expect(secure.success).toBe(true);
    const plain = await saveCookie(draft({ name: 'plain' }), wssCtx);
    expect(plain.success).toBe(true);

    // cookieRequestUrl derives https for secure:true and http for secure:false;
    // both set()s succeed because the cookies API is not page-scheme-bound.
    const listed = await listCookiesForTab(wssCtx);
    if (listed.success) expect(listed.data.map((c) => c.name).sort()).toEqual(['plain', 'sec']);
    // Secure cookies stay hidden from plain-http readers of the same host.
    const httpRead = await listCookiesForTab(resolveTabUrl('http://ws.example.com/'));
    if (httpRead.success) expect(httpRead.data.map((c) => c.name)).toEqual(['plain']);
  });

  it('accepts a ws tab context as manageable', () => {
    expect(resolveTabUrl('ws://ws.example.com/')).toMatchObject({ kind: 'ok', scheme: 'ws' });
  });
});

// ---------------------------------------------------------------------
// Host-scoped, port-agnostic jar (https port variants)
// ---------------------------------------------------------------------

describe('cookies are host-scoped, not port-scoped (https variants)', () => {
  it('sees a cookie saved from :8443 from a :80 context of the same host', async () => {
    const secureCtx = resolveTabUrl('https://example.com:8443/');
    const saved = await saveCookie(draft({ name: 'portless', secure: true }), secureCtx);
    expect(saved.success).toBe(true);

    const from80 = await listCookiesForTab(resolveTabUrl('https://example.com:80/'));
    if (from80.success) expect(from80.data.map((c) => c.name)).toEqual(['portless']);
    const fromDefault = await listCookiesForTab(resolveTabUrl('https://example.com/'));
    if (fromDefault.success) expect(fromDefault.data.map((c) => c.name)).toEqual(['portless']);
  });
});

// ---------------------------------------------------------------------
// cookieRequestUrl / bareDomain derivation units
// ---------------------------------------------------------------------

describe('cookieRequestUrl / bareDomain derivation', () => {
  it('bareDomain strips one leading dot and any trailing dots (RFC 6265 §5.1.2)', () => {
    expect(bareDomain('.example.com')).toBe('example.com');
    expect(bareDomain('example.com')).toBe('example.com');
    expect(bareDomain('..double.example.com')).toBe('.double.example.com');
    expect(bareDomain('[::1]')).toBe('[::1]');
    expect(bareDomain('.example.com.')).toBe('example.com');
    expect(bareDomain('example.com..')).toBe('example.com');
  });

  it('derives request URLs for IDN, trailing-dot, and IPv6 cookie domains', () => {
    expect(cookieRequestUrl({ domain: '.xn--e1afmkfd.xn--80akhbyknj4f', path: '/a/', secure: true })).toBe(
      'https://xn--e1afmkfd.xn--80akhbyknj4f/a/',
    );
    // The trailing dot is canonicalized away, so the URL targets the same
    // cookie scope a canonical-host tab sees.
    expect(cookieRequestUrl({ domain: '.example.com.', path: '/', secure: false })).toBe(
      'http://example.com/',
    );
    expect(cookieRequestUrl({ domain: '[::1]', path: '/x', secure: true })).toBe('https://[::1]/x');
  });
});

// ---------------------------------------------------------------------
// getActiveTabContext: tab URL variants
// ---------------------------------------------------------------------

describe('getActiveTabContext: tab URL variants', () => {
  it('reports "no active tab" when the tab object has no url (undefined)', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('about:blank', { active: true });
    handle.state.tabs[0]!.url = undefined as unknown as string;
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('reports "no active tab" for an empty-string tab url', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('about:blank', { active: true });
    handle.state.tabs[0]!.url = '';
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('reports "no active tab" for a whitespace-only tab url', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('about:blank', { active: true });
    handle.state.tabs[0]!.url = '   ';
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('distinguishes a MALFORMED tab url (Unparseable) from a missing one', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('garbage url here', { active: true });
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted' });
    if (ctx.kind === 'restricted') {
      expect(ctx.reason).toContain('Unparseable');
      expect(ctx.reason).not.toBe('No active browser tab');
    }
  });

  it('survives chrome.tabs.query rejecting, with zero unhandled rejections', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    vi.spyOn(chrome.tabs, 'query').mockRejectedValueOnce(new Error('query exploded'));
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
    // If the rejection escaped getActiveTabContext's try/catch, vitest would
    // report an unhandled rejection; the drain makes that deterministic.
    await flushAsyncWork();
  });

  it('keeps working after a rejected query (one-shot spy)', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    vi.spyOn(chrome.tabs, 'query').mockRejectedValueOnce(new Error('boom'));
    await getActiveTabContext();
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'ok', domain: 'example.com' });
  });

  // PINS current behavior (reported as a coverage gap): the engine queries
  // {active: true} with no lastFocusedWindow scoping, so with several windows
  // it takes tabs[0] — in real Chrome that is the active tab of an arbitrary
  // (first) window, not necessarily the one the user is looking at.
  it('picks the FIRST window\'s active tab when several windows each have one', async () => {
    const handle = installChromeMock({ activeTabUrl: null });
    handle.addTab('https://older-window.example/', { windowId: 1, active: true });
    handle.addTab('https://newer-window.example/', { windowId: 2, active: true });
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'ok', domain: 'older-window.example' });
  });
});

// ---------------------------------------------------------------------
// NO_ACTIVE_TAB freshness (was a shared mutable singleton)
// ---------------------------------------------------------------------

describe('NO_ACTIVE_TAB freshness', () => {
  it('uses the pristine reason in fresh contexts', () => {
    expect(resolveTabUrl(null)).toMatchObject({ url: '', scheme: '', reason: 'No active browser tab' });
  });

  // Fixed: contexts are fresh objects per call, so a caller mutating one
  // restricted context cannot corrupt any future classification.
  it('does not share one mutable object across all "no active tab" classifications', () => {
    const first = resolveTabUrl('');
    (first as { reason: string }).reason = 'poisoned by a caller';
    const second = resolveTabUrl(null);
    expect(second).toMatchObject({
      kind: 'restricted',
      url: '',
      scheme: '',
      reason: 'No active browser tab',
    });
    // Distinct identities: mutating the first object is invisible to the second.
    expect(first).not.toBe(second);
  });
});
