import type { TabContext } from './types';

/**
 * URL/domain resolution for the active tab.
 *
 * The chrome.cookies API only manages cookies for http/https/ws/wss pages;
 * everything else (browser-internal pages, file://, data:, extension pages…)
 * gets a graceful "restricted" context with a precise, user-facing reason —
 * never an exception.
 */

const MANAGEABLE_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);

const RESTRICTED_REASONS: Readonly<Record<string, string>> = {
  chrome: 'Browser internal pages (chrome://) do not expose cookies to extensions.',
  edge: 'Browser internal pages (edge://) do not expose cookies to extensions.',
  brave: 'Browser internal pages (brave://) do not expose cookies to extensions.',
  opera: 'Browser internal pages (opera://) do not expose cookies to extensions.',
  vivaldi: 'Browser internal pages (vivaldi://) do not expose cookies to extensions.',
  about: 'Internal pages (about:) do not expose cookies to extensions.',
  devtools: 'DevTools pages do not expose cookies to extensions.',
  'view-source': 'Source-view pages do not expose cookies to extensions.',
  'chrome-extension':
    'Extension pages manage cookies for the site you are visiting, not for themselves.',
  'moz-extension':
    'Extension pages manage cookies for the site you are visiting, not for themselves.',
  file: 'The cookies API cannot manage cookies for file:// pages.',
  data: 'data: URLs do not have cookies.',
  javascript: 'javascript: URLs do not have cookies.',
  blob: 'blob: URLs do not have cookies.',
};

/**
 * RFC 6265 §5.1.2: canonicalized host names drop a trailing dot, so
 * "example.com." and "example.com" share one cookie jar.
 */
function stripTrailingDot(host: string): string {
  return host.replace(/\.+$/, '');
}

/**
 * Loopback hosts: localhost, *.localhost, 127.0.0.0/8, ::1, and the
 * IPv4-mapped IPv6 spellings of the same (e.g. [::ffff:127.0.0.1]).
 */
export function isLocalHost(host: string): boolean {
  // Canonicalize like the domain check does (RFC 6265 §5.1.2): drop a
  // trailing dot so "localhost." is recognized as loopback too.
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  ) {
    return true;
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d or its hex form like ::ffff:7f00:1).
  const mapped = /^::ffff:(.+)$/.exec(bare);
  if (!mapped) return false;
  const tail = mapped[1] ?? '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) {
    return tail.startsWith('127.');
  }
  const hexGroups = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (!hexGroups) return false;
  const hi = parseInt(hexGroups[1] ?? '0', 16);
  return (hi >>> 8) === 0x7f; // first mapped byte is 127.x.y.z
}

/** Fresh object per call — never hand out shared mutable singletons. */
function noActiveTab(): TabContext {
  return {
    kind: 'restricted',
    url: '',
    scheme: '',
    reason: 'No active browser tab',
  };
}

/** Classifies any raw URL (or absence of one) without ever throwing. */
export function resolveTabUrl(rawUrl: string | undefined | null): TabContext {
  if (rawUrl === undefined || rawUrl === null || rawUrl.trim() === '') {
    return noActiveTab();
  }
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return {
      kind: 'restricted',
      url: rawUrl,
      scheme: '',
      reason: `Unparseable URL: "${rawUrl}"`,
    };
  }
  const scheme = u.protocol.slice(0, -1);
  if (MANAGEABLE_SCHEMES.has(scheme)) {
    // URL.hostname is already punycode for internationalized domain names;
    // trailing dots are canonicalized away (RFC 6265 §5.1.2).
    const domain = stripTrailingDot(u.hostname.toLowerCase());
    return {
      kind: 'ok',
      url: u.toString(),
      domain,
      scheme,
      isLocal: isLocalHost(u.hostname),
    };
  }
  return {
    kind: 'restricted',
    url: u.toString(),
    scheme,
    reason: RESTRICTED_REASONS[scheme] ?? `The cookies API does not support "${scheme}:" URLs.`,
  };
}

/** Active-tab lookup that degrades to a restricted context, never a rejection. */
export async function getActiveTabContext(): Promise<TabContext> {
  try {
    // The focused window's active tab — without window scoping, the query
    // returns one active tab per window and tabs[0] could be any window.
    const focused = (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    if (focused?.url) {
      return resolveTabUrl(focused.url);
    }
    // Fallback: an active tab in another window (focus outside the browser).
    const fallback = (await chrome.tabs.query({ active: true }))[0];
    if (!fallback || !fallback.url) {
      return noActiveTab();
    }
    return resolveTabUrl(fallback.url);
  } catch {
    return noActiveTab();
  }
}
