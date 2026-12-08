import { describe, expect, it } from 'vitest';
import {
  detectFormat,
  exportHeaderCookies,
  exportJsonCookies,
  exportNetscapeCookies,
  importCookies,
} from '../../src/services/importExportService';
import type { ScmCookie } from '../../src/services/types';

/**
 * QA hammer suite: export → import → export determinism and crash/corruption
 * paths for the three formats. Companion to importExport.roundtrip.test.ts —
 * this file attacks the edges: domain-"" cookies (the header-import flow's
 * output), control characters in values, unicode sort order, duplicate keys,
 * 1000-cookie batches, expiration boundaries, and format-detection cliffs.
 *
 * Tests marked `// DEFECT:` pin or (via it.fails) demonstrate a source defect;
 * the comment names the exact file:line. Everything else pins intended
 * behavior.
 */

const NOW_MS = 1_700_000_000_000; // 1_700_000_000 seconds exactly
const FUTURE = 1_900_000_000;

function cookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
  return {
    name: 'sid',
    value: 'v',
    domain: 'example.com',
    path: '/',
    hostOnly: true,
    httpOnly: false,
    secure: false,
    session: true,
    sameSite: 'lax',
    storeId: '0',
    ...overrides,
  };
}

/**
 * Deterministic representative set: unicode/emoji/'=' values, duplicate
 * domain+path+name, control-character value, persistent expiry, httpOnly.
 * Deliberately avoids SameSite=no_restriction (import upgrades it to Secure,
 * which would break byte-identity — covered separately below) and uppercase
 * domains (JSON import lowercases them).
 */
const TRICKY: ScmCookie[] = [
  cookie({ name: 'aaa', value: 'plain' }),
  cookie({ name: 'dup', value: 'first' }),
  cookie({ name: 'dup', value: 'second' }),
  cookie({ name: 'emoji', value: '🍪=1', domain: '.example.com', hostOnly: false }),
  cookie({ name: 'unicode', value: 'données café ☕', domain: '.example.com', hostOnly: false }),
  cookie({ name: 'semi', value: 'a;b', domain: '.example.com', hostOnly: false }),
  cookie({ name: 'ctrl', value: 'a\tb\nc', domain: '.example.com', hostOnly: false }),
  cookie({ name: 'lone', value: '\uD800', domain: '.example.com', hostOnly: false }),
  cookie({
    name: 'persistent',
    value: 'p',
    domain: '.example.com',
    hostOnly: false,
    session: false,
    expirationDate: FUTURE,
    httpOnly: true,
    secure: true,
  }),
];

describe('export determinism', () => {
  it('is byte-identical across repeated exports of the tricky set (all three formats)', () => {
    expect(exportJsonCookies(TRICKY)).toBe(exportJsonCookies(TRICKY));
    expect(exportNetscapeCookies(TRICKY)).toBe(exportNetscapeCookies(TRICKY));
    expect(exportHeaderCookies(TRICKY)).toBe(exportHeaderCookies(TRICKY));
  });

  it('is insensitive to input key insertion order (JSON.stringify key order is fixed by the exporter)', () => {
    const a: ScmCookie = {
      name: 'n', value: 'v', domain: 'example.com', path: '/', hostOnly: true,
      httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
    };
    const b: ScmCookie = {
      storeId: '0', sameSite: 'lax', session: true, secure: false, httpOnly: false,
      hostOnly: true, path: '/', domain: 'example.com', value: 'v', name: 'n',
    };
    expect(exportJsonCookies([a])).toBe(exportJsonCookies([b]));
  });

  it('pins the documented sort order: code-point on domain, then path, then name (not locale collation)', () => {
    // '.' (0x2E) < 'Z' (0x5A) < 'a' (0x61) < 'x' (0x78) < 'z' (0x7A):
    // uppercase before lowercase, punycode xn-- before zzz. If this ever
    // changes to localeCompare the exported byte order changes too.
    const jar: ScmCookie[] = [
      cookie({ name: 'n1', domain: '.zzz.com', hostOnly: false }),
      cookie({ name: 'n2', domain: '.xn--caf-dma.com', hostOnly: false }), // café.com
      cookie({ name: 'n3', domain: '.a.com', hostOnly: false }),
      cookie({ name: 'n4', domain: '.Z.com', hostOnly: false }),
      cookie({ name: 'n5', domain: 'example.com' }),
    ];
    const expected = ['.Z.com', '.a.com', '.xn--caf-dma.com', '.zzz.com', 'example.com'];
    const jsonDomains = (JSON.parse(exportJsonCookies(jar)) as Array<{ domain: string }>).map(
      (c) => c.domain,
    );
    expect(jsonDomains).toEqual(expected);
    const nsRows = exportNetscapeCookies(jar)
      .split('\n')
      .filter((l) => l.length > 0 && !l.startsWith('#'))
      .map((l) => l.split('\t')[0]);
    expect(nsRows).toEqual(expected);
    // Same bytes regardless of input order.
    const shuffled = [jar[3]!, jar[0]!, jar[4]!, jar[2]!, jar[1]!];
    expect(exportJsonCookies(shuffled)).toBe(exportJsonCookies(jar));
    expect(exportNetscapeCookies(shuffled)).toBe(exportNetscapeCookies(jar));
  });

  it('keeps identical domain+path+name duplicates in input order (stable sort) and round-trips them', () => {
    const jar = [cookie({ name: 'dup', value: 'first' }), cookie({ name: 'dup', value: 'second' })];
    const firstJson = exportJsonCookies(jar);
    const values = (JSON.parse(firstJson) as Array<{ value: string }>).map((c) => c.value);
    expect(values).toEqual(['first', 'second']);
    const reJson = importCookies(firstJson, { nowMs: NOW_MS });
    expect(reJson.errors).toEqual([]);
    expect(reJson.cookies).toHaveLength(2);
    expect(exportJsonCookies(reJson.cookies)).toBe(firstJson);

    const firstNs = exportNetscapeCookies(jar);
    const reNs = importCookies(firstNs, { nowMs: NOW_MS });
    expect(reNs.errors).toEqual([]);
    expect(reNs.cookies.map((c) => c.value)).toEqual(['first', 'second']);
    expect(exportNetscapeCookies(reNs.cookies)).toBe(firstNs);

    const firstHeader = exportHeaderCookies(jar);
    const reHeader = importCookies(firstHeader, { nowMs: NOW_MS });
    expect(reHeader.errors).toEqual([]);
    expect(reHeader.cookies.map((c) => c.value)).toEqual(['first', 'second']);
    expect(exportHeaderCookies(reHeader.cookies)).toBe(firstHeader);
  });

  it('round-trips a 1000-cookie JSON batch byte-identically (perf sanity)', () => {
    const jar: ScmCookie[] = [];
    for (let i = 0; i < 1000; i++) {
      jar.push(
        cookie({
          name: `k${i}`,
          value: `v${i}-${'x'.repeat(i % 17)}`,
          domain: i % 2 === 0 ? `.d${i % 50}.example.com` : `h${i % 50}.example.org`,
          hostOnly: i % 2 !== 0,
          path: i % 4 === 0 ? '/' : `/p${i % 4}/`,
          session: i % 3 === 0,
          expirationDate: i % 3 === 0 ? undefined : FUTURE + i,
          httpOnly: i % 7 === 0,
          secure: i % 5 === 0,
          sameSite: 'unspecified',
        }),
      );
    }
    const started = Date.now();
    const first = exportJsonCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('json');
    expect(re.errors).toEqual([]);
    expect(re.warnings).toEqual([]);
    expect(re.cookies).toHaveLength(1000);
    expect(exportJsonCookies(re.cookies)).toBe(first);
    expect(exportJsonCookies(jar)).toBe(first); // repeated export identical
    // Generous sanity bound — the suite itself normally finishes in well under 1s.
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('round-trips a 1000-cookie Netscape batch byte-identically (perf sanity)', () => {
    const jar: ScmCookie[] = [];
    for (let i = 0; i < 1000; i++) {
      jar.push(
        cookie({
          name: `k${i}`,
          value: `v${i}`,
          domain: i % 2 === 0 ? `.d${i % 50}.example.com` : `h${i % 50}.example.org`,
          hostOnly: i % 2 !== 0,
          path: i % 4 === 0 ? '/' : `/p${i % 4}/`,
          session: i % 3 === 0,
          expirationDate: i % 3 === 0 ? undefined : FUTURE + i,
          httpOnly: i % 7 === 0,
          secure: i % 5 === 0,
          sameSite: 'unspecified',
        }),
      );
    }
    const started = Date.now();
    const first = exportNetscapeCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.errors).toEqual([]);
    expect(re.cookies).toHaveLength(1000);
    expect(exportNetscapeCookies(re.cookies)).toBe(first);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('domain-"" cookies (the header-import flow output)', () => {
  /**
   * parseHeaderItems produces host-only cookies with domain '' (no Domain
   * attribute), and importCookies accepts them. These tests check whether
   * such a cookie can be exported again and re-imported.
   */

  it('header format is lossless for domain-"" cookies (the only lossless format)', () => {
    // Header carries no sameSite — use 'unspecified' so the cookie compares equal.
    const jar = [cookie({ name: 'sid', value: 'v', domain: '', sameSite: 'unspecified' })];
    const first = exportHeaderCookies(jar);
    expect(first).toBe('sid=v');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('header');
    expect(re.errors).toEqual([]);
    expect(re.cookies).toEqual(jar);
    expect(exportHeaderCookies(re.cookies)).toBe(first);
  });

  it('pins: JSON export of a domain-"" cookie re-imports as an error (loud, lossy)', () => {
    // DEFECT (related): exportJsonCookies writes domain:"" (no url fallback),
    // and parseJsonItems requires a non-empty url OR domain
    // (src/services/importExportService.ts:222-249) — so the JSON round-trip
    // of a header-imported cookie always fails.
    const first = exportJsonCookies([cookie({ name: 'sid', value: 'v', domain: '' })]);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('json');
    expect(re.cookies).toEqual([]);
    expect(re.errors).toEqual([{ index: 0, message: 'Cookie needs a "url" or a "domain".' }]);
  });

  it('a netscape export of ONLY domain-"" cookies is unknown-with-warning, never silent', () => {
    // Site-unassigned cookies (the header-import flow output) export verbatim
    // (empty domain column) but cannot re-import: the importer's url/domain
    // requirement is spec-mandated. A single-row file cannot even classify
    // (an empty first field fails the row signature), so it lands in the
    // unknown branch — with the detection warning, never silently.
    const first = exportNetscapeCookies([cookie({ name: 'sid', value: 'v', domain: '' })]);
    expect(detectFormat(first)).toBe('unknown');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('unknown');
    expect(re.cookies).toEqual([]);
    expect(re.errors).toEqual([]);
    expect(re.warnings).toEqual([
      'Could not detect the cookie format. Expected JSON, Netscape, or a cookie-header string.',
    ]);
  });

  it('a MIXED netscape export sorts domain-"" rows last, so good rows import and only the bad row errors', () => {
    // Regression for the old sort order: '' sorted FIRST, so the poisoned row
    // was the first data line and the ENTIRE file (good rows included) became
    // a silent format 'unknown'. Domain-"" rows now sort last: detection
    // succeeds, the good cookie imports, and the unassignable row is a
    // per-item error — never silent loss.
    const jar = [
      cookie({ name: 'poison', value: 'p', domain: '' }),
      cookie({ name: 'good', value: 'g', domain: 'example.com' }),
    ];
    const exported = exportNetscapeCookies(jar);
    expect(detectFormat(exported)).toBe('netscape');
    const re = importCookies(exported, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.cookies.map((c) => c.name)).toEqual(['good']);
    expect(re.errors).toEqual([
      { index: 5, line: 5, message: 'Domain is required.' },
    ]);
    expect(re.warnings).toEqual([]);
  });
});

describe('netscape format edges', () => {
  it('session cookie exports as expiration "0" and re-imports as session', () => {
    const jar = [cookie({ name: 'sess', value: 's' })];
    const first = exportNetscapeCookies(jar);
    expect(first).toContain('\t0\t');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]).toMatchObject({ session: true, expirationDate: undefined });
    expect(exportNetscapeCookies(re.cookies)).toBe(first);
  });

  it('round-trips httpOnly through the #HttpOnly_ prefix', () => {
    const jar = [cookie({ name: 'h', value: 'v', httpOnly: true, domain: '.example.com', hostOnly: false })];
    const first = exportNetscapeCookies(jar);
    expect(first).toContain('#HttpOnly_.example.com\t');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]).toMatchObject({ httpOnly: true, domain: '.example.com' });
    expect(exportNetscapeCookies(re.cookies)).toBe(first);
  });

  it('round-trips includeSubdomains semantics: domain ".a.b" + hostOnly false, and the host-only twin', () => {
    const domainCookie = cookie({ name: 'd', domain: '.a.b', hostOnly: false });
    const first = exportNetscapeCookies([domainCookie]);
    expect(first).toContain('.a.b\tTRUE\t');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]).toMatchObject({ domain: '.a.b', hostOnly: false });
    expect(exportNetscapeCookies(re.cookies)).toBe(first);

    const hostCookie = cookie({ name: 'h', domain: 'a.b', hostOnly: true });
    const firstHost = exportNetscapeCookies([hostCookie]);
    expect(firstHost).toContain('a.b\tFALSE\t');
    const reHost = importCookies(firstHost, { nowMs: NOW_MS });
    expect(reHost.errors).toEqual([]);
    expect(reHost.cookies[0]).toMatchObject({ domain: 'a.b', hostOnly: true });
    expect(exportNetscapeCookies(reHost.cookies)).toBe(firstHost);
  });

  it('round-trips an empty value (trailing tab field) and a value containing "="', () => {
    const jar = [
      cookie({ name: 'empty', value: '' }),
      cookie({ name: 'eq', value: 'a=b' }),
      cookie({ name: 'lead', value: '=x' }),
    ];
    const first = exportNetscapeCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies.map((c) => c.value)).toEqual(['', 'a=b', '=x']);
    expect(exportNetscapeCookies(re.cookies)).toBe(first);
  });

  it('a TAB in the value is percent-encoded to %09 and the file re-parses (value differs — format-inherent)', () => {
    // Regression for the 8-field corruption: a raw tab in the value produced
    // an 8-column row that the whole-file import rejected. The exporter now
    // percent-encodes exactly tab/CR/LF; the importer does NOT decode, so the
    // round-tripped value is the encoded spelling (documented caveat).
    const first = exportNetscapeCookies([cookie({ name: 'tab', value: 'a\tb' })]);
    expect(first).toContain('a%09b');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.errors).toEqual([]);
    expect(re.cookies).toHaveLength(1);
    expect(re.cookies[0]!.value).toBe('a%09b');
    expect(exportNetscapeCookies(re.cookies)).toBe(first); // stable from here on
  });

  it('a NEWLINE in the value is percent-encoded to %0A instead of silently truncating the value', () => {
    // Regression for the old truncation: 'a\nb' split the row into two lines,
    // keeping only 'a' plus a spurious field-count error for the orphan tail.
    const first = exportNetscapeCookies([cookie({ name: 'nl', value: 'a\nb' })]);
    expect(first).toContain('a%0Ab');
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.errors).toEqual([]);
    expect(re.cookies).toHaveLength(1);
    expect(re.cookies[0]!.value).toBe('a%0Ab');
    expect(exportNetscapeCookies(re.cookies)).toBe(first);
  });

  it('a CR in the value is percent-encoded to %0D and the row stays intact', () => {
    const first = exportNetscapeCookies([cookie({ name: 'cr', value: 'a\rb' })]);
    expect(first).toContain('a%0Drb'.replace('rb', 'b'));
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]!.value).toBe('a%0Db');
  });

  it('pins the contrast: the JSON exporter IS faithful for tab/newline values', () => {
    const jar = [cookie({ name: 'ctrl', value: 'a\tb\nc' })];
    const first = exportJsonCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]!.value).toBe('a\tb\nc');
    expect(exportJsonCookies(re.cookies)).toBe(first);
  });

  it('round-trips a lone surrogate value through all three formats without crashing', () => {
    const jar = [cookie({ name: 'lone', value: '\uD800' })];
    const json = exportJsonCookies(jar);
    const reJson = importCookies(json, { nowMs: NOW_MS });
    expect(reJson.errors).toEqual([]);
    expect(reJson.cookies[0]!.value).toBe('\uD800');
    expect(exportJsonCookies(reJson.cookies)).toBe(json);

    const ns = exportNetscapeCookies(jar);
    const reNs = importCookies(ns, { nowMs: NOW_MS });
    expect(reNs.errors).toEqual([]);
    expect(reNs.cookies[0]!.value).toBe('\uD800');
    expect(exportNetscapeCookies(reNs.cookies)).toBe(ns);

    const header = exportHeaderCookies(jar);
    const reHeader = importCookies(header, { nowMs: NOW_MS });
    expect(reHeader.errors).toEqual([]);
    expect(reHeader.cookies[0]!.value).toBe('\uD800');
    expect(exportHeaderCookies(reHeader.cookies)).toBe(header);
  });

  it('pins: a 5000-byte value imports with a WARNING, not an error (oversize is advisory in the engine)', () => {
    // The 4096-byte name+value budget only produces a warning in
    // validateCookieDraft (src/services/cookieService.ts:220-226) — the import
    // succeeds and the cookie round-trips byte-identically.
    const jar = [cookie({ name: 'big', value: 'x'.repeat(5000) })];
    const first = exportJsonCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies).toHaveLength(1);
    expect(re.warnings).toHaveLength(1);
    expect(re.warnings[0]).toContain('5003 bytes');
    expect(exportJsonCookies(re.cookies)).toBe(first);
  });
});

describe('importCookies expiration policy boundaries', () => {
  const jsonFor = (expirationDate: number): string =>
    exportJsonCookies([cookie({ name: 'sid', session: false, expirationDate })]);

  it('rejects expiration exactly now (exp * 1000 <= nowMs)', () => {
    const re = importCookies(jsonFor(NOW_MS / 1000), { nowMs: NOW_MS });
    expect(re.cookies).toEqual([]);
    expect(re.errors).toEqual([{ index: 0, message: 'Expiration date is already in the past.' }]);
  });

  it('accepts expiration now + 1s and preserves it exactly', () => {
    const re = importCookies(jsonFor(NOW_MS / 1000 + 1), { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]!.expirationDate).toBe(NOW_MS / 1000 + 1);
  });

  it('rejects expiration now - 1s', () => {
    const re = importCookies(jsonFor(NOW_MS / 1000 - 1), { nowMs: NOW_MS });
    expect(re.cookies).toEqual([]);
    expect(re.errors[0]!.message).toBe('Expiration date is already in the past.');
  });

  it('normalizes millisecond expirations to seconds on import (single engine pass)', () => {
    const ms = NOW_MS + 60_000; // a real epoch-ms timestamp ≈ now + 60s
    const re = importCookies(jsonFor(ms), { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]!.expirationDate).toBe(NOW_MS / 1000 + 60);
  });

  it('pins the MS_EPOCH_THRESHOLD cliff: 1e11 stays seconds, 1e11 + 1 collapses to a past date', () => {
    const atThreshold = importCookies(jsonFor(100_000_000_000), { nowMs: NOW_MS });
    expect(atThreshold.errors).toEqual([]);
    expect(atThreshold.cookies[0]!.expirationDate).toBe(100_000_000_000);

    const overThreshold = importCookies(jsonFor(100_000_000_001), { nowMs: NOW_MS });
    expect(overThreshold.cookies).toEqual([]);
    expect(overThreshold.errors[0]!.message).toBe('Expiration date is already in the past.');
  });
});

describe('unknown format and detection cliffs', () => {
  it('plain garbage imports as unknown WITH the detection warning; truly empty input stays silent', () => {
    const re = importCookies('total garbage :: not cookies', { nowMs: NOW_MS });
    expect(re.format).toBe('unknown');
    expect(re.cookies).toEqual([]);
    expect(re.errors).toEqual([]);
    expect(re.warnings).toEqual([
      'Could not detect the cookie format. Expected JSON, Netscape, or a cookie-header string.',
    ]);
    const empty = importCookies('', { nowMs: NOW_MS });
    expect(empty.format).toBe('unknown');
    expect(empty.warnings).toEqual([]); // nothing to report
  });

  it('pins: detection is first-data-line-wins — one malformed leading row loses a valid file, but with a warning', () => {
    // Line 1 fails looksLikeNetscapeRow (bad flag), so detectFormat bails to
    // 'unknown' before ever seeing the perfectly valid line 2. The detection
    // cliff itself is unchanged; the silent part is fixed — the batch now
    // carries the unknown-format warning.
    const text =
      'a.com\tMAYBE\t/\tTRUE\t123\tx\ty\nexample.com\tFALSE\t/\tFALSE\t123\tok\tv';
    expect(detectFormat(text)).toBe('unknown');
    const re = importCookies(text, { nowMs: NOW_MS });
    expect(re.format).toBe('unknown');
    expect(re.cookies).toEqual([]);
    expect(re.errors).toEqual([]);
    expect(re.warnings).toEqual([
      'Could not detect the cookie format. Expected JSON, Netscape, or a cookie-header string.',
    ]);
  });

  it('pins: with a valid FIRST data line, later bad rows still import partially', () => {
    // Epoch must be in the future relative to NOW_MS or the engine rejects the
    // valid row for expiration instead.
    const text =
      'example.com\tFALSE\t/\tTRUE\t1900000000\tgood\tv\nexample.com\tFALSE\t/\tMAYBE\t1900000000\tbad\tv';
    const re = importCookies(text, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.cookies.map((c) => c.name)).toEqual(['good']);
    expect(re.errors).toEqual([
      { index: 2, line: 2, message: 'secure must be TRUE or FALSE, got "MAYBE".' },
    ]);
  });

  it('pins: "[garbage" is unknown but gets the precise Invalid JSON error', () => {
    const re = importCookies('[garbage', { nowMs: NOW_MS });
    expect(re.format).toBe('unknown');
    expect(re.cookies).toEqual([]);
    expect(re.errors).toHaveLength(1);
    expect(re.errors[0]!.message).toContain('Invalid JSON');
  });
});

describe('stale jars: exports containing already-expired cookies', () => {
  it('pins: JSON export keeps expired cookies, import rejects them — stale backups are partially unrestorable', () => {
    // A jar snapshot taken after a cookie expired exports fine, but
    // importCookies refuses it ("expired cookies are rejected" policy) —
    // export → (time passes) → import is not round-trippable for stale items.
    const jar = [
      cookie({ name: 'stale', value: 's', domain: '.a.example', hostOnly: false, session: false, expirationDate: NOW_MS / 1000 - 3600 }),
      cookie({ name: 'fresh', value: 'f', domain: '.z.example', hostOnly: false, session: false, expirationDate: FUTURE }),
    ];
    const exported = exportJsonCookies(jar);
    const re = importCookies(exported, { nowMs: NOW_MS });
    expect(re.format).toBe('json');
    expect(re.errors).toEqual([{ index: 0, message: 'Expiration date is already in the past.' }]);
    expect(re.cookies.map((c) => c.name)).toEqual(['fresh']);
    expect(exportJsonCookies(re.cookies)).not.toBe(exported);
  });

  it('pins: the netscape variant reports the expired row with its line number', () => {
    const jar = [
      cookie({ name: 'stale', value: 's', domain: '.a.example', hostOnly: false, session: false, expirationDate: NOW_MS / 1000 - 3600, sameSite: 'unspecified' }),
      cookie({ name: 'fresh', value: 'f', domain: '.z.example', hostOnly: false, session: false, expirationDate: FUTURE, sameSite: 'unspecified' }),
    ];
    const re = importCookies(exportNetscapeCookies(jar), { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    // 'stale' sorts before 'fresh' → data line 4 (after 2 header lines + blank).
    expect(re.errors).toEqual([{ index: 4, line: 4, message: 'Expiration date is already in the past.' }]);
    expect(re.cookies.map((c) => c.name)).toEqual(['fresh']);
  });
});

describe('SameSite=None upgrade vs byte-determinism', () => {
  it('pins: a None+insecure jar cookie re-imports upgraded to Secure, so re-export bytes differ (documented policy)', () => {
    // Intentional import policy ("SameSite=None is upgraded to Secure",
    // module header docs) — pinned so a future change here is deliberate.
    const jar = [cookie({ name: 'none', value: 'n', sameSite: 'no_restriction', secure: false })];
    const first = exportJsonCookies(jar);
    const re = importCookies(first, { nowMs: NOW_MS });
    expect(re.errors).toEqual([]);
    expect(re.warnings[0]).toContain('SameSite=None requires Secure');
    expect(re.cookies[0]!.secure).toBe(true);
    expect(exportJsonCookies(re.cookies)).not.toBe(first);
    expect(exportJsonCookies(re.cookies)).toBe(exportJsonCookies(re.cookies)); // still deterministic
  });
});
