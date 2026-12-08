import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyAutoFixes,
  saveCookie,
  validateCookieDraft,
} from '../../src/services/cookieService';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { CookieDraft } from '../../src/services/types';
import { installChromeMock } from '../mocks/chrome';

const HTTPS_CTX = resolveTabUrl('https://example.com/');
/** Fixed clock: 1_000_000_000_000 ms = 2001-09-09T01:46:40Z. */
const NOW_MS = 1_000_000_000_000;
const NOW_S = NOW_MS / 1000;

function draft(overrides: Partial<CookieDraft> = {}): CookieDraft {
  return {
    name: 'test',
    value: 'v',
    domain: '',
    path: '/',
    expirationDate: null,
    session: true,
    hostOnly: true,
    httpOnly: false,
    secure: false,
    sameSite: 'lax',
    ...overrides,
  };
}

function validate(d: CookieDraft) {
  return validateCookieDraft(d, HTTPS_CTX, NOW_MS);
}

beforeEach(() => {
  installChromeMock({ activeTabUrl: 'https://example.com/' });
});

describe('name validation', () => {
  it.each([
    ['', /name is required/],
    [' padded', /must not start or end with whitespace/],
    ['padded ', /must not start or end with whitespace/],
    ['a=b', /=/],
    ['a;b', /;/],
    ['a b', /whitespace/],
  ])('rejects name %p', (name, pattern) => {
    const result = validate(draft({ name }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(pattern as RegExp);
  });

  it('accepts ordinary names, dashes, underscores, and unicode names', () => {
    // (Prefix names have their own rules — covered by the __Host-/__Secure- suites.)
    for (const name of ['session_id', 'auth-token', 'käk', '1', 'a.b.c']) {
      expect(validate(draft({ name })).errors).toHaveLength(0);
    }
  });
});

describe('value validation', () => {
  it('accepts any string value including empty, unicode, and emoji', () => {
    for (const value of ['', 'plain', 'héllo', '🍪 cookie 🍪', 'a=b&c=d', '"quoted"']) {
      const result = validate(draft({ value }));
      expect(result.ok).toBe(true);
      expect(result.errors).toHaveLength(0);
    }
  });

  it('warns exactly at the 4096-byte combined name+value boundary', () => {
    // Chrome budgets name + value together (RFC 6265 §6.1).
    expect(validate(draft({ name: 'a', value: 'a'.repeat(4095) })).warnings).toHaveLength(0);
    const over = validate(draft({ name: 'a', value: 'a'.repeat(4096) }));
    expect(over.ok).toBe(true); // warning, not error
    expect(over.warnings.join(' ')).toMatch(/4097 bytes/);
    expect(over.warnings.join(' ')).toMatch(/name \+ value/);
    // Multibyte counts as bytes: 2000 emojis (8000) + 1 name byte = 8001.
    expect(validate(draft({ name: 'a', value: '🍪'.repeat(2000) })).warnings.join(' ')).toMatch(/8001 bytes/);
  });

  it('warns about semicolons and control characters in values', () => {
    expect(validate(draft({ value: 'a;b' })).warnings.join(' ')).toMatch(/header/);
    expect(validate(draft({ value: 'a\u0007b' })).warnings.join(' ')).toMatch(/control characters/);
  });
});

describe('__Host- prefix validation', () => {
  it('accepts a fully valid __Host- draft', () => {
    const result = validate(draft({ name: '__Host-a', secure: true, path: '/', hostOnly: true }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('flags a missing Secure flag with an autofix', () => {
    const result = validate(draft({ name: '__Host-a', secure: false, path: '/', hostOnly: true }));
    expect(result.errors.join(' ')).toMatch(/__Host- cookies must be Secure/);
    expect(result.autoFixes).toContain('set secure=true');
  });

  it('flags a non-root path with an autofix', () => {
    const result = validate(draft({ name: '__Host-a', secure: true, path: '/app', hostOnly: true }));
    expect(result.errors.join(' ')).toMatch(/Path=\//);
    expect(result.autoFixes).toContain('set path=/');
  });

  it('flags a specified Domain with an autofix', () => {
    const result = validate(
      draft({ name: '__Host-a', secure: true, path: '/', hostOnly: false, domain: 'example.com' }),
    );
    expect(result.errors.join(' ')).toMatch(/must not specify a Domain/);
    expect(result.autoFixes).toContain('clear domain');
  });

  it('reports every violated __Host- rule at once', () => {
    const result = validate(
      draft({ name: '__Host-a', secure: false, path: '/app', hostOnly: false, domain: 'example.com' }),
    );
    expect(result.errors).toHaveLength(3);
    expect(result.autoFixes).toHaveLength(3);
  });
});

describe('__Secure- prefix validation', () => {
  it('flags a missing Secure flag with an autofix', () => {
    const result = validate(draft({ name: '__Secure-a', secure: false }));
    expect(result.errors.join(' ')).toMatch(/__Secure- cookies must be Secure/);
    expect(result.autoFixes).toContain('set secure=true');
  });

  it('accepts a Secure __Secure- draft', () => {
    expect(validate(draft({ name: '__Secure-a', secure: true })).ok).toBe(true);
  });
});

describe('SameSite=None handling', () => {
  it('warns and autofixes Secure when SameSite is no_restriction without Secure', () => {
    const result = validate(draft({ sameSite: 'no_restriction', secure: false }));
    expect(result.ok).toBe(true); // auto-upgrade policy, not a hard error
    expect(result.warnings.join(' ')).toMatch(/SameSite=None requires Secure/);
    expect(result.autoFixes).toContain('set secure=true');
  });

  it('stays silent when SameSite=None is already Secure', () => {
    const result = validate(draft({ sameSite: 'no_restriction', secure: true }));
    expect(result.autoFixes).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('does not autofix other SameSite values', () => {
    for (const sameSite of ['lax', 'strict', 'unspecified'] as const) {
      expect(validate(draft({ sameSite })).autoFixes).toHaveLength(0);
    }
  });
});

describe('domain-related warnings', () => {
  it('warns when the target domain is unrelated to the current site', () => {
    const result = validate(
      draft({ hostOnly: false, domain: 'unrelated.org' }),
    );
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/unrelated\.org.*unrelated to/);
  });

  it('stays silent for parent domains and subdomains of the current site', () => {
    expect(validate(draft({ hostOnly: false, domain: 'example.com' })).warnings).toHaveLength(0);
    expect(
      validate(draft({ hostOnly: false, domain: 'api.example.com' })).warnings,
    ).toHaveLength(0);
  });
});

describe('expiration validation', () => {
  it('ignores expirationDate entirely for session cookies', () => {
    const result = validate(
      draft({ session: true, expirationDate: Number.NaN }),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('requires an expiration date for persistent cookies', () => {
    expect(validate(draft({ session: false, expirationDate: null })).errors.join(' ')).toMatch(
      /need an expiration date/,
    );
    expect(validate(draft({ session: false })).errors.join(' ')).toMatch(/need an expiration date/);
  });

  it('rejects NaN and Infinity', () => {
    expect(validate(draft({ session: false, expirationDate: Number.NaN })).errors.join(' ')).toMatch(
      /finite/,
    );
    expect(
      validate(draft({ session: false, expirationDate: Number.POSITIVE_INFINITY })).errors.join(' '),
    ).toMatch(/finite/);
    expect(
      validate(draft({ session: false, expirationDate: Number.NEGATIVE_INFINITY })).errors.join(' '),
    ).toMatch(/finite/);
  });

  it('rejects 0 and negative epoch values', () => {
    expect(validate(draft({ session: false, expirationDate: 0 })).errors.join(' ')).toMatch(
      /after the epoch/,
    );
    expect(validate(draft({ session: false, expirationDate: -5 })).errors.join(' ')).toMatch(
      /after the epoch/,
    );
  });

  it('rejects expiration dates in the past', () => {
    const pastSeconds = NOW_S - 3600;
    expect(
      validate(draft({ session: false, expirationDate: pastSeconds })).errors.join(' '),
    ).toMatch(/already in the past/);
    // Boundary: exactly "now" counts as expired.
    expect(validate(draft({ session: false, expirationDate: NOW_S })).errors.join(' ')).toMatch(
      /already in the past/,
    );
  });

  it('accepts future seconds, including floating-point epoch values', () => {
    expect(
      validate(draft({ session: false, expirationDate: NOW_S + 3600 })).errors,
    ).toHaveLength(0);
    expect(
      validate(draft({ session: false, expirationDate: 1_893_456_000.5 })).errors,
    ).toHaveLength(0);
  });

  it('auto-normalizes millisecond epochs with a warning', () => {
    const result = validate(draft({ session: false, expirationDate: 1_893_456_000_000 }));
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/milliseconds/);
    expect(result.autoFixes).toContain('normalize milliseconds to seconds');
    expect(result.errors).toHaveLength(0);
  });

  it('rejects millisecond epochs that normalize into the past', () => {
    // 1_000_000_000_001 ms ≈ 2001 — above the ms threshold but already past.
    const result = validate(draft({ session: false, expirationDate: 1_000_000_000_001 }));
    expect(result.autoFixes).toContain('normalize milliseconds to seconds');
    expect(result.errors.join(' ')).toMatch(/already in the past/);
  });
});

describe('applyAutoFixes', () => {
  it('fixes every violated __Host- rule', () => {
    const original = draft({
      name: '__Host-a',
      secure: false,
      path: '/app',
      hostOnly: false,
      domain: 'example.com',
    });
    const { draft: fixed, applied } = applyAutoFixes(original);
    expect(applied.sort()).toEqual(['clear domain', 'set path=/', 'set secure=true'].sort());
    expect(fixed).toMatchObject({ secure: true, path: '/', hostOnly: true, domain: '' });
    // Pure: input untouched.
    expect(original).toMatchObject({ secure: false, path: '/app', hostOnly: false, domain: 'example.com' });
    expect(validateCookieDraft(fixed, HTTPS_CTX, NOW_MS).ok).toBe(true);
  });

  it('upgrades secure for SameSite=None', () => {
    const { draft: fixed, applied } = applyAutoFixes(draft({ sameSite: 'no_restriction' }));
    expect(applied).toEqual(['set secure=true']);
    expect(fixed.secure).toBe(true);
  });

  it('normalizes millisecond expirations to seconds', () => {
    const { draft: fixed, applied } = applyAutoFixes(
      draft({ session: false, expirationDate: 1_893_456_000_000 }),
    );
    expect(applied).toEqual(['normalize milliseconds to seconds']);
    expect(fixed.expirationDate).toBe(1_893_456_000);
  });

  it('returns the draft untouched when nothing needs fixing', () => {
    const clean = draft({ session: false, expirationDate: NOW_S + 3600, secure: true });
    const { draft: fixed, applied } = applyAutoFixes(clean);
    expect(applied).toEqual([]);
    expect(fixed).toEqual(clean);
  });
});

describe('validation → save integration', () => {
  it('saves a __Host- draft after applying all autofixes', async () => {
    const messy = draft({
      name: '__Host-tight',
      value: 'v',
      secure: false,
      path: '/app',
      hostOnly: false,
      domain: 'example.com',
    });
    const { draft: fixed } = applyAutoFixes(messy);
    const result = await saveCookie(fixed, HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      name: '__Host-tight',
      secure: true,
      path: '/',
      hostOnly: true,
      domain: 'example.com',
    });
  });

  it('saves a SameSite=None draft upgraded to Secure', async () => {
    const { draft: fixed } = applyAutoFixes(draft({ sameSite: 'no_restriction' }));
    const result = await saveCookie(fixed, resolveTabUrl('https://example.com/'));
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.secure).toBe(true);
    expect(result.data.sameSite).toBe('no_restriction');
  });
});
