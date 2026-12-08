import type { CookieDraft, ScmCookie, ScmSameSite, TabContext } from './types';
import { applyAutoFixes, bareDomain, normalizeDomainInput, validateCookieDraft } from './cookieService';

/**
 * Import/export for the three cookie formats Solveran supports:
 *
 *  - JSON   — EditThisCookie/CookieManager-compatible arrays (also single objects)
 *  - Netscape — the classic `# Netscape HTTP Cookie File` tab/space format
 *  - Header — request-header strings (`k=v; k2=v2`, optional `Cookie:` prefix)
 *
 * Pure logic: no DOM, no chrome.* calls. The UI milestone wires the parsed
 * batch into chrome.cookies and the clipboard/files.
 *
 * Import semantics: format auto-detection, per-item validation through the
 * engine (invalid items are reported with their original index — and line
 * number for Netscape — while every valid item still imports), expired
 * cookies are rejected, SameSite=None is upgraded to Secure, and
 * millisecond epochs are normalized to seconds.
 */

export type ImportFormat = 'json' | 'netscape' | 'header' | 'unknown';

export interface ImportError {
  /** Item index within the batch (1-based line number for Netscape). */
  index: number;
  /** Present for Netscape line errors. */
  line?: number;
  message: string;
}

export interface ImportBatch {
  format: ImportFormat;
  cookies: ScmCookie[];
  errors: ImportError[];
  warnings: string[];
}

export interface ImportOptions {
  /** Injectable clock for deterministic expiration tests. */
  nowMs?: number;
}

/** Values above this many "seconds" are epoch milliseconds (≈ year 5138). */
const MS_EPOCH_THRESHOLD = 100_000_000_000;

const NETSCAPE_HEADER = '# Netscape HTTP Cookie File';
const HTTPONLY_PREFIX = '#HttpOnly_';

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/**
 * Import validation runs without a site context, so the engine's
 * unrelated-domain warning never fires for imported batches.
 */
const IMPORT_CTX: TabContext = {
  kind: 'restricted',
  url: '',
  scheme: '',
  reason: 'Imported cookie batch',
};

interface ParsedItem {
  /** Original position: array index for JSON/header, line number for Netscape. */
  index: number;
  cookie: ScmCookie;
}

interface ParseResult {
  items: ParsedItem[];
  errors: ImportError[];
  warnings: string[];
}

// ------------------------------------------------------------- detection

/**
 * Netscape-aware line trim: spaces are padding, tabs are field separators —
 * a leading or trailing tab is a legitimate empty domain/value field.
 */
function trimNetscapeLine(raw: string): string {
  return raw.replace(/\r$/, '').replace(/^[ ]+/, '').replace(/[ ]+$/, '');
}

function isBlankNetscapeLine(line: string): boolean {
  return line.replace(/[\t ]/g, '').length === 0;
}

/** True when the line could be a Netscape data row (7 columns, domain first). */
function looksLikeNetscapeRow(line: string): boolean {
  let fields = line.split('\t');
  if (fields.length < 7) fields = line.split(/\s+/);
  if (fields.length < 7) return false;
  const domain = fields[0] ?? '';
  const flag = (fields[1] ?? '').toLowerCase();
  const expiration = fields[4] ?? '';
  return (
    domain.length > 0 &&
    (domain.startsWith('.') || domain.includes('.')) &&
    (flag === 'true' || flag === 'false') &&
    (expiration === '*' || /^\d+$/.test(expiration))
  );
}

/** Format auto-detection. Empty/whitespace-only and unrecognizable → 'unknown'. */
export function detectFormat(text: string): ImportFormat {
  const trimmed = text.trim();
  if (trimmed === '') return 'unknown';
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    // Only classify as JSON when the WHOLE text parses — '[garbage' is not JSON.
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      return 'unknown';
    }
  }
  for (const raw of trimmed.split(/\r?\n/)) {
    const line = trimNetscapeLine(raw);
    if (isBlankNetscapeLine(line)) continue;
    if (line.startsWith('#')) {
      if (line.startsWith(HTTPONLY_PREFIX) && looksLikeNetscapeRow(line.slice(HTTPONLY_PREFIX.length))) {
        return 'netscape';
      }
      continue; // plain comment — keep scanning
    }
    if (looksLikeNetscapeRow(line)) return 'netscape';
    if (/^cookie\s*:/i.test(line) || /^[^;\s]+=[^;]*(?:;|$)/.test(line)) return 'header';
    return 'unknown';
  }
  return 'unknown';
}

// -------------------------------------------------------------- normalize

/** Maps any sameSite spelling (case-insensitive, '-'/'_' variants) to the API values. */
function normalizeSameSite(raw: unknown): ScmSameSite {
  if (typeof raw !== 'string') return 'unspecified';
  const value = raw.toLowerCase().replace(/-/g, '_');
  if (value === 'no_restriction' || value === 'none') return 'no_restriction';
  if (value === 'lax') return 'lax';
  if (value === 'strict') return 'strict';
  return 'unspecified';
}

const NETSCAPE_TRUE = /^(?:true|1)$/i;
const NETSCAPE_FALSE = /^(?:false|0)$/i;

// ------------------------------------------------------------------- JSON

interface RawJsonCookie {
  name?: unknown;
  value?: unknown;
  url?: unknown;
  domain?: unknown;
  path?: unknown;
  expirationDate?: unknown;
  expiration?: unknown;
  expires?: unknown;
  hostOnly?: unknown;
  httpOnly?: unknown;
  secure?: unknown;
  session?: unknown;
  sameSite?: unknown;
  storeId?: unknown;
  [key: string]: unknown;
}

function parseJsonItems(text: string): ParseResult {
  const errors: ImportError[] = [];
  const warnings: string[] = [];
  const items: ParsedItem[] = [];

  let root: unknown;
  try {
    root = JSON.parse(text.trim());
  } catch (err) {
    return {
      items: [],
      errors: [{ index: 0, message: `Invalid JSON: ${errorMessage(err)}` }],
      warnings,
    };
  }

  let entries: Array<{ index: number; value: unknown }>;
  if (Array.isArray(root)) {
    entries = root.map((value, index) => ({ index, value })); // [] is valid: zero cookies
  } else if (root !== null && typeof root === 'object') {
    entries = [{ index: 0, value: root }];
  } else {
    return {
      items,
      errors: [
        {
          index: 0,
          message: 'Expected a JSON array of cookie objects or a single cookie object.',
        },
      ],
      warnings,
    };
  }

  for (const { index, value } of entries) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push({ index, message: 'Cookie entry is not a JSON object.' });
      continue;
    }
    const raw = value as RawJsonCookie;

    if (typeof raw.name !== 'string' || raw.name === '') {
      errors.push({ index, message: 'Cookie name is required.' });
      continue;
    }

    // Domain resolution: explicit `url` wins (derives domain/path/secure);
    // otherwise a `domain` string is required.
    let domain: string;
    let path: string;
    let secure: boolean;
    let hostOnly: boolean;
    const rawUrl = raw.url;
    if (typeof rawUrl === 'string' && rawUrl !== '') {
      let u: URL;
      try {
        u = new URL(rawUrl);
      } catch {
        errors.push({ index, message: `Invalid url "${rawUrl}".` });
        continue;
      }
      if (u.hostname === '') {
        errors.push({ index, message: `Invalid url "${rawUrl}" — no host.` });
        continue;
      }
      domain = u.hostname.toLowerCase();
      path = u.pathname === '' ? '/' : u.pathname;
      secure = u.protocol === 'https:';
      hostOnly = true;
    } else if (typeof raw.domain === 'string' && raw.domain !== '') {
      const normalized = normalizeDomainInput(raw.domain);
      if (normalized === null || normalized === '') {
        errors.push({ index, message: `Invalid domain "${raw.domain}".` });
        continue;
      }
      hostOnly = raw.hostOnly === true;
      domain = hostOnly ? normalized : `.${normalized}`;
      path = typeof raw.path === 'string' && raw.path !== '' ? raw.path : '/';
      secure = raw.secure === true;
    } else {
      errors.push({ index, message: 'Cookie needs a "url" or a "domain".' });
      continue;
    }

    // Expiration: expirationDate/expiration are epoch seconds; `expires` is
    // epoch milliseconds. Any value above the threshold is treated as ms.
    let expirationDate: number | undefined;
    const rawExpiration =
      raw.expirationDate !== undefined && raw.expirationDate !== null
        ? raw.expirationDate
        : raw.expiration !== undefined && raw.expiration !== null
          ? raw.expiration
          : raw.expires;
    if (rawExpiration !== undefined && rawExpiration !== null) {
      if (typeof rawExpiration !== 'number' || !Number.isFinite(rawExpiration)) {
        errors.push({ index, message: 'Expiration date must be a finite number.' });
        continue;
      }
      expirationDate =
        rawExpiration > MS_EPOCH_THRESHOLD ? Math.round(rawExpiration / 1000) : rawExpiration;
    }
    const session = raw.session === true || expirationDate === undefined;
    if (session) expirationDate = undefined;

    items.push({
      index,
      cookie: {
        name: raw.name,
        value: typeof raw.value === 'string' ? raw.value : '',
        domain,
        path,
        expirationDate,
        hostOnly,
        httpOnly: raw.httpOnly === true,
        secure,
        session,
        sameSite: normalizeSameSite(raw.sameSite),
        storeId: typeof raw.storeId === 'string' ? raw.storeId : '0',
      },
    });
  }

  return { items, errors, warnings };
}

// ---------------------------------------------------------------- Netscape

function parseNetscapeItems(text: string): ParseResult {
  const errors: ImportError[] = [];
  const warnings: string[] = [];
  const items: ParsedItem[] = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const lineNumber = i + 1;
    let line = trimNetscapeLine(raw);
    if (isBlankNetscapeLine(line)) continue;
    let httpOnly = false;
    if (line.startsWith(HTTPONLY_PREFIX)) {
      httpOnly = true;
      line = trimNetscapeLine(line.slice(HTTPONLY_PREFIX.length));
    } else if (line.startsWith('#')) {
      continue; // plain comment line
    }

    // Tabs are the canonical delimiter; fall back to whitespace runs. With
    // tab delimiters the row must be exactly 7 fields (a value cannot contain
    // a tab); with space delimiters everything after the 6th separator is the
    // value (it may contain spaces).
    let fields = line.split('\t');
    let value = '';
    if (fields.length > 7) {
      errors.push({
        index: lineNumber,
        line: lineNumber,
        message: `Expected 7 tab-separated fields, got ${fields.length}.`,
      });
      continue;
    }
    if (fields.length === 7) {
      value = fields[6] ?? '';
    } else {
      fields = line.split(/\s+/);
      if (fields.length < 7) {
        errors.push({
          index: lineNumber,
          line: lineNumber,
          message: `Expected 7 fields, got ${fields.length}.`,
        });
        continue;
      }
      value = fields.slice(6).join(' ');
    }
    const domainRaw = (fields[0] ?? '').trim();
    const includeSubdomains = fields[1] ?? '';
    const path = fields[2] ?? '';
    const secureRaw = fields[3] ?? '';
    const expirationRaw = fields[4] ?? '';
    const name = fields[5] ?? '';

    if (name === '') {
      errors.push({ index: lineNumber, line: lineNumber, message: 'Cookie name is required.' });
      continue;
    }

    if (domainRaw === '') {
      errors.push({ index: lineNumber, line: lineNumber, message: 'Domain is required.' });
      continue;
    }
    if (!NETSCAPE_TRUE.test(includeSubdomains) && !NETSCAPE_FALSE.test(includeSubdomains)) {
      errors.push({
        index: lineNumber,
        line: lineNumber,
        message: `includeSubdomains must be TRUE or FALSE, got "${includeSubdomains}".`,
      });
      continue;
    }
    if (!NETSCAPE_TRUE.test(secureRaw) && !NETSCAPE_FALSE.test(secureRaw)) {
      errors.push({
        index: lineNumber,
        line: lineNumber,
        message: `secure must be TRUE or FALSE, got "${secureRaw}".`,
      });
      continue;
    }
    const isSession = expirationRaw === '*' || expirationRaw === '0';
    let expirationDate: number | undefined;
    if (!isSession) {
      if (!/^\d+$/.test(expirationRaw)) {
        errors.push({
          index: lineNumber,
          line: lineNumber,
          message: `Expiration must be epoch seconds, "*" or "0", got "${expirationRaw}".`,
        });
        continue;
      }
      const seconds = Number(expirationRaw);
      expirationDate = seconds > MS_EPOCH_THRESHOLD ? Math.round(seconds / 1000) : seconds;
    }

    const normalized = normalizeDomainInput(domainRaw);
    if (normalized === null || normalized === '') {
      errors.push({ index: lineNumber, line: lineNumber, message: `Invalid domain "${domainRaw}".` });
      continue;
    }
    // A leading dot marks a domain cookie (includeSubdomains is expected to
    // agree; the dot is what Chrome stores, so it wins).
    const hostOnly = !domainRaw.startsWith('.');
    items.push({
      index: lineNumber,
      cookie: {
        name,
        value,
        domain: hostOnly ? normalized : `.${normalized}`,
        path: path === '' ? '/' : path,
        expirationDate,
        hostOnly,
        httpOnly,
        secure: NETSCAPE_TRUE.test(secureRaw),
        session: isSession,
        sameSite: 'unspecified',
        storeId: '0',
      },
    });
  }

  return { items, errors, warnings };
}

// ------------------------------------------------------------------ header

function parseExpiresDate(raw: string): number | null {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function parseHeaderItems(text: string, nowMs: number): ParseResult {
  const errors: ImportError[] = [];
  const warnings: string[] = [];
  const items: ParsedItem[] = [];

  const body = text.trim().replace(/^cookie\s*:/i, '').trim();
  const segments = body.split(';');

  interface PendingPair {
    index: number;
    name: string;
    value: string;
    secure: boolean;
    httpOnly: boolean;
    sameSite?: ScmSameSite;
    domain?: string;
    path?: string;
    expiresSeconds?: number;
    maxAge?: number;
  }
  const pairs: PendingPair[] = [];
  const last = (): PendingPair | null => pairs[pairs.length - 1] ?? null;

  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (segment === '') continue; // trailing/extra semicolons

    const eq = segment.indexOf('=');
    const namePart = (eq === -1 ? segment : segment.slice(0, eq)).trim();
    const lowerName = namePart.toLowerCase();
    const previous = last();

    if (eq === -1) {
      // Bare token: an attribute for the preceding pair, or an error.
      if (lowerName === 'secure') {
        if (previous) previous.secure = true;
        else
          errors.push({
            index: pairs.length,
            message: 'Attribute "Secure" has no preceding cookie.',
          });
      } else if (lowerName === 'httponly') {
        if (previous) previous.httpOnly = true;
        else
          errors.push({
            index: pairs.length,
            message: 'Attribute "HttpOnly" has no preceding cookie.',
          });
      } else {
        // Either no pair yet, or the attribute targets the preceding pair.
        errors.push({
          index: previous ? previous.index : pairs.length,
          message: `Unrecognized attribute "${segment}".`,
        });
      }
      continue;
    }

    const valuePart = segment.slice(eq + 1).trim();
    if (lowerName === 'samesite') {
      if (previous) previous.sameSite = normalizeSameSite(valuePart);
      else errors.push({ index: pairs.length, message: 'SameSite attribute has no preceding cookie.' });
    } else if (lowerName === 'domain') {
      if (previous) previous.domain = valuePart;
      else errors.push({ index: pairs.length, message: 'Domain attribute has no preceding cookie.' });
    } else if (lowerName === 'path') {
      if (previous) previous.path = valuePart;
      else errors.push({ index: pairs.length, message: 'Path attribute has no preceding cookie.' });
    } else if (lowerName === 'expires') {
      if (!previous) {
        errors.push({ index: pairs.length, message: 'Expires attribute has no preceding cookie.' });
        continue;
      }
      const seconds = parseExpiresDate(valuePart);
      if (seconds === null) {
        warnings.push(
          `"${previous.name}": unparseable Expires date "${valuePart}" — imported as a session cookie.`,
        );
      } else {
        previous.expiresSeconds = seconds;
      }
    } else if (lowerName === 'max-age') {
      if (!previous) {
        errors.push({ index: pairs.length, message: 'Max-Age attribute has no preceding cookie.' });
        continue;
      }
      if (!/^-?\d+$/.test(valuePart) || Number(valuePart) <= 0) {
        errors.push({
          index: previous.index,
          message: `Max-Age must be a positive integer, got "${valuePart}".`,
        });
        continue;
      }
      previous.maxAge = Number(valuePart);
    } else if (namePart === '') {
      errors.push({ index: pairs.length, message: 'Cookie name is required.' });
    } else {
      pairs.push({
        index: pairs.length,
        name: namePart,
        value: valuePart,
        secure: false,
        httpOnly: false,
      });
    }
  }

  for (const pair of pairs) {
    let expiresSeconds = pair.expiresSeconds;
    if (pair.maxAge !== undefined) {
      expiresSeconds = Math.floor(nowMs / 1000) + pair.maxAge;
    }
    let domain = '';
    if (pair.domain !== undefined) {
      const normalized = normalizeDomainInput(pair.domain);
      if (normalized === null || normalized === '') {
        errors.push({ index: pair.index, message: `Invalid Domain "${pair.domain}".` });
        continue;
      }
      domain = `.${normalized}`;
    }
    items.push({
      index: pair.index,
      cookie: {
        name: pair.name,
        value: pair.value,
        // Header pairs carry no domain unless `Domain=` was present; the UI
        // assigns the active site's domain to these host-only cookies.
        domain,
        path: pair.path ?? '/',
        expirationDate: expiresSeconds,
        hostOnly: pair.domain === undefined,
        httpOnly: pair.httpOnly,
        secure: pair.secure,
        session: expiresSeconds === undefined,
        sameSite: pair.sameSite ?? 'unspecified',
        storeId: '0',
      },
    });
  }

  return { items, errors, warnings };
}

// ------------------------------------------------------------------ import

/** Parses JSON input without engine validation (public single-format API). */
export function parseJsonCookies(text: string): ImportBatch {
  const parsed = parseJsonItems(text);
  return {
    format: 'json',
    cookies: parsed.items.map((i) => i.cookie),
    errors: parsed.errors,
    warnings: parsed.warnings,
  };
}

/** Parses Netscape input without engine validation (public single-format API). */
export function parseNetscapeCookies(text: string): ImportBatch {
  const parsed = parseNetscapeItems(text);
  return {
    format: 'netscape',
    cookies: parsed.items.map((i) => i.cookie),
    errors: parsed.errors,
    warnings: parsed.warnings,
  };
}

/** Parses header input without engine validation (public single-format API). */
export function parseHeaderCookies(text: string, options: ImportOptions = {}): ImportBatch {
  const parsed = parseHeaderItems(text, options.nowMs ?? Date.now());
  return {
    format: 'header',
    cookies: parsed.items.map((i) => i.cookie),
    errors: parsed.errors,
    warnings: parsed.warnings,
  };
}

/**
 * Applies the safe import fixes on top of a validated cookie: SameSite=None
 * upgrades to Secure, and millisecond epochs are normalized to seconds.
 */
function applyImportFixes(cookie: ScmCookie): ScmCookie {
  const draft: CookieDraft = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.hostOnly ? '' : bareDomain(cookie.domain),
    path: cookie.path,
    expirationDate: cookie.session ? null : (cookie.expirationDate ?? null),
    session: cookie.session,
    hostOnly: cookie.hostOnly,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: cookie.sameSite,
  };
  const { draft: fixed } = applyAutoFixes(draft);
  return {
    ...cookie,
    secure: fixed.secure,
    session: cookie.session,
    expirationDate: cookie.session ? undefined : (fixed.expirationDate ?? undefined),
  };
}

/**
 * Detects the format, parses, and validates every item through the engine.
 * Valid items import even when others fail (partial batch); every problem
 * is reported with its original index (and line number for Netscape).
 */
export function importCookies(text: string, options: ImportOptions = {}): ImportBatch {
  const nowMs = options.nowMs ?? Date.now();
  const format = detectFormat(text);
  const cookies: ScmCookie[] = [];
  const errors: ImportError[] = [];
  const warnings: string[] = [];

  if (format === 'unknown') {
    // Corrupt JSON deserves a precise error instead of a silent "unknown".
    const trimmed = text.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        JSON.parse(trimmed);
      } catch (err) {
        errors.push({ index: 0, message: `Invalid JSON: ${errorMessage(err)}` });
      }
    }
    return { format, cookies, errors, warnings };
  }

  const parsed =
    format === 'json'
      ? parseJsonItems(text)
      : format === 'netscape'
        ? parseNetscapeItems(text)
        : parseHeaderItems(text, nowMs);
  errors.push(...parsed.errors);
  warnings.push(...parsed.warnings);

  for (const item of parsed.items) {
    const draft: CookieDraft = {
      name: item.cookie.name,
      value: item.cookie.value,
      domain: item.cookie.hostOnly ? '' : bareDomain(item.cookie.domain),
      path: item.cookie.path,
      expirationDate: item.cookie.session ? null : (item.cookie.expirationDate ?? null),
      session: item.cookie.session,
      hostOnly: item.cookie.hostOnly,
      httpOnly: item.cookie.httpOnly,
      secure: item.cookie.secure,
      sameSite: item.cookie.sameSite,
    };
    const validation = validateCookieDraft(draft, IMPORT_CTX, nowMs);
    if (!validation.ok) {
      errors.push({
        index: item.index,
        ...(format === 'netscape' ? { line: item.index } : {}),
        message: validation.errors.join(' '),
      });
      continue;
    }
    for (const warning of validation.warnings) {
      const where =
        format === 'netscape' ? `line ${item.index}` : `item ${item.index + 1}`;
      warnings.push(`${where} "${item.cookie.name}": ${warning}`);
    }
    cookies.push(applyImportFixes(item.cookie));
  }

  return { format, cookies, errors, warnings };
}

// ------------------------------------------------------------------ export

/** Deterministic export order: domain, then path, then name (code-point). */
function sortedForExport(cookies: ScmCookie[]): ScmCookie[] {
  return [...cookies].sort((a, b) => {
    if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return 0;
  });
}

/** EditThisCookie-compatible JSON (2-space pretty print, LF, trailing newline). */
export function exportJsonCookies(cookies: ScmCookie[]): string {
  const payload = sortedForExport(cookies).map((c) => ({
    domain: c.domain,
    hostOnly: c.hostOnly,
    httpOnly: c.httpOnly,
    name: c.name,
    path: c.path,
    sameSite: c.sameSite,
    secure: c.secure,
    session: c.session,
    storeId: c.storeId,
    value: c.value,
    ...(c.session || c.expirationDate === undefined ? {} : { expirationDate: c.expirationDate }),
  }));
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Netscape HTTP Cookie File (tab-separated, LF, trailing newline). The
 * format carries no sameSite information — everything round-trips as
 * 'unspecified'.
 */
export function exportNetscapeCookies(cookies: ScmCookie[]): string {
  const rows = sortedForExport(cookies).map((c) => {
    const bare = bareDomain(c.domain);
    const domain = c.hostOnly ? bare : `.${bare}`;
    const flag = c.hostOnly ? 'FALSE' : 'TRUE';
    const expiration = c.session || c.expirationDate === undefined ? '0' : String(c.expirationDate);
    const row = [
      domain,
      flag,
      c.path,
      c.secure ? 'TRUE' : 'FALSE',
      expiration,
      c.name,
      c.value,
    ].join('\t');
    return c.httpOnly ? `${HTTPONLY_PREFIX}${row}` : row;
  });
  return [...[NETSCAPE_HEADER, '# This is a generated file! Do not edit.', ''], ...rows].join(
    '\n',
  ).concat('\n');
}

/**
 * Request-header string (`k=v; k2=v2`). Attributes (Secure, HttpOnly,
 * SameSite, Domain, Path, Expires) are intentionally excluded: a Cookie
 * request header cannot carry them, so including them would corrupt the value.
 */
export function exportHeaderCookies(cookies: ScmCookie[]): string {
  return sortedForExport(cookies)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}
