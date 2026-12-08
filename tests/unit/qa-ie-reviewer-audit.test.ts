/**
 * Independent reviewer audit for src/services/importExportService.ts
 * (feat/import-export-parsers). Companion to the three qa-ie-*.test.ts
 * attack suites — this file covers only findings those suites do NOT already
 * pin or canary:
 *
 *  - the double millisecond normalization, demonstrated through the two
 *    formats the json-attacks suite did not use (Netscape + header)
 *  - the `expires` alias's documented "epoch milliseconds" contract vs the
 *    implemented threshold heuristic
 *  - fractional epoch seconds: JSON import accepts them, the Netscape export
 *    writes them, and detectFormat then classifies the file as 'unknown'
 *    (silent whole-file loss)
 *  - the engine's "Path will be canonicalized" warning: emitted on imports,
 *    but applyImportFixes never canonicalizes the path
 *
 * Conventions (mirrors the other qa-*.test.ts files): `it.fails` canaries
 * mark demonstrated source bugs (green while the defect exists, red once
 * fixed); plain `it` pins current behavior, with a comment naming the defect
 * and its file:line where the pin documents one.
 */

import { describe, expect, it } from 'vitest';
import {
  exportNetscapeCookies,
  importCookies,
  parseHeaderCookies,
} from '../../src/services/importExportService';

const NOW_MS = 1_700_000_000_000; // 2023-11-14T22:13:20Z
const FUTURE = 1_900_000_000;

describe('double ms normalization: Netscape + header angles (json-attacks covers the JSON one)', () => {
  it('a Netscape expiration of 2e14 imports as 2e11 seconds (exactly one ms→s normalization)', () => {
    // Regression for the old double normalization: the parse layer emitted a
    // pre-divided 2e11 s and the engine re-applied the >1e11 heuristic. Parse
    // now emits raw, so the engine's single pass lands 2e14 ms → 2e11 s.
    const batch = importCookies('example.com\tTRUE\t/\tFALSE\t200000000000000\tn\tv\n', {
      nowMs: NOW_MS,
    });
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(200_000_000_000);
  });

  it.fails(
    'KNOWN ENGINE LIMIT: header "Expires=Sat, 01 Jan 10000 00:00:00 GMT" (unambiguously year 10000) is rejected as already expired',
    () => {
      // This is now a SINGLE-pass ambiguity, not a double normalization: the
      // parse layer correctly yields 253402300800 SECONDS, but the engine's
      // >1e11 heuristic (validateCookieDraft/applyAutoFixes) re-interprets any
      // second-epoch above 1e11 (~year 5138) as milliseconds and rejects it as
      // "already in the past". Removing the heuristic is an ENGINE semantics
      // change (cookieService owns it) and is out of scope for the parser
      // milestone; this canary stays red-on-purpose until the engine decides
      // how to handle legitimately huge second epochs.
      const batch = importCookies('a=1; Expires=Sat, 01 Jan 10000 00:00:00 GMT', { nowMs: NOW_MS });
      expect(batch.errors).toEqual([]);
      expect(batch.cookies[0]?.expirationDate).toBe(253_402_300_800);
    },
  );

  it('isolates the defect to the engine pass: the header parse layer itself yields the correct year-10000 seconds', () => {
    const parsed = parseHeaderCookies('a=1; Expires=Sat, 01 Jan 10000 00:00:00 GMT');
    expect(parsed.errors).toEqual([]);
    expect(parsed.cookies[0]).toMatchObject({
      session: false,
      expirationDate: 253_402_300_800,
    });
  });
});

describe('`expires` alias: documented contract vs implemented heuristic', () => {
  it('pins: "expires": 5000000000 imports as 5e9 SECONDS (year 2128), not as the documented milliseconds (which would be pre-1973 and rejected)', () => {
    // The parse comment (importExportService.ts:253-254) states "`expires` is
    // epoch milliseconds", but the code (importExportService.ts:262-268) runs
    // it through the same >1e11 threshold as expirationDate/expiration. So a
    // milliseconds value below the threshold — 5e9 ms ≈ 1970-02-21, which per
    // the comment should become 5e6 s and be rejected as expired — is kept
    // verbatim as 5e9 SECONDS and imports as a persistent year-2128 cookie.
    // Behavior choice looks defensible (threshold policy everywhere), but the
    // comment documents a contract the code does not implement: reword the
    // comment or normalize `expires` unconditionally.
    const batch = importCookies('{"name":"a","domain":"example.com","expires":5000000000}', {
      nowMs: NOW_MS,
    });
    expect(batch.format).toBe('json');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.session).toBe(false);
    expect(batch.cookies[0]?.expirationDate).toBe(5_000_000_000);
  });
});

describe('fractional epoch seconds: JSON in → Netscape out → unrecognizable file', () => {
  it('a fractional epoch exports to Netscape floored and the file re-imports cleanly', () => {
    // Regression for the silent-loss bug: String(1893456000.75) failed the
    // reader's /^\d+$/ gate AND detection's, so the whole file classified as
    // 'unknown' with zero feedback. The exporter now floors fractional epochs.
    const batch = importCookies(
      '[{"name":"frac","domain":"example.com","expirationDate":1893456000.75}]',
      { nowMs: NOW_MS },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.cookies[0]?.expirationDate).toBe(1893456000.75); // JSON keeps the fraction

    const exported = exportNetscapeCookies(batch.cookies);
    expect(exported).toContain('\t1893456000\t'); // floored for the column format

    const re = importCookies(exported, { nowMs: NOW_MS });
    expect(re.format).toBe('netscape');
    expect(re.errors).toEqual([]);
    expect(re.cookies[0]).toMatchObject({ name: 'frac', expirationDate: 1893456000 });
    // The floored value is now stable across further Netscape round-trips.
    expect(exportNetscapeCookies(re.cookies)).toBe(exported);
  });
});

describe('canonicalization warning vs applied fixes', () => {
  it('imports canonicalize paths exactly as the engine warning promises ("will be" → "is")', () => {
    // Regression for the broken promise: the engine warned "Path will be
    // canonicalized to X" but applyImportFixes left the raw orphan-risk path
    // on the cookie. Imports now apply canonicalizePath like saveCookie does.
    const dotSegment = importCookies(
      `[{"name":"a","domain":"example.com","path":"/a/../b","expirationDate":${FUTURE}}]`,
      { nowMs: NOW_MS },
    );
    expect(dotSegment.errors).toEqual([]);
    expect(dotSegment.warnings.join(' ')).toContain('Path will be canonicalized to "/b"');
    expect(dotSegment.cookies[0]?.path).toBe('/b');

    const nonAscii = importCookies(
      `[{"name":"b","domain":"example.com","path":"/café","expirationDate":${FUTURE}}]`,
      { nowMs: NOW_MS },
    );
    expect(nonAscii.errors).toEqual([]);
    expect(nonAscii.warnings.join(' ')).toContain('Path will be canonicalized to "/caf%C3%A9"');
    expect(nonAscii.cookies[0]?.path).toBe('/caf%C3%A9');
  });
});
