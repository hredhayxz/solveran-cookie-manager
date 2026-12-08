import { describe, expect, it } from 'vitest';
import { detectFormat, importCookies } from '../../src/services/importExportService';

const NOW_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z
const FUTURE = 1_900_000_000;

describe('importCookies: format routing', () => {
  it('warns on non-empty unrecognized input instead of returning a silent empty batch', () => {
    const batch = importCookies('this is not a cookie file', { nowMs: NOW_MS });
    expect(batch.format).toBe('unknown');
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toEqual([]);
    expect(batch.warnings).toEqual([
      'Could not detect the cookie format. Expected JSON, Netscape, or a cookie-header string.',
    ]);
  });

  it('returns an empty batch for empty input (still silent — there is nothing to report)', () => {
    const empty = importCookies('', { nowMs: NOW_MS });
    expect(empty.format).toBe('unknown');
    expect(empty.errors).toEqual([]);
    expect(empty.warnings).toEqual([]);
    const blank = importCookies('   \n ', { nowMs: NOW_MS });
    expect(blank.errors).toEqual([]);
    expect(blank.warnings).toEqual([]);
  });

  it('reports corrupt JSON as an Invalid JSON error instead of silently ignoring it', () => {
    const batch = importCookies('[{', { nowMs: NOW_MS });
    expect(batch.format).toBe('unknown');
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/Invalid JSON/);
  });

  it('imports a dot-less localhost Netscape row end to end (detection + engine)', () => {
    // Regression for the detection gap: curl-style localhost rows were
    // classified 'unknown' because the domain column needed a dot.
    const batch = importCookies('localhost\tTRUE\t/\tFALSE\t1900000000\tname\tvalue\n', {
      nowMs: NOW_MS,
    });
    expect(batch.format).toBe('netscape');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      name: 'name',
      value: 'value',
      domain: 'localhost',
      hostOnly: true,
      session: false,
      expirationDate: 1900000000,
    });
  });

  it('routes each format through its parser with engine validation', () => {
    expect(importCookies('a=1; b=2', { nowMs: NOW_MS }).format).toBe('header');
    expect(
      importCookies('.example.com\tTRUE\t/\tFALSE\t0\tn\tv\n', { nowMs: NOW_MS }).format,
    ).toBe('netscape');
    expect(
      importCookies(JSON.stringify([{ name: 'a', domain: 'example.com' }]), { nowMs: NOW_MS })
        .format,
    ).toBe('json');
  });
});

describe('importCookies: engine validation', () => {
  it('rejects expired cookies with per-item errors and does not import them', () => {
    const batch = importCookies(
      JSON.stringify([
        { name: 'fresh', domain: 'example.com', expirationDate: FUTURE },
        { name: 'stale', domain: 'example.com', expirationDate: 1_000_000_000 },
        { name: 'zero', domain: 'example.com', expirationDate: 0 },
        { name: 'negative', domain: 'example.com', expirationDate: -100 },
      ]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toHaveLength(3);
    expect(batch.errors.map((e) => e.index)).toEqual([1, 2, 3]);
    expect(batch.errors[0]?.message).toMatch(/already in the past/);
    // 0 and negative dates are rejected as pre-epoch values.
    expect(batch.errors[1]?.message).toMatch(/after the epoch/);
    expect(batch.errors[2]?.message).toMatch(/after the epoch/);
    expect(batch.cookies.map((c) => c.name)).toEqual(['fresh']);
  });

  it('upgrades an insecure SameSite=None cookie to Secure on import', () => {
    const batch = importCookies(
      JSON.stringify([{ name: 'none', domain: 'example.com', sameSite: 'None', secure: false }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.warnings.join(' ')).toMatch(/SameSite=None requires Secure/);
    expect(batch.cookies[0]?.secure).toBe(true);
    expect(batch.cookies[0]?.sameSite).toBe('no_restriction');
  });

  it('normalizes millisecond expirations to seconds', () => {
    const batch = importCookies(
      JSON.stringify([{ name: 'ms', domain: 'example.com', expires: 1_893_456_000_000 }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(1_893_456_000);
  });

  it('blocks __Host- violations with item errors', () => {
    const batch = importCookies(
      JSON.stringify([{ name: '__Host-bad', domain: 'example.com', path: '/app', secure: true }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/__Host-/);
    expect(batch.cookies).toEqual([]);
  });

  it('blocks malformed paths with item errors', () => {
    const batch = importCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', path: 'no-slash' }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/must start with "/);
  });

  it('netscape validation errors keep their line numbers', () => {
    const batch = importCookies(
      [
        'example.com\tTRUE\t/\tFALSE\t0\tok\tv',
        'example.com\tTRUE\t/app\tFALSE\t0\t__Host-bad\tv',
      ].join('\n'),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]).toMatchObject({ index: 2, line: 2 });
  });

  it('partial batch: 7 valid + 3 invalid imports 7 and reports exactly 3', () => {
    const items = [];
    for (let i = 0; i < 7; i++) {
      items.push({ name: `good${i}`, domain: 'example.com', expirationDate: FUTURE });
    }
    items.push({ domain: 'example.com', expirationDate: FUTURE }); // missing name
    items.push({ name: 'nohost', expirationDate: FUTURE }); // missing domain/url
    items.push(42); // not an object
    const batch = importCookies(JSON.stringify(items), { nowMs: NOW_MS });
    expect(batch.errors.map((e) => e.index)).toEqual([7, 8, 9]);
    expect(batch.cookies).toHaveLength(7);
    expect(batch.cookies.every((c) => c.name.startsWith('good'))).toBe(true);
  });

  it('header imports without a Domain get no unrelated-domain warning (no site context)', () => {
    const batch = importCookies('a=1; Domain=other.example', { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.warnings.join(' ')).not.toMatch(/unrelated/);
    expect(batch.cookies[0]?.domain).toBe('.other.example');
  });

  it('prefixes validation warnings with the item identity', () => {
    const longValue = 'x'.repeat(5000);
    const batch = importCookies(
      JSON.stringify([{ name: 'big', domain: 'example.com', value: longValue }]),
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.warnings.join(' ')).toMatch(/item 1 "big": Cookie is \d+ bytes/);
  });

  it('detects a netscape file whose rows use expired dates', () => {
    expect(
      detectFormat('example.com\tTRUE\t/\tFALSE\t1000000000\tstale\tv'),
    ).toBe('netscape');
    const batch = importCookies('example.com\tTRUE\t/\tFALSE\t1000000000\tstale\tv\n', {
      nowMs: NOW_MS,
    });
    expect(batch.errors).toEqual([
      { index: 1, line: 1, message: expect.stringMatching(/already in the past/) },
    ]);
  });
});
