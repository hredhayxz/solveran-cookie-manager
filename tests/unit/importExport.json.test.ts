import { describe, expect, it } from 'vitest';
import { parseJsonCookies } from '../../src/services/importExportService';

const FUTURE = 1_900_000_000;

describe('parseJsonCookies: shapes', () => {
  it('parses an EditThisCookie-style array', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        {
          name: 'sid',
          value: 'abc',
          domain: '.example.com',
          path: '/',
          expirationDate: FUTURE,
          hostOnly: false,
          httpOnly: true,
          secure: true,
          session: false,
          sameSite: 'lax',
          storeId: '0',
        },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
    expect(batch.cookies[0]).toMatchObject({
      name: 'sid',
      value: 'abc',
      domain: '.example.com',
      path: '/',
      expirationDate: FUTURE,
      hostOnly: false,
      httpOnly: true,
      secure: true,
      session: false,
      sameSite: 'lax',
      storeId: '0',
    });
  });

  it('accepts a single JSON object as a one-cookie array', () => {
    const batch = parseJsonCookies('{"name":"a","domain":"example.com"}');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(1);
    expect(batch.cookies[0]?.name).toBe('a');
  });

  it('accepts an empty array with zero cookies and zero errors', () => {
    const batch = parseJsonCookies('[]');
    expect(batch.cookies).toEqual([]);
    expect(batch.errors).toEqual([]);
    expect(batch.warnings).toEqual([]);
  });

  it('reports corrupted JSON syntax as a single error', () => {
    for (const broken of ['[{', '{"name":', 'not json']) {
      const batch = parseJsonCookies(broken);
      expect(batch.errors).toHaveLength(1);
      expect(batch.errors[0]?.message).toMatch(/Invalid JSON/);
    }
  });

  it('rejects a non-object JSON root', () => {
    expect(parseJsonCookies('42').errors[0]?.message).toMatch(/Expected a JSON array/);
    expect(parseJsonCookies('"str"').errors[0]?.message).toMatch(/Expected a JSON array/);
  });
});

describe('parseJsonCookies: per-item errors', () => {
  it('flags a missing name', () => {
    const batch = parseJsonCookies('[{"domain":"example.com","value":"v"}]');
    expect(batch.errors).toEqual([{ index: 0, message: 'Cookie name is required.' }]);
    expect(batch.cookies).toEqual([]);
  });

  it('flags items with neither url nor domain', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a' }, { name: 'b' }]));
    expect(batch.errors).toHaveLength(2);
    expect(batch.errors[0]).toMatchObject({ index: 0, message: /"url" or a "domain"/ });
    expect(batch.errors[1]).toMatchObject({ index: 1 });
  });

  it('flags non-object array elements with their index', () => {
    const batch = parseJsonCookies(JSON.stringify([1, 'x', null, [], { name: 'ok', domain: 'example.com' }]));
    expect(batch.errors.map((e) => e.index)).toEqual([0, 1, 2, 3]);
    expect(batch.cookies).toHaveLength(1);
    expect(batch.errors.every((e) => e.message.match(/not a JSON object/) !== null)).toBe(true);
  });

  it('flags invalid urls and invalid domains with their index', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'a', url: '::bad::' },
        { name: 'b', url: 'file:///no/host' },
        { name: 'c', domain: 'not a domain' },
        { name: 'd', domain: '...' },
      ]),
    );
    expect(batch.errors).toHaveLength(4);
    expect(batch.errors.map((e) => e.index)).toEqual([0, 1, 2, 3]);
    expect(batch.cookies).toEqual([]);
  });

  it('flags garbage expiration values', () => {
    const batch = parseJsonCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: 'soon' }]),
    );
    expect(batch.errors).toEqual([{ index: 0, message: 'Expiration date must be a finite number.' }]);
  });
});

describe('parseJsonCookies: normalization', () => {
  it('derives domain/path/secure from a url item', () => {
    const batch = parseJsonCookies(
      JSON.stringify([{ name: 'a', value: 'v', url: 'https://sub.example.com/app/page' }]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]).toMatchObject({
      domain: 'sub.example.com',
      path: '/app/page',
      secure: true,
      hostOnly: true,
    });
  });

  it('derives secure=false from an http url', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', url: 'http://example.com/' }]));
    expect(batch.cookies[0]?.secure).toBe(false);
  });

  it('emits `expires` epochs raw (the engine performs the single ms→s normalization)', () => {
    const ms = 1_893_456_000_000; // > 1e11 — parse emits it untouched
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com', expires: ms }]));
    expect(batch.cookies[0]?.expirationDate).toBe(1_893_456_000_000);
    expect(batch.cookies[0]?.session).toBe(false);
  });

  it('accepts `expiration` as an alias for seconds', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com', expiration: FUTURE }]));
    expect(batch.cookies[0]?.expirationDate).toBe(FUTURE);
  });

  it('normalizes sameSite spellings case-insensitively', () => {
    const make = (sameSite: unknown): string | undefined =>
      parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com', sameSite }])).cookies[0]
        ?.sameSite;
    expect(make('None')).toBe('no_restriction');
    expect(make('no-restriction')).toBe('no_restriction');
    expect(make('NONE')).toBe('no_restriction');
    expect(make('Lax')).toBe('lax');
    expect(make('STRICT')).toBe('strict');
    expect(make('no_restriction')).toBe('no_restriction');
    expect(make('unspecified')).toBe('unspecified');
    expect(make('banana')).toBe('unspecified');
    expect(make(undefined)).toBe('unspecified');
    expect(make(7)).toBe('unspecified');
  });

  it('defaults missing booleans to false and storeId to "0"', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com' }]));
    expect(batch.cookies[0]).toMatchObject({
      httpOnly: false,
      secure: false,
      hostOnly: false,
      session: true,
      storeId: '0',
      value: '',
      path: '/',
    });
  });

  it('session: true clears the expiration date', () => {
    const batch = parseJsonCookies(
      JSON.stringify([{ name: 'a', domain: 'example.com', expirationDate: FUTURE, session: true }]),
    );
    expect(batch.cookies[0]?.session).toBe(true);
    expect(batch.cookies[0]?.expirationDate).toBeUndefined();
  });

  it('a persistent item without any expiration field becomes a session cookie', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'example.com' }]));
    expect(batch.cookies[0]?.session).toBe(true);
  });

  it('gives domain cookies a leading dot unless hostOnly is true', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'a', domain: 'example.com' },
        { name: 'b', domain: 'example.com', hostOnly: true },
        { name: 'c', domain: '.example.com' },
      ]),
    );
    expect(batch.cookies.map((c) => c.domain)).toEqual(['.example.com', 'example.com', '.example.com']);
    expect(batch.cookies.map((c) => c.hostOnly)).toEqual([false, true, false]);
  });

  it('punycodes unicode domains', () => {
    const batch = parseJsonCookies(JSON.stringify([{ name: 'a', domain: 'münchen.de' }]));
    expect(batch.cookies[0]?.domain).toBe('.xn--mnchen-3ya.de');
  });

  it('preserves values verbatim: unicode, emoji, equals signs, empty', () => {
    const batch = parseJsonCookies(
      JSON.stringify([
        { name: 'u', domain: 'example.com', value: 'données café' },
        { name: 'e', domain: 'example.com', value: '🍪' },
        { name: 'eq', domain: 'example.com', value: 'a=b' },
        { name: 'empty', domain: 'example.com', value: '' },
      ]),
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies.map((c) => c.value)).toEqual(['données café', '🍪', 'a=b', '']);
  });
});
