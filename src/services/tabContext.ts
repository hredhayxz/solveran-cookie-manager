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

/** Loopback hosts: localhost, *.localhost, 127.0.0.0/8, ::1. */
export function isLocalHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  );
}

const NO_ACTIVE_TAB: TabContext = {
  kind: 'restricted',
  url: '',
  scheme: '',
  reason: 'No active browser tab',
};

/** Classifies any raw URL (or absence of one) without ever throwing. */
export function resolveTabUrl(rawUrl: string | undefined | null): TabContext {
  if (rawUrl === undefined || rawUrl === null || rawUrl.trim() === '') {
    return NO_ACTIVE_TAB;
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
    // URL.hostname is already punycode for internationalized domain names.
    return {
      kind: 'ok',
      url: u.toString(),
      domain: u.hostname.toLowerCase(),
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
    const tabs = await chrome.tabs.query({ active: true });
    const tab = tabs[0];
    if (!tab || !tab.url) {
      return NO_ACTIVE_TAB;
    }
    return resolveTabUrl(tab.url);
  } catch {
    return NO_ACTIVE_TAB;
  }
}
