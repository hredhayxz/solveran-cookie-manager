import { describe, expect, it } from 'vitest';
import {
  exportHeaderCookies,
  exportJsonCookies,
  exportNetscapeCookies,
  importCookies,
} from '../../src/services/importExportService';
import type { ScmCookie } from '../../src/services/types';

const NOW_MS = 1_700_000_000_000;
const FUTURE = 1_900_000_000;

/**
 * Representative set covering: session + persistent, host-only + domain,
 * httpOnly + secure, all four sameSite values, unicode, emoji, '=' in the
 * value, and an empty value.
 */
const REPRESENTATIVE: ScmCookie[] = [
  {
    name: 'session', value: 's', domain: 'example.com', path: '/', hostOnly: true,
    httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
  },
  {
    name: 'persistent', value: 'p', domain: '.example.com', path: '/', hostOnly: false,
    httpOnly: false, secure: false, session: false, expirationDate: FUTURE,
    sameSite: 'strict', storeId: '0',
  },
  {
    name: 'none', value: 'n', domain: '.example.com', path: '/app/', hostOnly: false,
    httpOnly: true, secure: true, session: false, expirationDate: FUTURE + 1,
    sameSite: 'no_restriction', storeId: '0',
  },
  {
    name: 'unspec', value: 'u', domain: 'example.com', path: '/deep/path/', hostOnly: true,
    httpOnly: false, secure: false, session: true, sameSite: 'unspecified', storeId: '0',
  },
  {
    name: 'unicode', value: 'données café ☕', domain: '.example.com', path: '/', hostOnly: false,
    httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
  },
  {
    name: 'emoji', value: '🍪=1', domain: 'example.com', path: '/', hostOnly: true,
    httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
  },
  {
    name: 'equals', value: 'a=b', domain: '.example.com', path: '/', hostOnly: false,
    httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
  },
  {
    name: 'empty', value: '', domain: '.example.com', path: '/', hostOnly: false,
    httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
  },
];

/** Netscape carries no sameSite, so byte-identical round-trips need this subset. */
const NETSCAPE_SET: ScmCookie[] = REPRESENTATIVE.map((c) => ({ ...c, sameSite: 'unspecified' as const }));

describe('round-trip: JSON (byte-identical)', () => {
  it('export → import → export reproduces the exact bytes', () => {
    const first = exportJsonCookies(REPRESENTATIVE);
    const imported = importCookies(first, { nowMs: NOW_MS });
    expect(imported.format).toBe('json');
    expect(imported.errors).toEqual([]);
    expect(imported.warnings).toEqual([]);
    expect(imported.cookies).toHaveLength(REPRESENTATIVE.length);
    const second = exportJsonCookies(imported.cookies);
    expect(second).toBe(first);
  });

  it('preserves every attribute through the cycle', () => {
    const imported = importCookies(exportJsonCookies(REPRESENTATIVE), { nowMs: NOW_MS });
    const original = [...REPRESENTATIVE].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const roundTripped = [...imported.cookies].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    expect(roundTripped).toEqual(original);
  });

  it('round-trips duplicate names across different domains', () => {
    const base: ScmCookie = REPRESENTATIVE[0]!;
    const set: ScmCookie[] = [
      { ...base, name: 'dup', domain: 'a.example.com' },
      { ...base, name: 'dup', domain: 'b.example.com' },
      { ...base, name: 'dup', domain: '.example.com', hostOnly: false },
    ];
    const first = exportJsonCookies(set);
    const imported = importCookies(first, { nowMs: NOW_MS });
    expect(imported.errors).toEqual([]);
    expect(exportJsonCookies(imported.cookies)).toBe(first);
  });
});

describe('round-trip: Netscape (byte-identical for sameSite-unspecified sets)', () => {
  it('export → import → export reproduces the exact bytes', () => {
    const first = exportNetscapeCookies(NETSCAPE_SET);
    const imported = importCookies(first, { nowMs: NOW_MS });
    expect(imported.format).toBe('netscape');
    expect(imported.errors).toEqual([]);
    expect(imported.cookies).toHaveLength(NETSCAPE_SET.length);
    const second = exportNetscapeCookies(imported.cookies);
    expect(second).toBe(first);
  });

  it('preserves unicode/emoji values, spaces in values, flags, and expiry through the cycle', () => {
    const imported = importCookies(exportNetscapeCookies(NETSCAPE_SET), { nowMs: NOW_MS });
    const byName = new Map(imported.cookies.map((c) => [c.name, c]));
    expect(byName.get('unicode')?.value).toBe('données café ☕');
    expect(byName.get('emoji')?.value).toBe('🍪=1');
    expect(byName.get('equals')?.value).toBe('a=b');
    expect(byName.get('session')?.session).toBe(true);
    expect(byName.get('persistent')).toMatchObject({
      domain: '.example.com',
      hostOnly: false,
      expirationDate: FUTURE,
      httpOnly: false,
    });
    expect(byName.get('none')).toMatchObject({ httpOnly: true, secure: true, path: '/app/' });
  });

  it('documents the lossy field: mixed-sameSite sets round-trip everything except sameSite', () => {
    const imported = importCookies(exportNetscapeCookies(REPRESENTATIVE), { nowMs: NOW_MS });
    expect(imported.errors).toEqual([]);
    for (const cookie of imported.cookies) {
      expect(cookie.sameSite).toBe('unspecified'); // the format cannot carry it
    }
    const reExported = exportNetscapeCookies(imported.cookies);
    // Strip the sameSite from the original and the bytes must match.
    expect(reExported).toBe(exportNetscapeCookies(NETSCAPE_SET));
  });
});

describe('round-trip: header (pairs preserved, attributes lossy)', () => {
  it('export → import → export keeps the same name/value pairs', () => {
    const first = exportHeaderCookies(REPRESENTATIVE);
    const imported = importCookies(first, { nowMs: NOW_MS });
    expect(imported.format).toBe('header');
    expect(imported.errors).toEqual([]);
    const pairsAgain = exportHeaderCookies(imported.cookies);
    const sortPairs = (text: string): string[] => text.split('; ').sort();
    expect(sortPairs(pairsAgain)).toEqual(sortPairs(first));
  });

  it('a Cookie:-prefixed export imports identically', () => {
    const exported = `Cookie: ${exportHeaderCookies(REPRESENTATIVE)}`;
    const imported = importCookies(exported, { nowMs: NOW_MS });
    expect(imported.errors).toEqual([]);
    expect(imported.cookies).toHaveLength(REPRESENTATIVE.length);
    const sortedNames = (list: ScmCookie[]): string[] =>
      list.map((c) => c.name).sort();
    expect(sortedNames(imported.cookies)).toEqual(sortedNames(REPRESENTATIVE));
  });

  it('header-imported cookies are host-only with no domain (UI assigns the active site)', () => {
    const imported = importCookies(exportHeaderCookies(REPRESENTATIVE), { nowMs: NOW_MS });
    expect(imported.cookies.every((c) => c.hostOnly && c.domain === '')).toBe(true);
  });
});

describe('round-trip: cross-format integrity', () => {
  it('JSON export survives a clear-all-style full cycle: export → wipe → import → export', () => {
    // Simulates the product flow: export, wipe everything, re-import the file.
    const snapshot = exportJsonCookies(REPRESENTATIVE);
    const restored = importCookies(snapshot, { nowMs: NOW_MS });
    expect(restored.errors).toEqual([]);
    expect(exportJsonCookies(restored.cookies)).toBe(snapshot);
  });

  it('every export format is deterministic across repeated calls', () => {
    expect(exportJsonCookies(REPRESENTATIVE)).toBe(exportJsonCookies(REPRESENTATIVE));
    expect(exportNetscapeCookies(NETSCAPE_SET)).toBe(exportNetscapeCookies(NETSCAPE_SET));
    expect(exportHeaderCookies(REPRESENTATIVE)).toBe(exportHeaderCookies(REPRESENTATIVE));
  });
});
