import { describe, expect, it, vi } from 'vitest';
import { getActiveTabContext, isLocalHost, resolveTabUrl } from '../../src/services/tabContext';
import { installChromeMock } from '../mocks/chrome';

describe('resolveTabUrl: manageable schemes', () => {
  it('classifies https pages with their domain and scheme', () => {
    const ctx = resolveTabUrl('https://example.com/page?x=1');
    expect(ctx).toMatchObject({
      kind: 'ok',
      url: 'https://example.com/page?x=1',
      domain: 'example.com',
      scheme: 'https',
      isLocal: false,
    });
  });

  it('classifies ws/wss pages as manageable', () => {
    expect(resolveTabUrl('wss://chat.example.com/')).toMatchObject({ kind: 'ok', scheme: 'wss' });
    expect(resolveTabUrl('ws://chat.example.com/')).toMatchObject({ kind: 'ok', scheme: 'ws' });
  });

  it.each([
    ['http://localhost:3000/app', 'localhost'],
    ['http://127.0.0.1:8080/', '127.0.0.1'],
    ['http://127.0.0.55/x', '127.0.0.55'],
    ['http://[::1]:9000/', '[::1]'],
    ['http://sub.localhost/', 'sub.localhost'],
  ])('marks %s as local (domain %s)', (url, domain) => {
    const ctx = resolveTabUrl(url);
    expect(ctx.kind).toBe('ok');
    if (ctx.kind === 'ok') {
      expect(ctx.domain).toBe(domain);
      expect(ctx.isLocal).toBe(true);
    }
  });

  it('does not mark public domains as local', () => {
    expect(resolveTabUrl('https://example.com/')).toMatchObject({ isLocal: false });
    // "notlocalhost" does not end with ".localhost"
    expect(resolveTabUrl('http://notlocalhost.com/')).toMatchObject({ isLocal: false });
  });

  it('normalizes internationalized domains to punycode', () => {
    const ctx = resolveTabUrl('https://пример.испания/');
    expect(ctx.kind).toBe('ok');
    if (ctx.kind === 'ok') {
      // URL normalizes IDN labels: пример → xn--e1afmkfd, испания → xn--80apbtil6h.
      expect(ctx.domain).toBe('xn--e1afmkfd.xn--80apbtil6h');
    }
    const prePuny = resolveTabUrl('https://xn--e1afmkfd.xn--80apbtil6h/');
    expect(prePuny.kind).toBe('ok');
    if (prePuny.kind === 'ok') {
      expect(prePuny.domain).toBe('xn--e1afmkfd.xn--80apbtil6h');
    }
  });

  it('resolves deep subdomains without collapsing them', () => {
    const ctx = resolveTabUrl('https://api.v2.staging.example.com/x');
    expect(ctx.kind).toBe('ok');
    if (ctx.kind === 'ok') {
      expect(ctx.domain).toBe('api.v2.staging.example.com');
    }
  });
});

describe('resolveTabUrl: restricted schemes', () => {
  const CASES: Array<[string, string]> = [
    ['chrome://settings/', 'chrome'],
    ['edge://version/', 'edge'],
    ['brave://settings/', 'brave'],
    ['opera://about/', 'opera'],
    ['vivaldi://settings/', 'vivaldi'],
    ['about:blank', 'about'],
    ['devtools://devtools/bundle', 'devtools'],
    ['view-source:https://example.com/', 'view-source'],
    ['chrome-extension://abcdef/popup.html', 'chrome-extension'],
    ['moz-extension://abcdef/index.html', 'moz-extension'],
    ['file:///tmp/x', 'file'],
    ['data:text/plain,hi', 'data'],
    ['javascript:void(0)', 'javascript'],
    ['blob:https://example.com/9a3b', 'blob'],
  ];

  it.each(CASES)('restricts %s with a precise reason', (url, scheme) => {
    const ctx = resolveTabUrl(url);
    expect(ctx.kind).toBe('restricted');
    if (ctx.kind === 'restricted') {
      expect(ctx.scheme).toBe(scheme);
      expect(ctx.reason.length).toBeGreaterThan(0);
    }
  });

  it('gives a generic reason for unknown schemes', () => {
    const ctx = resolveTabUrl('ipfs://some/hash');
    expect(ctx).toMatchObject({ kind: 'restricted', scheme: 'ipfs' });
    if (ctx.kind === 'restricted') {
      expect(ctx.reason).toContain('ipfs');
    }
  });
});

describe('resolveTabUrl: degenerate inputs', () => {
  it.each([undefined, null, '', '   '])('restricts %p as no active tab', (input) => {
    const ctx = resolveTabUrl(input as string | undefined | null);
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('restricts unparseable URLs without throwing', () => {
    const ctx = resolveTabUrl('not a url at all');
    expect(ctx.kind).toBe('restricted');
    if (ctx.kind === 'restricted') {
      expect(ctx.reason).toContain('Unparseable');
    }
  });
});

describe('getActiveTabContext', () => {
  it('resolves the active tab URL', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'ok', domain: 'example.com' });
  });

  it('restricts when there is no active tab', async () => {
    installChromeMock({ activeTabUrl: null });
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('restricts when the active tab has no URL (never throws)', async () => {
    installChromeMock({ activeTabUrl: null });
    const handle = installChromeMock({ activeTabUrl: null });
    // The tab must be ACTIVE for getActiveTabContext to find it — only then
    // does the empty-URL branch (not the no-tab branch) get exercised.
    handle.addTab('about:blank', { active: true });
    // Simulate a tab whose url is empty/unavailable (e.g. pending navigation).
    handle.state.tabs[0]!.url = '';
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });

  it('survives chrome.tabs.query rejections', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    vi.spyOn(chrome.tabs, 'query').mockRejectedValueOnce(new Error('boom'));
    const ctx = await getActiveTabContext();
    expect(ctx).toMatchObject({ kind: 'restricted', reason: 'No active browser tab' });
  });
});

describe('isLocalHost', () => {
  it.each(['localhost', 'sub.localhost', '127.0.0.1', '127.9.9.9', '[::1]', '::1'])(
    '%s is local',
    (host) => {
      expect(isLocalHost(host)).toBe(true);
    },
  );
  it.each(['example.com', 'evil-localhost.com', 'localhost.com', '192.168.0.1'])(
    '%s is not local',
    (host) => {
      expect(isLocalHost(host)).toBe(false);
    },
  );
});
