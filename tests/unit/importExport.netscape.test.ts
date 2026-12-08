import { describe, expect, it } from 'vitest';
import { parseNetscapeCookies } from '../../src/services/importExportService';

const HEADER = '# Netscape HTTP Cookie File\n# This is a generated file! Do not edit.\n\n';

describe('parseNetscapeCookies: structure', () => {
  it('parses with the standard header', () => {
    const batch = parseNetscapeCookies(
      `${HEADER}.example.com\tTRUE\t/\tFALSE\t1700000000\tsid\tabc\n`,
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      name: 'sid',
      value: 'abc',
      domain: '.example.com',
      path: '/',
      secure: false,
      httpOnly: false,
      hostOnly: false,
      session: false,
      expirationDate: 1700000000,
      sameSite: 'unspecified',
    });
  });

  it('parses without any header', () => {
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tn\tv\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
  });

  it('skips blank and plain-comment lines', () => {
    const batch = parseNetscapeCookies(
      '\n# comment one\n\n   \n# another\nexample.com\tTRUE\t/\tFALSE\t0\tn\tv\n',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
  });

  it('treats #HttpOnly_ rows as http-only cookies', () => {
    const batch = parseNetscapeCookies(
      '#HttpOnly_example.com\tTRUE\t/\tTRUE\t1700000000\tsid\tabc\n',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ httpOnly: true, secure: true, name: 'sid' });
  });

  it('parses multi-space-delimited rows', () => {
    const batch = parseNetscapeCookies('example.com  TRUE  /  FALSE  1700000000  name  value\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ name: 'name', value: 'value' });
  });
});

describe('parseNetscapeCookies: line errors carry line numbers', () => {
  it('errors on wrong column counts (2, 3, 5 fields)', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE', 'example.com\tTRUE\t/\t', 'a\tb\tc\td\te'].join('\n'),
    );
    expect(batch.errors.map((e) => e.line)).toEqual([1, 2, 3]);
    expect(batch.errors.every((e) => e.message.match(/Expected 7 fields/) !== null)).toBe(true);
    expect(batch.cookies).toEqual([]);
  });

  it('errors on more than 7 tab-separated fields (values cannot contain tabs)', () => {
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tn\tv\textra\n');
    expect(batch.errors).toEqual([
      { index: 1, line: 1, message: 'Expected 7 tab-separated fields, got 8.' },
    ]);
  });

  it('reports errors with the correct 1-based line number mid-file', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE\t/\tFALSE\t0\tok\tv', 'broken line here', 'example.com\tTRUE\t/\tFALSE\t0\tok2\tv2'].join('\n'),
    );
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]).toMatchObject({ index: 2, line: 2 });
    expect(batch.errors[0]?.message).toMatch(/Expected 7 fields/);
    expect(batch.cookies).toHaveLength(2);
  });

  it('errors on garbage booleans and garbage expirations', () => {
    const batch = parseNetscapeCookies(
      [
        'example.com\tMAYBE\t/\tFALSE\t0\tn\tv',
        'example.com\tTRUE\t/\tPERHAPS\t0\tn\tv',
        'example.com\tTRUE\t/\tFALSE\tsoon\tn\tv',
        'example.com\tTRUE\t/\tFALSE\t-5\tn\tv',
      ].join('\n'),
    );
    expect(batch.errors).toHaveLength(4);
    expect(batch.errors[0]?.message).toMatch(/includeSubdomains must be TRUE or FALSE/);
    expect(batch.errors[1]?.message).toMatch(/secure must be TRUE or FALSE/);
    expect(batch.errors[2]?.message).toMatch(/Expiration must be epoch seconds/);
    expect(batch.errors[3]?.message).toMatch(/Expiration must be epoch seconds/);
    expect(batch.errors.map((e) => e.line)).toEqual([1, 2, 3, 4]);
  });

  it('errors on empty domains and empty names', () => {
    const batch = parseNetscapeCookies('\tTRUE\t/\tFALSE\t0\tn\tv\nexample.com\tTRUE\t/\tFALSE\t0\t\tv\n');
    expect(batch.errors).toHaveLength(2);
    expect(batch.errors[0]?.message).toMatch(/Domain is required/);
    expect(batch.errors[1]?.message).toMatch(/name is required/);
  });

  it('errors on domains that are not valid hostnames', () => {
    // Tab-split keeps the space-containing first field whole; it is not a
    // parseable hostname, so the line is rejected.
    const batch = parseNetscapeCookies('not a domain\tTRUE\t/\tFALSE\t0\tn\tv\n');
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/Invalid domain/);
  });
});

describe('parseNetscapeCookies: field semantics', () => {
  it('treats expiration "*" and "0" as session cookies', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE\t/\tFALSE\t*\tn1\tv1', 'example.com\tTRUE\t/\tFALSE\t0\tn2\tv2'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.session)).toEqual([true, true]);
    expect(batch.cookies.every((c) => c.expirationDate === undefined)).toBe(true);
  });

  it('accepts TRUE/FALSE in any case', () => {
    const batch = parseNetscapeCookies(
      'example.com\ttrue\t/\ttrue\t1700000000\tn\tv\n.example.com\tFalse\t/\tfalse\t1700000000\tn2\tv2\n',
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.secure)).toEqual([true, false]);
  });

  it('keeps values that contain spaces (tab-delimited rows preserve them exactly)', () => {
    const batch = parseNetscapeCookies('example.com\tTRUE\t/\tFALSE\t0\tname\thello world  again\n');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.value).toBe('hello world  again');
  });

  it('maps a leading-dot domain to a domain cookie and a bare domain to host-only', () => {
    const batch = parseNetscapeCookies(
      ['.example.com\tTRUE\t/\tFALSE\t0\tdomain\tv', 'sub.example.com\tFALSE\t/app\tTRUE\t0\thost\tv'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({ domain: '.example.com', hostOnly: false });
    expect(batch.cookies[1]).toMatchObject({ domain: 'sub.example.com', hostOnly: true, path: '/app' });
  });

  it('preserves unicode and emoji values byte-for-byte', () => {
    const batch = parseNetscapeCookies(
      ['example.com\tTRUE\t/\tFALSE\t0\tu\tdonnées café', 'example.com\tTRUE\t/\tFALSE\t0\te\t🍪=1'].join('\n'),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.value)).toEqual(['données café', '🍪=1']);
  });

  it('defaults a missing path field shape correctly (path comes from column 3)', () => {
    const batch = parseNetscapeCookies('.example.com\tTRUE\t/deep/path/\tFALSE\t1700000000\tn\tv\n');
    expect(batch.cookies[0]?.path).toBe('/deep/path/');
  });
});
