/**
 * QA attack suite for the JSON import/export path
 * (src/services/importExportService.ts): parseJsonCookies, the format 'json'
 * route of importCookies, and exportJsonCookies.
 *
 * Conventions (mirrors the other qa-*.test.ts files):
 *  - Passing tests pin CURRENT behavior; a comment naming the defect (with
 *    file:line into the source) marks pins that document a bug.
 *  - `it.fails` canaries mark demonstrated source bugs: they fail today (and
 *    keep the suite green) and must be flipped to plain `it` once the source
 *    is fixed.
 */

import { describe, expect, it } from 'vitest';
import { byteLength } from '../../src/services/cookieService';
import {
  exportJsonCookies,
  importCookies,
  parseHeaderCookies,
  parseJsonCookies,
} from '../../src/services/importExportService';
import type { ScmCookie } from '../../src/services/types';

const NOW_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z
const FUTURE = 1_900_000_000;

/** Raw JSON text: the prototype-trap keys are written literally so no JS
 * object-literal `__proto__` semantics can interfere with the fixture. */
const POLLUTED_ITEM =
  '[{"name":"ok","domain":"example.com","__proto__":{"polluted":"yes"},' +
  '"constructor":{"prototype":{"evil":true}},"toString":"junk","valueOf":"junk"}]';

const EXPECTED_COOKIE_KEYS = [
  'domain',
  'expirationDate', // present (undefined) even for session cookies: object-literal key
  'hostOnly',
  'httpOnly',
  'name',
  'path',
  'sameSite',
  'secure',
  'session',
  'storeId',
  'value',
];

const prototypeClean = (): void => {
  expect((Object.prototype as { polluted?: unknown }).polluted).toBeUndefined();
  expect((Object.prototype as { evil?: unknown }).evil).toBeUndefined();
};

describe('json attacks: prototype pollution', () => {
  it('an item with "__proto__"/"constructor" keys imports cleanly and never touches Object.prototype', () => {
    const batch = importCookies(POLLUTED_ITEM, { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
    expect(batch.cookies[0]?.name).toBe('ok');

    // JSON.parse creates __proto__/constructor as OWN properties (it uses
    // [[DefineOwnProperty]], not [[Set]]), and parseJsonItems rebuilds each
    // cookie as a fresh object literal from whitelisted fields only — the
    // junk keys are structurally unable to reach Object.prototype.
    prototypeClean();
    expect(Object.getOwnPropertyNames(batch.cookies[0]!).sort()).toEqual(EXPECTED_COOKIE_KEYS);
    expect(Object.getPrototypeOf(batch.cookies[0]!)).toBe(Object.prototype);
  });

  it('a single root object with a "__proto__" key is just a cookie object; Object.prototype stays clean', () => {
    const batch = importCookies(
      '{"__proto__":{"polluted":"yes"},"name":"root","domain":"example.com"}',
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.name).toBe('root');
    prototypeClean();
  });

  it('parseJsonCookies alone (no engine pass) leaves no pollution, and the export of its output is clean', () => {
    const parsed = parseJsonCookies(POLLUTED_ITEM);
    expect(parsed.errors).toEqual([]);
    prototypeClean();

    const out = exportJsonCookies(parsed.cookies);
    expect(out).not.toMatch(/__proto__|polluted|evil|junk/);
    prototypeClean();
  });

  it('export → re-import of a polluted-item batch drops every junk key', () => {
    const batch = importCookies(POLLUTED_ITEM, { nowMs: NOW_MS });
    const out = exportJsonCookies(batch.cookies);
    expect(out).not.toMatch(/__proto__|polluted|evil|junk/);
    const reimported = importCookies(out, { nowMs: NOW_MS });
    expect(reimported.errors).toEqual([]);
    expect(reimported.cookies[0]?.name).toBe('ok');
    prototypeClean();
  });

  it('a cookie literally NAMED "__proto__" is an ordinary name and round-trips', () => {
    const batch = importCookies('[{"name":"__proto__","domain":"example.com"}]', { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.name).toBe('__proto__');
    prototypeClean();
    const reimported = importCookies(exportJsonCookies(batch.cookies), { nowMs: NOW_MS });
    expect(reimported.errors).toEqual([]);
    expect(reimported.cookies[0]?.name).toBe('__proto__');
  });
});

describe('json attacks: wrong-typed fields', () => {
  it('name: 123 is rejected with a dedicated "must be a string" message (missing/empty say "required")', () => {
    const batch = parseJsonCookies('[{"name":123,"domain":"example.com"}]');
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toEqual([{ index: 0, message: 'Cookie name must be a string.' }]);
    // Missing and empty keep the "required" message.
    expect(parseJsonCookies('[{"domain":"example.com"}]').errors[0]?.message).toBe(
      'Cookie name is required.',
    );
    expect(parseJsonCookies('[{"name":"","domain":"example.com"}]').errors[0]?.message).toBe(
      'Cookie name is required.',
    );
  });

  it('non-string scalars are coerced per field: value→"", booleans→false, storeId→"0"', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'v1', domain: 'example.com', value: null },
        { name: 'v2', domain: 'example.com', value: 123 },
        { name: 'v3', domain: 'example.com', secure: 'yes' },
        { name: 'v4', domain: 'example.com', hostOnly: 'true' },
        { name: 'v5', domain: 'example.com', httpOnly: 1 },
        { name: 'v6', domain: 'example.com', session: 'yes', expirationDate: FUTURE },
        { name: 'v7', domain: 'example.com', storeId: 42 },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.value)).toEqual(['', '', '', '', '', '', '']);
    expect(batch.cookies[2]?.secure).toBe(false); // 'yes' !== true
    expect(batch.cookies[3]?.domain).toBe('.example.com'); // hostOnly:'true' ignored → domain cookie
    expect(batch.cookies[4]?.httpOnly).toBe(false);
    expect(batch.cookies[5]?.session).toBe(false); // 'yes' ignored, but a real date exists
    expect(batch.cookies[5]?.expirationDate).toBe(FUTURE);
    expect(batch.cookies[6]?.storeId).toBe('0');
  });

  it('expiration of the wrong type is rejected: string epoch, and 1e999 which JSON.parse yields as Infinity', () => {
    const stringEpoch = parseJsonCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: '1893456000' }]),
    );
    expect(stringEpoch.cookies).toEqual([]);
    expect(stringEpoch.errors).toEqual([
      { index: 0, message: 'Expiration date must be a finite number.' },
    ]);

    // 1e999 is valid JSON syntax but parses to Infinity — the finite check
    // (importExportService.ts:263) catches it before any arithmetic.
    const infinite = parseJsonCookies(
      '[{"name":"b","domain":"example.com","expirationDate":1e999}]',
    );
    expect(infinite.cookies).toEqual([]);
    expect(infinite.errors).toEqual([
      { index: 0, message: 'Expiration date must be a finite number.' },
    ]);
  });

  it('expirationDate: -0 parses as a persistent cookie but the engine rejects it as pre-epoch', () => {
    const parsed = parseJsonCookies('[{"name":"a","domain":"example.com","expirationDate":-0}]');
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]?.session).toBe(false);
    expect(Object.is(parsed.cookies[0]?.expirationDate, -0)).toBe(true);

    const batch = importCookies(
      '[{"name":"a","domain":"example.com","expirationDate":-0}]',
      { nowMs: NOW_MS },
    );
    expect(batch.cookies).toEqual([]);
    expect(batch.errors[0]?.message).toMatch(/after the epoch/);
  });

  it('fractional epoch seconds survive parse, engine validation, and an export round-trip verbatim', () => {
    const text = '[{"name":"a","domain":"example.com","expirationDate":1893456000.75}]';
    const parsed = parseJsonCookies(text);
    expect(parsed.cookies[0]?.expirationDate).toBe(1893456000.75);

    const batch = importCookies(text, { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(1893456000.75);
    expect(exportJsonCookies(batch.cookies)).toContain('1893456000.75');
  });
});

describe('json attacks: epoch thresholds', () => {
  it('the ms boundary is exclusive: exactly 1e11 stays seconds; 1e11+1 is treated as ms and lands in 1973', () => {
    const parse = (v: number): number | undefined =>
      parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: v }]))
        .cookies[0]?.expirationDate;
    expect(parse(1e11)).toBe(1e11);
    // Parse emits RAW epochs — the >1e11 ms heuristic belongs to the engine,
    // so the parse layer never divides (single normalization, no double).
    expect(parse(1e11 + 1)).toBe(1e11 + 1);
    expect(parse(1e11 - 1)).toBe(1e11 - 1);

    const exact = importCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: 1e11 }]),
      { nowMs: NOW_MS },
    );
    expect(exact.errors).toEqual([]);
    expect(exact.warnings).toEqual([]);
    expect(exact.cookies[0]?.expirationDate).toBe(1e11);

    const justOver = importCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: 1e11 + 1 }]),
      { nowMs: NOW_MS },
    );
    expect(justOver.errors[0]?.message).toMatch(/already in the past/);
    expect(justOver.cookies).toEqual([]);

    const justUnder = importCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: 1e11 - 1 }]),
      { nowMs: NOW_MS },
    );
    expect(justUnder.errors).toEqual([]);
  });

  it('pins the parse layer: expires 1e308 is emitted raw (no division at parse time)', () => {
    const parsed = parseJsonCookies('[{"name":"a","domain":"example.com","expires":1e308}]');
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]?.expirationDate).toBe(1e308);
  });

  it('the huge epoch is divided by 1000 EXACTLY ONCE through importCookies (single normalization)', () => {
    // The engine (applyAutoFixes) is the ONLY normalization pass: parse emits
    // raw, so 1e308 "ms" lands as 1e305 s — not the old double-divided ~1e302.
    const batch = importCookies(
      '[{"name":"huge","domain":"example.com","expires":1e308}]',
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
    const exp = batch.cookies[0]?.expirationDate as number;
    expect(Number.isFinite(exp)).toBe(true);
    expect(exp).toBeGreaterThan(1e304); // a single pass leaves ~1e305
    expect(exp).toBeLessThan(1e306);
    expect(batch.warnings.join(' ')).toMatch(/milliseconds/);
  });

  it('a millisecond timestamp of 1.5e14 (year ~6723, a future date) imports as 1.5e11 seconds', () => {
    // Regression for the old double-normalization: parse emitted 1.5e11 s and
    // the engine re-divided to ~1974, rejecting a future date. With raw parse
    // emission the engine performs the one and only division.
    const batch = importCookies(
      JSON.stringify([{ name: 'far', domain: 'example.com', expires: 150_000_000_000_000 }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(150_000_000_000);
  });
});

describe('json attacks: duplicates and volume', () => {
  it('duplicate items (same name/domain/path) are both imported — no dedup — and both are exported', () => {
    const text = JSON.stringify([
      { name: 'dup', domain: 'example.com', path: '/', expirationDate: FUTURE },
      { name: 'dup', domain: 'example.com', path: '/', expirationDate: FUTURE },
    ]);
    const batch = importCookies(text, { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(2);
    expect(batch.cookies[0]).toEqual(batch.cookies[1]);
    expect(batch.cookies[0]).toMatchObject({ domain: '.example.com', hostOnly: false });
    expect(exportJsonCookies(batch.cookies).match(/"name": "dup"/g)).toHaveLength(2);
  });

  it('a 1000-item batch imports with exact per-item error indexes for the invalid entries', () => {
    const items: unknown[] = Array.from({ length: 1000 }, (_, i) => ({
      name: `k${i}`,
      domain: 'example.com',
      expirationDate: FUTURE,
    }));
    (items as Record<number, unknown>)[10] = { expirationDate: FUTURE }; // missing name
    (items as Record<number, unknown>)[500] = { name: 'nohost', expirationDate: FUTURE }; // no url/domain
    items[999] = 42; // not an object

    const batch = importCookies(JSON.stringify(items), { nowMs: NOW_MS });
    expect(batch.format).toBe('json');
    expect(batch.errors.map((e) => e.index)).toEqual([10, 500, 999]);
    expect(batch.cookies).toHaveLength(997);
    expect(batch.cookies[0]?.name).toBe('k0');
    expect(batch.cookies[9]?.name).toBe('k9');
    expect(batch.cookies[10]?.name).toBe('k11'); // item 10 was dropped
    expect(batch.cookies[996]?.name).toBe('k998');
  });
});

describe('json attacks: names and values', () => {
  it('a whitespace-only name parses (parse* skips the engine) but importCookies rejects it twice over', () => {
    const parsed = parseJsonCookies('[{"name":"   ","domain":"example.com"}]');
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]?.name).toBe('   ');

    const batch = importCookies('[{"name":"   ","domain":"example.com"}]', { nowMs: NOW_MS });
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/must not start or end with whitespace/);
    expect(batch.errors[0]?.message).toMatch(/must not contain whitespace/);
  });

  it('a 300-char name imports cleanly; a 4200-char name imports with the byte-budget warning', () => {
    const ok = importCookies(
      JSON.stringify([{ name: 'k'.repeat(300), domain: 'example.com', expirationDate: FUTURE }]),
      { nowMs: NOW_MS },
    );
    expect(ok.errors).toEqual([]);
    expect(ok.warnings).toEqual([]);
    expect(ok.cookies[0]?.name).toHaveLength(300);

    const huge = importCookies(
      JSON.stringify([{ name: 'x'.repeat(4200), domain: 'example.com', expirationDate: FUTURE }]),
      { nowMs: NOW_MS },
    );
    expect(huge.errors).toEqual([]);
    expect(huge.warnings.join(' ')).toMatch(/Cookie is 4200 bytes \(name \+ value\)/);
    expect(huge.warnings.join(' ')).toMatch(/over 4096 bytes/);
    expect(huge.cookies).toHaveLength(1);
  });

  it('JSON-control characters in name/value are escaped on export and round-trip byte-identically', () => {
    const cookies: ScmCookie[] = [
      {
        name: 'ctl\u0007name',
        value: 'a\u0000b\u001fc',
        domain: '.example.com',
        path: '/',
        hostOnly: false,
        httpOnly: false,
        secure: false,
        session: true,
        sameSite: 'lax',
        storeId: '0',
      },
    ];
    const first = exportJsonCookies(cookies);
    const imported = importCookies(first, { nowMs: NOW_MS });
    expect(imported.errors).toEqual([]);
    expect(imported.warnings.join(' ')).toMatch(/Name contains control characters/);
    expect(imported.warnings.join(' ')).toMatch(/Value contains control characters/);
    expect(imported.cookies[0]?.name).toBe('ctl\u0007name');
    expect(imported.cookies[0]?.value).toBe('a\u0000b\u001fc');
    expect(exportJsonCookies(imported.cookies)).toBe(first);
  });

  it('a lone surrogate value survives verbatim; byteLength counts it as 3 bytes (U+FFFD replacement)', () => {
    const text = JSON.stringify([{ name: 'surr', domain: 'example.com', value: '\uD800' }]);
    const parsed = parseJsonCookies(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]?.value.charCodeAt(0)).toBe(0xd800);

    const batch = importCookies(text, { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.warnings).toEqual([]); // U+D800 is neither a control nor a format character
    expect(batch.cookies[0]?.value.charCodeAt(0)).toBe(0xd800);
    expect(byteLength(batch.cookies[0]!.value)).toBe(3); // TextEncoder → EF BF BD

    // JSON.stringify emits a well-formed \ud800 escape, so the file stays
    // valid and the round-trip is lossless.
    const reimported = importCookies(exportJsonCookies(batch.cookies), { nowMs: NOW_MS });
    expect(reimported.errors).toEqual([]);
    expect(reimported.cookies[0]?.value.charCodeAt(0)).toBe(0xd800);
    expect(exportJsonCookies(reimported.cookies)).toBe(exportJsonCookies(batch.cookies));
  });

  it('byte-budget interplay: 1400 lone surrogates (3 bytes each) + 1-byte name trips the 4096 warning', () => {
    const batch = importCookies(
      JSON.stringify([
        { name: 'a', domain: 'example.com', value: '\uD800'.repeat(1400), expirationDate: FUTURE },
      ]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.warnings.join(' ')).toMatch(/Cookie is 4201 bytes/); // 1 (name) + 1400 × 3 (value)
    expect(batch.cookies).toHaveLength(1);
    expect(batch.cookies[0]?.value).toHaveLength(1400);
  });
});

describe('json attacks: url-based items', () => {
  it('userinfo and port are ignored; the host and path come from the URL', () => {
    const batch = parseJsonCookies(
      JSON.stringify([{ name: 'a', url: 'http://user:pass@example.com:8080/x' }]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      domain: 'example.com',
      path: '/x',
      secure: false,
      hostOnly: true,
    });
  });

  it('an IDN url is punycoded through the URL parser', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', url: 'https://münchen.de/' }]));
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ domain: 'xn--mnchen-3ya.de', secure: true });
  });

  it('a query or fragment in the url never leaks into the cookie path (no "?" / "#" orphan risk)', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'q', url: 'http://example.com/a?b' },
        { name: 'f', url: 'http://example.com/a#b' },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.path)).toEqual(['/a', '/a']);
  });

  it('a space in a url path is percent-encoded by the URL parser; the same raw path via `domain` is rejected', () => {
    const viaUrl = importCookies(
      JSON.stringify([{ name: 'a', url: 'http://example.com/a b' }]),
      { nowMs: NOW_MS },
    );
    expect(viaUrl.errors).toEqual([]);
    expect(viaUrl.cookies[0]?.path).toBe('/a%20b');

    const viaDomain = importCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', path: '/a b' }]),
      { nowMs: NOW_MS },
    );
    expect(viaDomain.cookies).toEqual([]);
    expect(viaDomain.errors[0]?.message).toMatch(/must not contain whitespace/);
  });

  it('ftp:// urls are silently accepted as plain insecure cookies (no scheme check — pinned, informational)', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', url: 'ftp://x/' }]));
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ domain: 'x', path: '/', secure: false, hostOnly: true });
  });

  it('an empty url falls back to the domain branch; a blank-but-nonempty url is an item error', () => {
    const fallback = parseJsonCookies(JSON.stringify([{ name: 'a', url: '', domain: 'example.com' }]));
    expect(fallback.errors).toEqual([]);
    expect(fallback.cookies[0]?.domain).toBe('.example.com');

    const blank = parseJsonCookies(JSON.stringify([{ name: 'a', url: '   ' }]));
    expect(blank.cookies).toEqual([]);
    expect(blank.errors[0]?.message).toMatch(/Invalid url/);
  });

  it('url wins over domain, path, and secure fields', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'a', url: 'https://url.example/', domain: 'ignored.example', path: '/z', secure: false },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      domain: 'url.example',
      path: '/',
      secure: true,
      hostOnly: true,
    });
  });
});

describe('json attacks: domain-based items', () => {
  it('dots-only domains (" . ", "..", ".") are per-item errors, not crashes', () => {
    // normalizeDomainInput returns '' for these (cookieService.ts:63-71 — the
    // URL parser accepts 'https://./' but the trailing-dot strip empties it),
    // and parseJsonItems (importExportService.ts:238-243) reports it.
    const items = [{ name: 'a', domain: ' . ' }, { name: 'b', domain: '..' }, { name: 'c', domain: '.' }];
    const parsed = parseJsonCookies(JSON.stringify(items));
    expect(parsed.cookies).toEqual([]);
    expect(parsed.errors.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(parsed.errors.every((e) => /Invalid domain/.test(e.message))).toBe(true);

    const batch = importCookies(JSON.stringify(items), { nowMs: NOW_MS });
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toHaveLength(3);
    expect(batch.errors.every((e) => !('line' in e))).toBe(true); // json errors carry no line
  });

  it('leading dot, no dot, trailing dot, and uppercase all normalize to ".example.com"', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'a', domain: '.example.com' },
        { name: 'b', domain: 'example.com' },
        { name: 'c', domain: 'example.com.' },
        { name: 'd', domain: 'EXAMPLE.COM' },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.domain)).toEqual([
      '.example.com',
      '.example.com',
      '.example.com',
      '.example.com',
    ]);
    expect(batch.cookies.every((c) => c.hostOnly === false)).toBe(true);
  });
});

describe('json attacks: session/expiration interplay', () => {
  it('an explicit session:false with expirationDate:null stays persistent and the engine errors on the missing date', () => {
    // The session field is only defaulted when ABSENT: an explicit false is
    // respected so the engine's "Persistent cookies need an expiration date"
    // error fires instead of silently reclassifying the cookie.
    const text =
      '[{"name":"a","domain":"example.com","expirationDate":null,"session":false}]';
    const parsed = parseJsonCookies(text);
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]?.session).toBe(false);
    expect(parsed.cookies[0]?.expirationDate).toBeUndefined();

    const batch = importCookies(text, { nowMs: NOW_MS });
    expect(batch.cookies).toEqual([]);
    expect(batch.errors[0]?.message).toMatch(/Persistent cookies need an expiration date/);
  });
});

describe('json attacks: importCookies routing edge cases', () => {
  it('a JSON array of scalars is still format "json" with one non-object error per entry', () => {
    const batch = importCookies('[1, "x"]', { nowMs: NOW_MS });
    expect(batch.format).toBe('json');
    expect(batch.errors.map((e) => e.index)).toEqual([0, 1]);
    expect(batch.errors.every((e) => /not a JSON object/.test(e.message))).toBe(true);
    expect(batch.cookies).toEqual([]);
  });

  it('the JSON literal "null" is not JSON-cookie input: format unknown, no errors, detection warning', () => {
    expect(importCookies('null', { nowMs: NOW_MS })).toEqual({
      format: 'unknown',
      cookies: [],
      errors: [],
      warnings: [
        'Could not detect the cookie format. Expected JSON, Netscape, or a cookie-header string.',
      ],
    });
  });

  it('a UTF-8 BOM before the JSON is tolerated (trim() strips U+FEFF)', () => {
    const batch = importCookies(
      '\uFEFF' + JSON.stringify([{ name: 'a', domain: 'example.com' }]),
      { nowMs: NOW_MS },
    );
    expect(batch.format).toBe('json');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.name).toBe('a');
  });

  it('a deeply nested JSON document cannot crash the parser: exactly one bounded error', () => {
    // Iterative JSON parsers (V8 ≥11) return a 100k-deep array whose only
    // entry is an array → one "not a JSON object" error; a stack-overflowing
    // parser would surface as "Invalid JSON". Both outcomes are bounded.
    const bomb = '['.repeat(100_000) + ']'.repeat(100_000);
    const batch = importCookies(bomb, { nowMs: NOW_MS });
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.index).toBe(0);
    expect(batch.errors[0]?.message).toMatch(/not a JSON object|Invalid JSON/);
  });
});

describe('json attacks: exportJsonCookies', () => {
  const base: ScmCookie = {
    name: 'base',
    value: 'v',
    domain: '.example.com',
    path: '/',
    hostOnly: false,
    httpOnly: false,
    secure: false,
    session: true,
    sameSite: 'lax',
    storeId: '0',
  };

  it('GAP: header-imported cookies (domain "") export as {"domain": ""} which can never re-import', () => {
    // parseHeaderCookies emits host-only cookies with domain '' (the UI is
    // meant to assign the active site). exportJsonCookies faithfully writes
    // "domain": "" (importExportService.ts:713), but parseJsonItems requires
    // a NON-EMPTY url or domain (importExportService.ts:222-250), so every
    // re-import of such a file fails. The same shape breaks the Netscape
    // export (an empty first tab-field row that detectFormat will not even
    // classify as netscape). Pinned current behavior; a fix would need the
    // importer to accept host-only "" items or the exporter to skip/flag them.
    const headerBatch = parseHeaderCookies('a=1');
    expect(headerBatch.cookies[0]?.domain).toBe('');

    const exported = exportJsonCookies(headerBatch.cookies);
    expect(exported).toContain('"domain": ""');

    const reimported = importCookies(exported, { nowMs: NOW_MS });
    expect(reimported.format).toBe('json');
    expect(reimported.cookies).toEqual([]);
    expect(reimported.errors).toEqual([
      { index: 0, message: 'Cookie needs a "url" or a "domain".' },
    ]);
  });

  it('ordering is by code point: "B" < "Z" < "a"', () => {
    const mk = (name: string): ScmCookie => ({ ...base, name });
    const names = JSON.parse(exportJsonCookies([mk('a'), mk('B'), mk('Z')])).map(
      (c: { name: string }) => c.name,
    );
    expect(names).toEqual(['B', 'Z', 'a']);
  });

  it('unknown extra own properties on a cookie object are never exported', () => {
    const cookie = { ...base, junk: 'nope' } as ScmCookie;
    const out = exportJsonCookies([cookie]);
    expect(out).not.toContain('junk');
    const reimported = importCookies(out, { nowMs: NOW_MS });
    expect(reimported.errors).toEqual([]);
    expect(reimported.cookies[0]).toEqual(base);
  });
});
