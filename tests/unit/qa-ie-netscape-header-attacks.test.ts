import { describe, expect, it } from 'vitest';
import { parseHeaderCookies, parseNetscapeCookies } from '../../src/services/importExportService';

/**
 * Adversarial suite for parseNetscapeCookies + parseHeaderCookies: line-ending
 * tricks, field-count attacks, numeric overflow, and attribute-binding quirks.
 *
 * Pins marked "SOURCE BUG" demonstrate misbehavior via it.fails (green while
 * the defect exists, red once the source is fixed); pins marked "quirk"/"GAP"
 * pass today and name the defect or design tension they document.
 */

const NOW_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z
const NOW_S = NOW_MS / 1000;

describe('parseNetscapeCookies: line-ending and whitespace attacks', () => {
  it('handles CRLF, mixed CRLF/LF, and a final line without a newline', () => {
    const batch = parseNetscapeCookies(
      '.example.com\tTRUE\t/\tFALSE\t1700000000\tsid\tabc\r\n# comment\r\nexample.com\tTRUE\t/\tFALSE\t0\tn\tv',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(2);
    expect(batch.cookies[0]).toMatchObject({ name: 'sid', domain: '.example.com' });
    expect(batch.cookies[1]).toMatchObject({ name: 'n', session: true });
  });

  it('silently skips a line made of only tabs (no cookie, no error)', () => {
    const batch = parseNetscapeCookies('\t\t\t\t\nexample.com\tTRUE\t/\tFALSE\t0\tn\tv\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
  });

  it('counts a trailing tab as an 8th empty field and rejects the row', () => {
    // The tab-split count is authoritative: an 8th tab field — even an empty
    // trailing one — trips "a value cannot contain a tab" and line-errors.
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tn\tv\t\n');
    expect(batch.errors).toEqual([
      { index: 1, line: 1, message: 'Expected 7 fields, got 8.' },
    ]);
    expect(batch.cookies).toEqual([]);
  });

  it('keeps a bare CR inside the value (only CRLF/LF is a line break)', () => {
    // A mid-value \r is not a line separator, so it survives into the value;
    // the engine only flags the control character as a warning at import time.
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tn\tv\rmid');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.value).toBe('v\rmid');
  });
});

describe('parseNetscapeCookies: field-count attacks', () => {
  it('joins every space-separated field after the 6th into the value', () => {
    const batch = parseNetscapeCookies('example.com TRUE / FALSE 0 name v w x');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'name', value: 'v w x' });
  });

  it('errors on a tab-delimited row with <7 fields (no whitespace rescue — it silently shifts columns)', () => {
    // The whitespace fallback only applies to lines with NO tab at all: a tab
    // row with 5 fields re-split on whitespace produced {name:'n', value:'v'}
    // from what is really a 5-column malformed row — silent corruption.
    const batch = parseNetscapeCookies('example.com\tTRUE / FALSE\t0\tn\tv');
    expect(batch.errors).toEqual([
      { index: 1, line: 1, message: 'Expected 7 fields, got 5.' },
    ]);
    expect(batch.cookies).toEqual([]);
  });

  it('errors on #HttpOnly_ rows with the wrong column count after the prefix strip', () => {
    const batch = parseNetscapeCookies('#HttpOnly_example.com\tTRUE\t/\tFALSE\t0\tn\n');
    expect(batch.errors).toEqual([{ index: 1, line: 1, message: 'Expected 7 fields, got 6.' }]);
    expect(batch.cookies).toEqual([]);
  });

  it('errors on the bare literal "#HttpOnly_" (blank after the prefix strip)', () => {
    const batch = parseNetscapeCookies('#HttpOnly_\n');
    expect(batch.errors).toEqual([{ index: 1, line: 1, message: 'Expected 7 fields, got 1.' }]);
    expect(batch.cookies).toEqual([]);
  });

  it('errors on a "#HttpOnly_"-prefixed line that is not data (unlike a plain comment)', () => {
    // detectFormat treats this line as unknown, but the forced-format parser
    // always reads "#HttpOnly_" as data — so comment-looking text line-errors.
    const batch = parseNetscapeCookies('#HttpOnly_ just a note\n');
    expect(batch.errors).toEqual([{ index: 1, line: 1, message: 'Expected 7 fields, got 3.' }]);
  });

  it('skips comment lines that look like data rows', () => {
    const batch = parseNetscapeCookies(
      '# example.com  TRUE / FALSE 0 n v\n#\texample.com\tTRUE\t/\tFALSE\t0\tn\tv\n',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toEqual([]);
  });
});

describe('parseNetscapeCookies: field-content attacks', () => {
  it('errors on an empty boolean field (double tab after the domain)', () => {
    // The domain is field 0, so a mid-row empty field can only empty the flag
    // column — an empty DOMAIN is only reachable as a leading tab (covered by
    // importExport.netscape.test.ts).
    const batch = parseNetscapeCookies('example.com\t\t/\tFALSE\t0\tn\tv\n');
    expect(batch.errors).toEqual([
      { index: 1, line: 1, message: 'includeSubdomains must be TRUE or FALSE, got "".' },
    ]);
    expect(batch.cookies).toEqual([]);
  });

  it('rejects a domain of only a dot', () => {
    const batch = parseNetscapeCookies('.\tTRUE\t/\tFALSE\t0\tn\tv\n');
    expect(batch.errors).toEqual([{ index: 1, line: 1, message: 'Invalid domain ".".' }]);
  });

  it('strips trailing dots from domains (leading+trailing dot stays a domain cookie)', () => {
    const batch = parseNetscapeCookies(
      ['example.com.\tTRUE\t/\tFALSE\t0\tn\tv', '.example.com.\tTRUE\t/\tFALSE\t0\tn2\tv2'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ domain: 'example.com', hostOnly: true });
    expect(batch.cookies[1]).toMatchObject({ domain: '.example.com', hostOnly: false });
  });

  it('lowercases uppercase domains through the URL parser', () => {
    const batch = parseNetscapeCookies(
      ['EXAMPLE.COM\tTRUE\t/\tFALSE\t0\tn\tv', '.EXAMPLE.COM\tTRUE\t/\tFALSE\t0\tn2\tv2'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.domain)).toEqual(['example.com', '.example.com']);
  });

  it('accepts numeric TRUE/FALSE flags (1/0) but never consults the flag column', () => {
    // includeSubdomains is validated and then ignored: the leading dot alone
    // decides hostOnly (the dot "wins", documented at
    // src/services/importExportService.ts:395-397).
    const batch = parseNetscapeCookies(
      [
        'example.com\t1\t/\t0\t1700000000\tn\tv', // numeric flags accepted
        '.example.com\tFALSE\t/\tFALSE\t0\tn2\tv2', // flag FALSE, dot -> domain cookie
        'example.com\tTRUE\t/\tFALSE\t0\tn3\tv3', // flag TRUE, no dot -> host-only
      ].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ secure: false, hostOnly: true });
    expect(batch.cookies[1]).toMatchObject({ hostOnly: false });
    expect(batch.cookies[2]).toMatchObject({ hostOnly: true });
  });

  it('errors on fractional, NaN, empty, and plus-signed expirations', () => {
    const batch = parseNetscapeCookies(
      [
        'example.com\tTRUE\t/\tFALSE\t1.5\tn\tv',
        'example.com\tTRUE\t/\tFALSE\tNaN\tn\tv',
        'example.com\tTRUE\t/\tFALSE\t\tn\tv',
        'example.com\tTRUE\t/\tFALSE\t+5\tn\tv',
      ].join('\n'),
    );
    expect(batch.errors).toHaveLength(4);
    expect(
      batch.errors.every((e) => e.message.match(/Expiration must be epoch seconds/) !== null),
    ).toBe(true);
    expect(batch.cookies).toEqual([]);
  });

  it('emits a 20-digit expiration raw (1e20 s — the engine normalizes once on import)', () => {
    // The parse layer no longer applies the ms heuristic; the raw value flows
    // through and importCookies' engine pass performs the single /1000.
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t99999999999999999999\tn\tv\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      session: false,
      expirationDate: 99_999_999_999_999_999_999,
    });

    const imported = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t99999999999999999999\tn\tv\n');
    expect(imported.cookies[0]?.expirationDate).toBe(99_999_999_999_999_999_999);
  });

  it('treats "0" and zero-padded "00"/"000" as session cookies (numeric zero, not string compare)', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE\t/\tFALSE\t0\tn1\tv1', 'example.com\tTRUE\t/\tFALSE\t00\tn2\tv2', 'example.com\tTRUE\t/\tFALSE\t000\tn3\tv3'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.every((c) => c.session && c.expirationDate === undefined)).toBe(true);
  });

  it('keeps "=" inside values (no value splitting in Netscape rows)', () => {
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tk\tv=w=x\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'k', value: 'v=w=x' });
  });

  it('preserves a leading value space but loses the trailing one to the line trim', () => {
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tn\t padded \n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.value).toBe(' padded');
  });

  it('keeps duplicate names on different paths (parse does not dedupe)', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE\t/a\tFALSE\t0\tsid\tv1', 'example.com\tTRUE\t/b\tFALSE\t0\tsid\tv2'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.path}|${c.name}=${c.value}`)).toEqual(['/a|sid=v1', '/b|sid=v2']);
  });
});

describe('parseNetscapeCookies: demonstrated source bugs', () => {
  // Both tests use it.fails so the suite stays green while the defect exists;
  // they turn red when the source is fixed (the marker should then be removed).

  it('a tab-delimited row with 6 fields errors instead of being re-split on whitespace', () => {
    // Regression for the old whitespace-rescue: re-splitting shifted every
    // column and emitted { name: 'my', value: 'name' } with no error. Tab rows
    // are strict; the whitespace fallback only applies to tab-free lines.
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t1700000000\tmy name');
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/Expected 7 fields, got 6/);
    expect(batch.cookies).toEqual([]);
  });

  it('a 400-digit expiration overflows to Infinity and is rejected as a line error', () => {
    // Regression for the old Infinity leak: Number('9'.repeat(400)) is
    // infinite but /^\d+$/ accepted it; non-finite epochs now line-error like
    // any other garbage instead of leaking into the parsed cookie.
    const batch = parseNetscapeCookies(`example.com\tTRUE\t/\tFALSE\t${'9'.repeat(400)}\tn\tv`);
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/Expiration must be epoch seconds/);
    expect(batch.cookies).toEqual([]);
  });
});

describe('parseHeaderCookies: structural attacks', () => {
  it('tolerates multiple spaces between pairs', () => {
    const batch = parseHeaderCookies('a=1;  b=2;   c=3');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.name)).toEqual(['a', 'b', 'c']);
  });

  it('splits multi-line pastes into independent cookies (per-line "Cookie:" prefix stripped)', () => {
    // Regression for the old glue bug: 'Cookie: a=1\nCookie: b=2' parsed as
    // one cookie with value '1\nCookie: b=2'. Each line now parses
    // independently with its own attribute scope.
    const batch = parseHeaderCookies('Cookie: a=1\nCookie: b=2');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['a=1', 'b=2']);
  });

  it('parses a bare "Cookie:" prefix as an empty batch', () => {
    const batch = parseHeaderCookies('Cookie:');
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toEqual([]);
  });

  it('pins quoted values: a semicolon inside quotes still splits the header', () => {
    // 'k="v;w"' -> segments ['k="v', 'w"']. The pair keeps the stray opening
    // quote and the tail becomes an unrecognized-attribute error. A quoted ";"
    // is unrepresentable, which matches the RFC 6265 cookie-value grammar
    // (cookie-octet excludes ";") — pinned so a quote-aware rewrite is a
    // conscious decision.
    const batch = parseHeaderCookies('k="v;w"');
    expect(batch.cookies).toEqual([expect.objectContaining({ name: 'k', value: '"v' })]);
    // The message embeds the raw segment, including its trailing quote:
    // Unrecognized attribute "w"".
    expect(batch.errors).toEqual([{ index: 0, message: 'Unrecognized attribute "w"".' }]);
  });

  it('keeps balanced quotes verbatim (Chrome preserves quotes in stored values)', () => {
    const batch = parseHeaderCookies('k="v"');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.value).toBe('"v"');
  });

  it('keeps percent-encoding verbatim', () => {
    const batch = parseHeaderCookies('k=a%2Cb%3Fc');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.value).toBe('a%2Cb%3Fc');
  });

  it('accepts an empty value ("k=")', () => {
    const batch = parseHeaderCookies('k=');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'k', value: '', session: true });
  });

  it('rejects a bare name without "=" as an unrecognized attribute', () => {
    const batch = parseHeaderCookies('k');
    expect(batch.errors).toEqual([{ index: 0, message: 'Unrecognized attribute "k".' }]);
    expect(batch.cookies).toEqual([]);
  });

  it('binds SECURE/httponly in any case to the preceding pair', () => {
    const batch = parseHeaderCookies('a=1; SECURE; httponly');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'a', secure: true, httpOnly: true });
  });
});

describe('parseHeaderCookies: attribute binding (no leak into following pairs)', () => {
  it('binds Secure only to the immediately preceding pair', () => {
    const batch = parseHeaderCookies('a=1; Secure; b=2');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'a', secure: true });
    expect(batch.cookies[1]).toMatchObject({ name: 'b', secure: false });
  });

  it('binds SameSite only to the immediately preceding pair', () => {
    const batch = parseHeaderCookies('a=1; SameSite=Strict; b=2');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'a', sameSite: 'strict' });
    expect(batch.cookies[1]).toMatchObject({ name: 'b', sameSite: 'unspecified' });
  });

  it('parses a leading "="-form attribute spelling as an ordinary cookie pair', () => {
    // 'Domain=.x.com' as the FIRST segment is a cookie named "Domain" — the
    // attribute binding only applies when a preceding pair exists.
    const batch = parseHeaderCookies('Domain=.x.com; a=1');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['Domain=.x.com', 'a=1']);
    expect(batch.cookies[1]).toMatchObject({ name: 'a', domain: '', hostOnly: true });
  });

  it('lets a later Max-Age override an earlier Expires for the same pair', () => {
    const batch = parseHeaderCookies('a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Max-Age=60', {
      nowMs: NOW_MS,
    });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ session: false, expirationDate: NOW_S + 60 });
  });

  it('maps SameSite spellings case-insensitively and unknown values silently to unspecified', () => {
    // 'NoNe'/'LAX' normalize; garbage maps to 'unspecified' with no error or
    // warning — deliberate leniency, pinned here.
    const batch = parseHeaderCookies('a=1; SameSite=NoNe; b=2; SameSite=LAX; c=3; SameSite=banana');
    expect(batch.errors).toEqual([]);
    expect(batch.warnings).toEqual([]);
    expect(batch.cookies.map((c) => c.sameSite)).toEqual(['no_restriction', 'lax', 'unspecified']);
  });
});

describe('parseHeaderCookies: attribute value attacks', () => {
  it('normalizes every Domain spelling to a leading-dot domain cookie', () => {
    const batch = parseHeaderCookies(
      'a=1; Domain=.example.com; b=2; Domain=example.com; c=3; Domain=example.com.; d=4; Domain=EXAMPLE.COM',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.name}|${c.domain}|${c.hostOnly}`)).toEqual([
      'a|.example.com|false',
      'b|.example.com|false',
      'c|.example.com|false',
      'd|.example.com|false',
    ]);
  });

  it('errors on a dots-only Domain and drops the pair', () => {
    const batch = parseHeaderCookies('a=1; Domain=..');
    expect(batch.errors).toEqual([{ index: 0, message: 'Invalid Domain "..".' }]);
    expect(batch.cookies).toEqual([]);
  });

  it('keeps Path=/a/b and defaults an empty "Path=" to "/"', () => {
    const batch = parseHeaderCookies('a=1; Path=/a/b; b=2; Path=');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.path).toBe('/a/b');
    expect(batch.cookies[1]?.path).toBe('/');
  });

  it('parses an all-lowercase Expires date', () => {
    const batch = parseHeaderCookies('a=1; Expires=wed, 21 oct 2026 07:28:00 gmt');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(
      Math.floor(Date.parse('Wed, 21 Oct 2026 07:28:00 GMT') / 1000),
    );
  });

  it('honors explicit numeric and named zones (+0100, UTC, EST)', () => {
    const batch = parseHeaderCookies(
      [
        'a=1; Expires=Wed, 21 Oct 2026 07:28:00 +0100',
        'b=2; Expires=Wed, 21 Oct 2026 07:28:00 UTC',
        'c=3; Expires=Wed, 21 Oct 2026 07:28:00 EST',
      ].join('; '),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.expirationDate)).toEqual([1792564080, 1792567680, 1792585680]);
  });

  it('maps a two-digit year through the legacy parser (26 -> 2026)', () => {
    // V8's legacy parser maps '26' to 2026; pinned against the canonical
    // 4-digit date so a runtime change breaks loudly.
    const batch = parseHeaderCookies('a=1; Expires=Wed, 21 Oct 26 07:28:00 GMT');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(
      Math.floor(Date.parse('Wed, 21 Oct 2026 07:28:00 GMT') / 1000),
    );
  });

  it('parses the RFC 850 dashed format', () => {
    const batch = parseHeaderCookies('a=1; Expires=Wednesday, 21-Oct-26 07:28:00 GMT');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(1792567680);
  });

  it('warns on an unparseable Expires and imports as a session cookie', () => {
    const batch = parseHeaderCookies('a=1; Expires=not a date');
    expect(batch.errors).toEqual([]);
    expect(batch.warnings[0]).toMatch(/unparseable Expires date "not a date"/);
    expect(batch.cookies[0]).toMatchObject({ session: true, expirationDate: undefined });
  });

  it('legacy-parses "Expires=0" as year 2000 (not the epoch) and keeps epoch-zero explicit', () => {
    // V8's legacy parser reads '0' as 2000-01-01 LOCAL — the expectation is
    // computed inline so the pin is timezone-proof. Import will reject both
    // rows as already expired; parse-level just reports the raw date.
    const batch = parseHeaderCookies('a=1; Expires=0; b=2; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(batch.errors).toEqual([]);
    expect(batch.warnings).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      session: false,
      expirationDate: Math.floor(Date.parse('0') / 1000),
    });
    expect(batch.cookies[1]).toMatchObject({ session: false, expirationDate: 0 });
  });

  it('accepts a huge Max-Age verbatim (expiration = now + value)', () => {
    // 99999999999999 passes /^-?\d+$/ and the parse stores now + value; the
    // millisecond-heuristic re-interpretation only happens later, in
    // importCookies' engine pass.
    const batch = parseHeaderCookies('a=1; Max-Age=99999999999999', { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      session: false,
      expirationDate: NOW_S + 99_999_999_999_999,
    });
  });

  it('rejects a plus-signed Max-Age and keeps the pair as a session cookie', () => {
    const batch = parseHeaderCookies('a=1; Max-Age=+60', { nowMs: NOW_MS });
    expect(batch.errors).toEqual([
      { index: 0, message: 'Max-Age must be a positive integer, got "+60".' },
    ]);
    expect(batch.cookies[0]).toMatchObject({ name: 'a', session: true });
  });
});

describe('parseHeaderCookies: cookie names that collide with attribute names (GAP pin)', () => {
  it('parses a cookie literally named "domain" as the first segment (attribute binding needs a pair)', () => {
    // Regression for the old attribute-swallowing: 'domain=example.com' with
    // no preceding pair was rejected as a dangling attribute. Real-world SSO/
    // ad-tech cookies named 'domain' now import.
    const batch = parseHeaderCookies('domain=example.com');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toEqual([
      expect.objectContaining({ name: 'domain', value: 'example.com', hostOnly: true, domain: '' }),
    ]);
  });

  it('swallows a following cookie named "path" into the previous pair', () => {
    const batch = parseHeaderCookies('a=1; path=/admin');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toEqual([expect.objectContaining({ name: 'a', path: '/admin' })]);
  });

  it('parses "secure=1" as a pair (attributes only bind when bare)', () => {
    const batch = parseHeaderCookies('a=1; secure=1');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['a=1', 'secure=1']);
    expect(batch.cookies[0]?.secure).toBe(false);
  });
});
