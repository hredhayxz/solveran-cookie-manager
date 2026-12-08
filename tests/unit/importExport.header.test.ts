import { describe, expect, it } from 'vitest';
import { parseHeaderCookies } from '../../src/services/importExportService';

const NOW_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z

describe('parseHeaderCookies: pairs', () => {
  it('parses a single pair', () => {
    const batch = parseHeaderCookies('session=abc123');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      name: 'session',
      value: 'abc123',
      session: true,
      hostOnly: true,
      domain: '',
      path: '/',
      sameSite: 'unspecified',
      secure: false,
    });
  });

  it('parses multiple pairs', () => {
    const batch = parseHeaderCookies('a=1; b=2; c=3');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['a=1', 'b=2', 'c=3']);
    expect(batch.cookies.every((c) => c.session)).toBe(true);
  });

  it('strips a Cookie: prefix in any case', () => {
    for (const text of ['Cookie: a=1; b=2', 'cookie: a=1; b=2']) {
      const batch = parseHeaderCookies(text);
      expect(batch.errors).toEqual([]);
      expect(batch.cookies.map((c) => c.name)).toEqual(['a', 'b']);
    }
  });

  it('keeps values containing "=" intact (split at the first =)', () => {
    const batch = parseHeaderCookies('eq=a=b=c');
    expect(batch.cookies[0]).toMatchObject({ name: 'eq', value: 'a=b=c' });
  });

  it('preserves URL-encoded values verbatim', () => {
    const batch = parseHeaderCookies('enc=hello%20world%3Dx');
    expect(batch.cookies[0]?.value).toBe('hello%20world%3Dx');
  });

  it('skips trailing and repeated semicolons', () => {
    const batch = parseHeaderCookies('a=1;; b=2;;;');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.name)).toEqual(['a', 'b']);
  });

  it('trims names and values once', () => {
    const batch = parseHeaderCookies('  a = 1  ;  b =2');
    expect(batch.cookies.map((c) => `${c.name}=${c.value}`)).toEqual(['a=1', 'b=2']);
  });

  it('errors on an empty name', () => {
    const batch = parseHeaderCookies('=value');
    expect(batch.errors).toEqual([{ index: 0, message: 'Cookie name is required.' }]);
  });
});

describe('parseHeaderCookies: attributes on the preceding pair', () => {
  it('applies Secure and HttpOnly', () => {
    const batch = parseHeaderCookies('a=1; Secure; HttpOnly');
    expect(batch.cookies[0]).toMatchObject({ secure: true, httpOnly: true });
  });

  it('applies attribute matching case-insensitively', () => {
    const batch = parseHeaderCookies('a=1; secure; HTTPONLY');
    expect(batch.cookies[0]).toMatchObject({ secure: true, httpOnly: true });
  });

  it('maps SameSite spellings (None → no_restriction)', () => {
    const batch = parseHeaderCookies(
      'a=1; SameSite=Lax; b=2; SameSite=Strict; c=3; SameSite=None; d=4; SameSite=no_restriction; e=5; SameSite=unspecified',
    );
    expect(batch.cookies.map((c) => c.sameSite)).toEqual([
      'lax',
      'strict',
      'no_restriction',
      'no_restriction',
      'unspecified',
    ]);
  });

  it('applies Domain and Path', () => {
    const batch = parseHeaderCookies('a=1; Domain=.example.com; Path=/deep/path/');
    expect(batch.cookies[0]).toMatchObject({
      domain: '.example.com',
      hostOnly: false,
      path: '/deep/path/',
    });
  });

  it('parses Expires with the comma inside the date', () => {
    const batch = parseHeaderCookies('a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Secure');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      session: false,
      secure: true,
      expirationDate: Date.parse('Wed, 21 Oct 2026 07:28:00 GMT') / 1000,
    });
  });

  it('imports an unparseable Expires as a session cookie with a warning', () => {
    const batch = parseHeaderCookies('a=1; Expires=not-a-date');
    expect(batch.errors).toEqual([]);
    expect(batch.warnings[0]).toMatch(/unparseable Expires date/);
    expect(batch.cookies[0]).toMatchObject({ session: true, expirationDate: undefined });
  });

  it('computes expiration from Max-Age against the injected clock', () => {
    const batch = parseHeaderCookies('a=1; Max-Age=60', { nowMs: NOW_MS });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(NOW_MS / 1000 + 60);
    expect(batch.cookies[0]?.session).toBe(false);
  });

  it('errors on Max-Age=0, negative Max-Age, and garbage Max-Age', () => {
    const batch = parseHeaderCookies(
      'a=1; Max-Age=0; b=2; Max-Age=-5; c=3; Max-Age=soon',
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toHaveLength(3);
    expect(batch.errors.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(batch.errors.every((e) => e.message.match(/Max-Age must be a positive integer/) !== null)).toBe(true);
    expect(batch.cookies.map((c) => c.name)).toEqual(['a', 'b', 'c']); // pairs still parsed, Max-Age ignored
  });

  it('errors on a bare unrecognized attribute', () => {
    const batch = parseHeaderCookies('a=1; Partitioned');
    expect(batch.errors).toEqual([{ index: 0, message: 'Unrecognized attribute "Partitioned".' }]);
  });

  it('errors on attributes with no preceding cookie', () => {
    const batch = parseHeaderCookies('Secure; HttpOnly; a=1');
    expect(batch.errors).toHaveLength(2);
    expect(batch.errors[0]?.message).toMatch(/"Secure" has no preceding cookie/);
    expect(batch.errors[1]?.message).toMatch(/"HttpOnly" has no preceding cookie/);
    expect(batch.cookies).toHaveLength(1);
  });

  it('errors on an invalid Domain attribute', () => {
    const batch = parseHeaderCookies('a=1; Domain=not a domain');
    expect(batch.errors).toHaveLength(1);
    expect(batch.errors[0]?.message).toMatch(/Invalid Domain/);
    expect(batch.cookies).toEqual([]);
  });

  it('treats expired Expires dates as session-invalid at import time (engine validation)', () => {
    const batch = parseHeaderCookies('a=1; Expires=Wed, 21 Oct 2015 07:28:00 GMT', { nowMs: NOW_MS });
    // parse-level keeps the date; importCookies rejects it as expired.
    expect(batch.cookies[0]?.expirationDate).toBe(Date.parse('Wed, 21 Oct 2015 07:28:00 GMT') / 1000);
  });
});
