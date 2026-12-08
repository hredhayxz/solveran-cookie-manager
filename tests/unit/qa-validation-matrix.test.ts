import { describe, expect, it } from 'vitest';
import {
  applyAutoFixes,
  byteLength,
  decodeValuePreview,
  jsonValuePreview,
  saveCookie,
  validateCookieDraft,
} from '../../src/services/cookieService';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { CookieDraft, TabContext } from '../../src/services/types';

/**
 * QA validation matrix — adversarial inputs for validateCookieDraft and
 * applyAutoFixes, plus the pure preview helpers (decodeValuePreview,
 * jsonValuePreview). Complements cookieService.validation.test.ts with
 * boundary/edge attacks instead of happy paths.
 *
 * Fixed clock (same as the base validation suite): NOW_MS = 1e12 is
 * 2001-09-09T01:46:40Z, so NOW_S = 1e9 exactly — clean second boundaries.
 *
 * Hardened engine behaviors pinned here (the former it.fails canaries for
 * autoFix dedup and case-insensitive prefixes are plain it() now):
 *  - validate().autoFixes never duplicates a fix ("set secure=true" appears
 *    once even when __Host- AND SameSite=None both demand it).
 *  - The 4096-byte budget covers name + value COMBINED (RFC 6265 §6.1).
 *  - Names AND values warn on control characters and on zero-width /
 *    bidirectional format characters.
 *  - Cookie prefixes match case-INSENSITIVELY ("__host-", "__HOST-" are
 *    prefixes too), matching Chromium's GetCookiePrefix
 *    (base::CompareCase::INSENSITIVE_ASCII) and RFC 6265bis §5.6.
 */

const HTTPS_CTX = resolveTabUrl('https://example.com/');
const RESTRICTED_CTX = resolveTabUrl('chrome://settings/');
const NOW_MS = 1_000_000_000_000;
/** NOW_MS / 1000 — exactly 1e9, a whole second. */
const NOW_S = NOW_MS / 1000;

/**
 * Mirrors the private MS_EPOCH_THRESHOLD constant in src/services/cookieService.ts
 * (1e11 "seconds" ≈ year 5138). Values above it are interpreted as milliseconds.
 */
const MS_EPOCH_THRESHOLD = 100_000_000_000;

const AUTO_FIX_SECURE = 'set secure=true';
const AUTO_FIX_PATH = 'set path=/';
const AUTO_FIX_DOMAIN = 'clear domain';
const AUTO_FIX_MS = 'normalize milliseconds to seconds';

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

function validate(d: CookieDraft, ctx: TabContext = HTTPS_CTX, nowMs: number = NOW_MS) {
  return validateCookieDraft(d, ctx, nowMs);
}

// ------------------------------------------------------------- name attacks

describe('name attack vectors', () => {
  it('rejects a tab inside the name', () => {
    const result = validate(draft({ name: 'a\tb' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/contain whitespace/);
  });

  it('rejects newline padding with both the trim rule and the whitespace rule', () => {
    const result = validate(draft({ name: '\na\n' }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.join(' ')).toMatch(/start or end with whitespace/);
    expect(result.errors.join(' ')).toMatch(/contain whitespace/);
  });

  it('treats NBSP (U+00A0) as whitespace — trim and regex both catch it', () => {
    const result = validate(draft({ name: '\u00a0id\u00a0' }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it('treats a BOM (U+FEFF) prefix as whitespace', () => {
    const result = validate(draft({ name: '\ufeffid' }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it('warns (but does not error) on zero-width characters in names', () => {
    // U+200B is neither JS \s nor trimmable, so the name rules pass - but the
    // hardened engine surfaces it: invisible characters make names look
    // identical while differing byte-for-byte.
    const result = validate(draft({ name: 'invis\u200bible' }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings.join(' ')).toMatch(/zero-width or bidirectional/);
  });

  it('warns on control characters in names, matching the value-side warning', () => {
    // The old engine warned on control chars in VALUES only; both sides warn now.
    const nameResult = validate(draft({ name: 'a\u0000b' }));
    expect(nameResult.ok).toBe(true);
    expect(nameResult.errors).toHaveLength(0);
    expect(nameResult.warnings.join(' ')).toMatch(/control characters/);

    const valueResult = validate(draft({ value: 'a\u0000b' }));
    expect(valueResult.warnings.join(' ')).toMatch(/control characters/);
  });

  it('warns on zero-width/bidi format characters in values too (RTL override attack)', () => {
    const result = validate(draft({ value: 'payload\u202eevil' }));
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/zero-width or bidirectional/);
  });

  it('rejects a whitespace-only name with both violations', () => {
    const result = validate(draft({ name: ' ' }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
  });

  it('accepts long names (300 chars) — no length budget is applied to names', () => {
    const result = validate(draft({ name: 'a'.repeat(300) }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('budgets the name against the combined limit too (a 4097-byte name warns)', () => {
    // RFC 6265 / Chrome budget name+value TOGETHER at 4096 bytes; the old
    // engine only counted draft.value. Name 4097 + value 1 = 4098 total.
    const result = validate(draft({ name: 'a'.repeat(4097) }));
    expect(result.ok).toBe(true); // warning, not error
    expect(result.warnings.join(' ')).toMatch(/4098 bytes/);
    expect(result.warnings.join(' ')).toMatch(/name \+ value/);
  });
});

// --------------------------------------------------- prefix case sensitivity

describe('cookie prefix case sensitivity (case-INSENSITIVE, like Chromium)', () => {
  it('treats lowercase "__host-" as a full __Host- prefix (insecure + deep path fails)', () => {
    // Chromium's GetCookiePrefix (net/cookies/cookie_util.cc) matches
    // "__Host-"/"__Secure-" with base::CompareCase::INSENSITIVE_ASCII, as
    // does RFC 6265bis §5.6 ("case-insensitive match"). A real browser
    // rejects a cookie named "__host-status" that is insecure or has a deep
    // path — the engine now agrees instead of validating it clean.
    const result = validate(draft({ name: '__host-status', secure: false, path: '/app' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/must be Secure/);
    expect(result.errors.join(' ')).toMatch(/Path=\//);
    expect(result.autoFixes).toContain(AUTO_FIX_SECURE);
    expect(result.autoFixes).toContain(AUTO_FIX_PATH);
  });

  it('treats lowercase "__secure-" without Secure as a prefix violation', () => {
    const result = validate(draft({ name: '__secure-status', secure: false }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/must be Secure/);
    expect(result.autoFixes).toContain(AUTO_FIX_SECURE);
  });

  it('mixed-case "__HOST-" is a prefix too', () => {
    const result = validate(draft({ name: '__HOST-a', secure: false, path: '/app' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/must be Secure/);
    expect(result.errors.join(' ')).toMatch(/Path=\//);
  });

  it('a lowercase "__host-" draft with all rules satisfied validates clean', () => {
    const result = validate(draft({ name: '__host-a', secure: true, path: '/' }));
    expect(result.ok).toBe(true);
    expect(result.autoFixes).toHaveLength(0);
  });
});

// -------------------------------------------------------- __Host- scenarios

describe('__Host- combination scenarios', () => {
  it('flags secure-but-deep-path drafts with exactly one error and the path autofix', () => {
    const result = validate(draft({ name: '__Host-a', secure: true, path: '/a' }));
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/Path=\//);
    expect(result.autoFixes).toEqual([AUTO_FIX_PATH]);
  });

  it('applyAutoFixes repairs a fully-wrecked __Host- + SameSite=None draft in one pass', () => {
    const wrecked = draft({
      name: '__Host-a',
      secure: false,
      path: '/a',
      hostOnly: false,
      domain: 'example.com',
      sameSite: 'no_restriction',
    });
    const { draft: fixed, applied } = applyAutoFixes(wrecked);
    expect(applied).toEqual([AUTO_FIX_SECURE, AUTO_FIX_PATH, AUTO_FIX_DOMAIN]);
    expect(fixed).toMatchObject({ secure: true, path: '/', hostOnly: true, domain: '' });
    // "set secure=true" appears exactly once in applyAutoFixes output.
    expect(applied.filter((f) => f === AUTO_FIX_SECURE)).toHaveLength(1);

    const revalidated = validate(fixed);
    expect(revalidated.ok).toBe(true);
    expect(revalidated.errors).toHaveLength(0);
    expect(revalidated.warnings).toHaveLength(0);
    expect(revalidated.autoFixes).toHaveLength(0);
  });

  it('deduplicates "set secure=true" when __Host- and SameSite=None both demand it', () => {
    // The old engine pushed AUTO_FIX_SECURE from the __Host- block AND the
    // SameSite=None block; pushFix now dedupes so the UI shows it once and
    // validate() agrees with applyAutoFixes().applied.
    const result = validate(
      draft({ name: '__Host-a', secure: false, sameSite: 'no_restriction' }),
    );
    expect(result.autoFixes.filter((f) => f === AUTO_FIX_SECURE)).toHaveLength(1);
    // SameSite=None still contributes its own warning.
    expect(result.warnings.join(' ')).toMatch(/SameSite=None requires Secure/);
  });

  it('keeps the SameSite=None __Host- combo save-safe: fixes are still machine-applicable', () => {
    const result = validate(draft({ name: '__Host-a', secure: false, sameSite: 'no_restriction' }));
    expect(result.ok).toBe(false);
    expect(result.autoFixes).toContain(AUTO_FIX_SECURE);
    const { draft: fixed } = applyAutoFixes(draft({ name: '__Host-a', secure: false, sameSite: 'no_restriction' }));
    expect(validate(fixed).ok).toBe(true);
  });
});

// ------------------------------------------------------- SameSite x Secure

describe('SameSite × Secure matrix', () => {
  it('stays completely silent for lax with secure=false (reverse direction)', () => {
    const result = validate(draft({ sameSite: 'lax', secure: false }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('upgrades no_restriction+insecure with a warning and the secure autofix', () => {
    const result = validate(draft({ sameSite: 'no_restriction', secure: false }));
    expect(result.ok).toBe(true); // policy: auto-upgrade, not a hard error
    expect(result.warnings.join(' ')).toMatch(/SameSite=None requires Secure/);
    expect(result.autoFixes).toEqual([AUTO_FIX_SECURE]);
  });

  it('never upgrades strict/unspecified regardless of the Secure flag', () => {
    for (const sameSite of ['strict', 'unspecified'] as const) {
      const result = validate(draft({ sameSite, secure: false }));
      expect(result.autoFixes).toHaveLength(0);
      expect(result.warnings).toHaveLength(0);
    }
  });
});

// ----------------------------------------------------- expiration boundaries

describe('expiration boundaries (seconds vs now)', () => {
  it('rejects an expiration exactly at now (<= is the expiry rule, like Chrome)', () => {
    const result = validate(draft({ session: false, expirationDate: NOW_S }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/already in the past/);
  });

  it('rejects now - 1 second', () => {
    const result = validate(draft({ session: false, expirationDate: NOW_S - 1 }));
    expect(result.errors.join(' ')).toMatch(/already in the past/);
  });

  it('accepts now + 1 second cleanly', () => {
    const result = validate(draft({ session: false, expirationDate: NOW_S + 1 }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('accepts sub-second future values (now + 0.5s) and rejects sub-second past values', () => {
    expect(
      validate(draft({ session: false, expirationDate: NOW_S + 0.5 })).ok,
    ).toBe(true);
    const past = validate(draft({ session: false, expirationDate: NOW_S - 0.5 }));
    expect(past.errors.join(' ')).toMatch(/already in the past/);
  });

  it('compares exp*1000 against the exact millisecond clock, not a floored second', () => {
    const lateInSecond = NOW_MS + 999;
    expect(
      validate(draft({ session: false, expirationDate: NOW_S }), HTTPS_CTX, lateInSecond).errors.join(
        ' ',
      ),
    ).toMatch(/already in the past/);
    expect(
      validate(draft({ session: false, expirationDate: NOW_S + 1 }), HTTPS_CTX, lateInSecond).errors,
    ).toHaveLength(0);
  });

  it('rounds millisecond epochs to the second before the past-check (nowMs+1ms is "past")', () => {
    // Math.round((NOW_MS + 1) / 1000) * 1000 === NOW_MS → expired.
    expect(
      validate(draft({ session: false, expirationDate: NOW_MS + 1 })).errors.join(' '),
    ).toMatch(/already in the past/);
    // A full extra second clears the check.
    expect(validate(draft({ session: false, expirationDate: NOW_MS + 1000 })).ok).toBe(true);
  });
});

describe('milliseconds/seconds threshold (MS_EPOCH_THRESHOLD = 1e11)', () => {
  it('treats threshold - 1 as plain seconds: far future, no ms warning', () => {
    const result = validate(draft({ session: false, expirationDate: MS_EPOCH_THRESHOLD - 1 }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('treats exactly the threshold as seconds (the > comparison is strict)', () => {
    const result = validate(draft({ session: false, expirationDate: MS_EPOCH_THRESHOLD }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('treats threshold + 1 as milliseconds that normalize into 1973 → past error', () => {
    // Math.round(100_000_000_001 / 1000) = 100_000_000 s ≈ 1973 → <= now.
    const result = validate(draft({ session: false, expirationDate: MS_EPOCH_THRESHOLD + 1 }));
    expect(result.ok).toBe(false);
    expect(result.warnings.join(' ')).toMatch(/milliseconds/);
    expect(result.autoFixes).toEqual([AUTO_FIX_MS]);
    expect(result.errors.join(' ')).toMatch(/already in the past/);
  });

  it('applyAutoFixes straddles the threshold symmetrically (±1)', () => {
    const below = applyAutoFixes(draft({ session: false, expirationDate: MS_EPOCH_THRESHOLD - 1 }));
    expect(below.applied).toEqual([]);
    expect(below.draft.expirationDate).toBe(MS_EPOCH_THRESHOLD - 1);

    const above = applyAutoFixes(draft({ session: false, expirationDate: MS_EPOCH_THRESHOLD + 1 }));
    expect(above.applied).toEqual([AUTO_FIX_MS]);
    expect(above.draft.expirationDate).toBe(100_000_000); // 1e11+1 ms → 1e8 s (≈1973)
  });

  it('accepts fractional epoch seconds (1893456000.5) with no warnings', () => {
    const result = validate(draft({ session: false, expirationDate: 1_893_456_000.5 }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('accepts fractional millisecond epochs and normalizes them down', () => {
    const result = validate(draft({ session: false, expirationDate: 1_893_456_000_000.5 }));
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/milliseconds/);
    expect(result.autoFixes).toEqual([AUTO_FIX_MS]);
    expect(applyAutoFixes(draft({ session: false, expirationDate: 1_893_456_000_000.5 })).draft.expirationDate).toBe(
      1_893_456_000,
    );
  });

  it('rejects negative zero with the epoch error', () => {
    const result = validate(draft({ session: false, expirationDate: -0 }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/after the epoch/);
  });

  it('handles 1e21 as future milliseconds: warning + autofix, no error, normalizes to 1e18', () => {
    const result = validate(draft({ session: false, expirationDate: 1e21 }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings.join(' ')).toMatch(/milliseconds/);
    expect(result.autoFixes).toEqual([AUTO_FIX_MS]);

    const { draft: fixed } = applyAutoFixes(draft({ session: false, expirationDate: 1e21 }));
    expect(fixed.expirationDate).toBe(1e18);
  });

  it('routes huge NEGATIVE values to the epoch error, not the ms path', () => {
    const result = validate(draft({ session: false, expirationDate: -1e12 }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/after the epoch/);
    expect(result.warnings).toHaveLength(0);
  });

  it('non-numeric garbage (runtime) falls into the finite-number error', () => {
    const result = validate(
      draft({ session: false, expirationDate: '1893456000' as unknown as number }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toMatch(/must be a finite number/);
  });
});

describe('session drafts ignore expirationDate entirely', () => {
  it('ignores a stale past expirationDate on session=true', () => {
    const result = validate(draft({ session: true, expirationDate: NOW_S - 5000 }));
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);
  });

  it('ignores a millisecond-scale expirationDate on session=true (validate AND applyAutoFixes)', () => {
    const d = draft({ session: true, expirationDate: 1_893_456_000_000 });
    const result = validate(d);
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(0);
    expect(result.autoFixes).toHaveLength(0);

    const { draft: fixed, applied } = applyAutoFixes(d);
    expect(applied).toEqual([]); // ms normalization is skipped for session drafts
    expect(fixed.expirationDate).toBe(1_893_456_000_000);
  });

  it('saveCookie end-to-end: a session draft with a stale expirationDate stores as a session cookie', async () => {
    const result = await saveCookie(draft({ session: true, expirationDate: NOW_S - 1000 }), HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.session).toBe(true);
    expect(result.data.expirationDate).toBeUndefined();
  });
});

// ------------------------------------------------------------ value budgets

describe('combined UTF-8 byte budget (name + value, 4096 total)', () => {
  it('counts bytes, not chars: 🍪=4, é=2, ☃=3 bytes', () => {
    expect(byteLength('🍪')).toBe(4);
    expect(byteLength('é')).toBe(2);
    expect(byteLength('☃')).toBe(3);
    expect(byteLength('a')).toBe(1);
  });

  it('accepts exactly 4096 combined bytes (1-byte name + 4095 value bytes)', () => {
    const result = validate(draft({ name: 'a', value: 'a'.repeat(4095) }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(0);
  });

  it('warns at 4097 combined bytes (1-byte name + 4096 value bytes)', () => {
    const result = validate(draft({ name: 'a', value: 'a'.repeat(4096) }));
    expect(result.ok).toBe(true); // warning, not error
    expect(result.warnings.join(' ')).toMatch(/4097 bytes/);
    expect(result.warnings.join(' ')).toMatch(/name \+ value/);
  });

  it('multibyte arithmetic: 1024 emoji (4096 value bytes) + 1-byte name warns at 4097', () => {
    expect(validate(draft({ name: 'a', value: '🍪'.repeat(1024) })).warnings.join(' ')).toMatch(
      /4097 bytes/,
    );
    // One emoji less: 4092 value + 2 ASCII + 1 name = 4095 → clean.
    expect(
      validate(draft({ name: 'a', value: `${'🍪'.repeat(1023)}ab` })).warnings,
    ).toHaveLength(0);
  });

  it('counts 2-byte chars: 2047 é + "abc" + 1-byte name = 4098 bytes → warning', () => {
    const result = validate(draft({ name: 'a', value: `${'é'.repeat(2047)}abc` }));
    expect(result.warnings.join(' ')).toMatch(/4098 bytes/);
  });

  it('3-byte chars: 1365 ☃ + 1-byte name = 4096 → clean; one more ASCII byte warns', () => {
    expect(
      validate(draft({ name: 'a', value: '☃'.repeat(1365) })).warnings,
    ).toHaveLength(0);
    expect(
      validate(draft({ name: 'a', value: `${'☃'.repeat(1365)}a` })).warnings.join(' '),
    ).toMatch(/4097 bytes/);
  });
});

describe('value shape warnings', () => {
  it('warns (never errors) for a value that is only ";"', () => {
    const result = validate(draft({ value: ';;;' }));
    expect(result.ok).toBe(true);
    expect(result.warnings.join(' ')).toMatch(/header/);
  });

  it('flags DEL (U+007F) as a control character but not U+0080 (regex boundary)', () => {
    expect(validate(draft({ value: 'a\u007fb' })).warnings.join(' ')).toMatch(/control characters/);
    expect(validate(draft({ value: 'ab' })).warnings).toHaveLength(0);
  });

  it('emits independent warnings for ";" and control characters on the same value', () => {
    const result = validate(draft({ value: 'a;b\u0007c' }));
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join(' ')).toMatch(/header/);
    expect(result.warnings.join(' ')).toMatch(/control characters/);
  });
});

// -------------------------------------------------------- preview helpers

describe('decodeValuePreview', () => {
  it('decodes percent-encoded UTF-8', () => {
    expect(decodeValuePreview('%E2%98%83%20snow')).toBe('☃ snow');
  });

  it('returns null for a bare "%" and a trailing "100%"', () => {
    expect(decodeValuePreview('%')).toBeNull();
    expect(decodeValuePreview('100%')).toBeNull();
  });

  it('returns null for truncated multibyte sequences', () => {
    expect(decodeValuePreview('%E0%A4%A')).toBeNull();
  });

  it('preserves "+" literally (it is not application/x-www-form-urlencoded)', () => {
    expect(decodeValuePreview('a+b')).toBe('a+b');
  });

  it('round-trips the empty string as "" (not null)', () => {
    expect(decodeValuePreview('')).toBe('');
  });

  it('never throws on adversarial input', () => {
    for (const v of ['%%%', '%2', '%zz', 'a%1b%2c', '😀%F0%9F', '\u0000%00']) {
      expect(() => decodeValuePreview(v)).not.toThrow();
    }
  });
});

describe('jsonValuePreview', () => {
  it('pretty-prints objects with 2-space indentation', () => {
    expect(jsonValuePreview('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  it('tolerates surrounding whitespace in the input', () => {
    expect(jsonValuePreview('  {"a":1}  ')).toBe('{\n  "a": 1\n}');
  });

  it('returns null for JSON with a leading BOM (JSON.parse rejects U+FEFF)', () => {
    expect(jsonValuePreview('\ufeff{"a":1}')).toBeNull();
  });

  it('returns null for the JSON literal null (scalars are not worth previewing)', () => {
    expect(jsonValuePreview('null')).toBeNull();
  });

  it('returns null for scalars: numbers, numeric strings, booleans (objects/arrays still preview)', () => {
    expect(jsonValuePreview('42')).toBeNull();
    expect(jsonValuePreview('"42"')).toBeNull();
    expect(jsonValuePreview('true')).toBeNull();
    expect(jsonValuePreview('3.14')).toBeNull();
    // The positive control: arrays and objects keep their 2-space preview.
    expect(jsonValuePreview('[]')).toBe('[]');
    expect(jsonValuePreview('{"a":1}')).toBe('{\n  "a": 1\n}');
  });

  it('returns null for empty input, trailing garbage, and broken JSON', () => {
    expect(jsonValuePreview('')).toBeNull();
    expect(jsonValuePreview('{"a":1}{"b":2}')).toBeNull();
    expect(jsonValuePreview('{invalid')).toBeNull();
  });

  it('survives pathologically deep nesting without throwing (stringify RangeError → null)', () => {
    // JSON.parse is iterative in V8 ≥ 11 (parses 50k deep); JSON.stringify is
    // recursive and throws RangeError — the helper must swallow it as null.
    const deep = `${'['.repeat(50000)}${']'.repeat(50000)}`;
    let result: string | null = 'sentinel';
    expect(() => {
      result = jsonValuePreview(deep);
    }).not.toThrow();
    expect(result).toBeNull();
  });
});

// --------------------------------------------------------- applyAutoFixes

describe('applyAutoFixes edge behavior', () => {
  it('rounds millisecond halves UP at .5 (1893456000.5s boundary)', () => {
    const { draft: fixed, applied } = applyAutoFixes(
      draft({ session: false, expirationDate: 1_893_456_000_500 }),
    );
    expect(applied).toEqual([AUTO_FIX_MS]);
    expect(fixed.expirationDate).toBe(1_893_456_001);
  });

  it('rounds down below .5', () => {
    const { draft: fixed } = applyAutoFixes(
      draft({ session: false, expirationDate: 1_893_456_000_499 }),
    );
    expect(fixed.expirationDate).toBe(1_893_456_000);
  });

  it('skips the ms fix for null, NaN, and Infinity expirationDates', () => {
    for (const expirationDate of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      const d = draft({ session: false, expirationDate });
      const { draft: fixed, applied } = applyAutoFixes(d);
      expect(applied).toEqual([]);
      expect(fixed.expirationDate).toBe(expirationDate);
    }
  });

  it('fixes an empty path to "/" for __Host- drafts', () => {
    const { draft: fixed, applied } = applyAutoFixes(draft({ name: '__Host-a', path: '' }));
    expect(applied).toContain(AUTO_FIX_PATH);
    expect(fixed.path).toBe('/');
  });

  it('does not "clear domain" when the draft is already effectively host-only (domain "")', () => {
    // Only the Secure rule fires: hostOnly=false with domain='' needs no
    // domain fix (cookieService.ts requires domain !== ''), and it still
    // revalidates clean because an empty domain means "host-only".
    const d = draft({ name: '__Host-a', hostOnly: false, domain: '' });
    const { draft: fixed, applied } = applyAutoFixes(d);
    expect(applied).toEqual([AUTO_FIX_SECURE]);
    expect(fixed.secure).toBe(true);
    expect(fixed.hostOnly).toBe(false);
    expect(fixed.domain).toBe('');
    expect(validate(fixed).ok).toBe(true);
  });

  it('is idempotent: applying fixes twice yields no further changes', () => {
    const messy = draft({
      name: '__Host-a',
      secure: false,
      path: '/app',
      hostOnly: false,
      domain: 'example.com',
      session: false,
      expirationDate: 1_893_456_000_000,
    });
    const first = applyAutoFixes(messy);
    expect(first.applied.length).toBeGreaterThan(0);
    const second = applyAutoFixes(first.draft);
    expect(second.applied).toEqual([]);
    expect(second.draft).toEqual(first.draft);
  });

  it('never mutates the input draft (purity)', () => {
    const original = draft({
      name: '__Host-a',
      secure: false,
      path: '/app',
      hostOnly: false,
      domain: 'example.com',
      session: false,
      expirationDate: 1_893_456_000_000,
    });
    const snapshot = { ...original };
    applyAutoFixes(original);
    expect(original).toEqual(snapshot);
  });

  it('applies the secure fix exactly once for __Secure- + SameSite=None (contrast with validate)', () => {
    const { draft: fixed, applied } = applyAutoFixes(
      draft({ name: '__Secure-a', secure: false, sameSite: 'no_restriction' }),
    );
    expect(applied).toEqual([AUTO_FIX_SECURE]);
    expect(fixed.secure).toBe(true);
  });
});

// ------------------------------------------------------------ ctx handling

describe('tab-context interaction', () => {
  it('skips the unrelated-domain warning on restricted contexts but still validates the name', () => {
    const domainWarning = validate(
      draft({ hostOnly: false, domain: 'unrelated.org' }),
      RESTRICTED_CTX,
    );
    expect(domainWarning.ok).toBe(true);
    expect(domainWarning.warnings).toHaveLength(0);

    const badName = validate(draft({ name: 'a=b' }), RESTRICTED_CTX);
    expect(badName.ok).toBe(false);
    expect(badName.errors.join(' ')).toMatch(/contain whitespace/);
  });
});
