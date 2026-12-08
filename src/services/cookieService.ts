import type {
  CookieDraft,
  ScmCookie,
  ScmSameSite,
  ServiceResult,
  TabContext,
  ValidationResult,
} from './types';

/**
 * The cookie core engine: listing, validation, saving, deletion, and the
 * undo snapshot buffer. Pure chrome.cookies orchestration — no DOM, no UI
 * state. Two deliberate scope boundaries, both owned by the UI layer in a
 * later milestone: Domain-lock enforcement (the lock gates the button that
 * calls deleteAllForDomain), and non-default cookie stores — saves always
 * target the default store ('0'); incognito support will extend
 * TabContext/CookieDraft with the active tab's storeId.
 */

/**
 * Chrome's per-cookie budget counts name + value together (RFC 6265 §6.1),
 * so both are checked against this limit.
 */
export const MAX_COOKIE_BYTES = 4096;
/**
 * Expirations above this many "seconds" are actually epoch MILLISECONDS
 * (1e11 seconds ≈ year 5138) and get normalized down to seconds.
 */
const MS_EPOCH_THRESHOLD = 100_000_000_000;
/** How long a Clear-All snapshot stays undoable (product spec: 5 seconds). */
export const UNDO_TTL_MS = 5_000;

const VALID_SAME_SITE: readonly ScmSameSite[] = ['no_restriction', 'lax', 'strict', 'unspecified'];

/** Cookie prefixes are matched case-insensitively (Chromium GetCookiePrefix, RFC 6265bis §5.6). */
const HOST_PREFIX = /^__host-/i;
const SECURE_PREFIX = /^__secure-/i;

/** Zero-width / bidirectional format characters that make cookie values look identical but differ. */
const FORMAT_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const valueEncoder = new TextEncoder();

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ------------------------------------------------------------- pure helpers

/**
 * Strips the leading dot Chrome uses for domain cookies and a trailing dot
 * (RFC 6265 §5.1.2 removes trailing dots in canonicalized host names).
 */
export function bareDomain(domain: string): string {
  return domain.replace(/^\./, '').replace(/\.+$/, '');
}

/**
 * Punycodes + lowercases a user-typed domain (IDN → "xn--…") and strips a
 * trailing dot. Empty input stays empty; returns null when unparseable.
 */
export function normalizeDomainInput(domain: string): string | null {
  const bare = domain.replace(/^\./, '').replace(/\.+$/, '').trim();
  if (bare === '') return '';
  try {
    return new URL(`https://${bare}/`).hostname.replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/**
 * Builds the request URL that scopes a cookie (scheme from `secure`; cookies
 * are port-agnostic). The path is canonicalized through the URL parser so
 * spaces are percent-encoded and the URL always path-matches the stored
 * cookie — validation rejects paths that would orphan a cookie ('?'/'#').
 */
export function cookieRequestUrl(cookie: Pick<ScmCookie, 'domain' | 'path' | 'secure'>): string {
  const scheme = cookie.secure ? 'https' : 'http';
  const base = new URL(`${scheme}://${bareDomain(cookie.domain)}/`);
  base.pathname = cookie.path === '' ? '/' : cookie.path;
  return base.toString();
}

/**
 * URL-parser canonicalization of a cookie path ('/a/../b' → '/b',
 * '/café' → '/caf%C3%A9'). Storing the canonical form keeps the cookie
 * reachable: a raw dot-segment or non-ASCII path would never path-match its
 * own canonicalized request URL, making the cookie invisible/undeletable.
 */
/** Exported for the import pipeline, which must canonicalize like saveCookie. */
export function canonicalizePath(path: string): string {
  if (path === '' || path === '/') return '/';
  return new URL(`http://canonicalize.invalid${path}`).pathname;
}

export function cookieToScmCookie(c: chrome.cookies.Cookie): ScmCookie {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    expirationDate: c.expirationDate,
    hostOnly: c.hostOnly,
    httpOnly: c.httpOnly,
    secure: c.secure,
    session: c.session,
    sameSite: (VALID_SAME_SITE as readonly string[]).includes(c.sameSite)
      ? (c.sameSite as ScmSameSite)
      : 'unspecified',
    storeId: c.storeId,
  };
}

/** UTF-8 byte length of a string (the 4096-byte cookie-value budget). */
export function byteLength(value: string): number {
  return valueEncoder.encode(value).length;
}

/** `decodeURIComponent` preview; null on malformed percent-encoding. */
export function decodeValuePreview(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Pretty-printed JSON preview (2-space); null when the value is not a JSON object/array. */
export function jsonValuePreview(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    // Scalars ("123", "null", '"str"') are not JSON documents worth previewing.
    if (parsed === null || typeof parsed !== 'object') return null;
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ listing

/**
 * Cookies that would be sent to the tab's URL (path/secure-scoped, domain
 * cookies of parent domains included). Cookie matching is by host, not port:
 * localhost:3000 and localhost:8080 share one jar, exactly like Chrome.
 */
export async function listCookiesForTab(ctx: TabContext): Promise<ServiceResult<ScmCookie[]>> {
  if (ctx.kind === 'restricted') {
    return { success: false, error: ctx.reason };
  }
  try {
    const cookies = await chrome.cookies.getAll({ url: ctx.url });
    const list = cookies.map(cookieToScmCookie);
    // Deterministic order: name (code-point), then domain, then path.
    list.sort((a, b) => {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      if (a.domain !== b.domain) return a.domain < b.domain ? -1 : 1;
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return 0;
    });
    return { success: true, data: list };
  } catch (err) {
    return { success: false, error: errorMessage(err) };
  }
}

// --------------------------------------------------------------- validation

const AUTO_FIX_SECURE = 'set secure=true';
const AUTO_FIX_PATH = 'set path=/';
const AUTO_FIX_DOMAIN = 'clear domain';
const AUTO_FIX_MS = 'normalize milliseconds to seconds';

/**
 * Validates an editable draft. Warnings never block a save; errors do.
 * `nowMs` is injectable for deterministic tests.
 */
export function validateCookieDraft(
  draft: CookieDraft,
  ctx: TabContext,
  nowMs: number = Date.now(),
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const autoFixes: string[] = [];
  const pushFix = (fix: string): void => {
    if (!autoFixes.includes(fix)) autoFixes.push(fix);
  };

  // --- name (RFC 6265 token-ish rules)
  if (draft.name === '') {
    errors.push('Cookie name is required.');
  } else {
    if (draft.name !== draft.name.trim()) {
      errors.push('Cookie name must not start or end with whitespace.');
    }
    if (/[\s=;]/.test(draft.name)) {
      errors.push('Cookie name must not contain whitespace, "=", or ";".');
    }
    if (CONTROL_CHARS.test(draft.name)) {
      warnings.push('Name contains control characters.');
    }
    if (FORMAT_CHARS.test(draft.name)) {
      warnings.push('Name contains zero-width or bidirectional format characters.');
    }
  }

  // --- value (anything goes; some shapes deserve a heads-up)
  if (draft.value.includes(';')) {
    warnings.push('Value contains ";" which breaks cookie-header (k=v; k2=v2) exports.');
  }
  if (CONTROL_CHARS.test(draft.value)) {
    warnings.push('Value contains control characters.');
  }
  if (FORMAT_CHARS.test(draft.value)) {
    warnings.push('Value contains zero-width or bidirectional format characters.');
  }

  // --- size budget: Chrome counts name + value together (RFC 6265 §6.1)
  const totalBytes = byteLength(draft.name) + byteLength(draft.value);
  if (totalBytes > MAX_COOKIE_BYTES) {
    warnings.push(
      `Cookie is ${totalBytes} bytes (name + value) — browsers may reject cookies over ${MAX_COOKIE_BYTES} bytes.`,
    );
  }

  // --- path (malformed paths would orphan the cookie: the derived request
  //     URL could path-match nothing, making the cookie invisible/undeletable)
  if (draft.path !== '') {
    if (!draft.path.startsWith('/')) {
      errors.push('Cookie path must start with "/".');
    }
    if (/\s/.test(draft.path)) {
      errors.push('Cookie path must not contain whitespace.');
    }
    if (/[?#]/.test(draft.path)) {
      errors.push('Cookie path must not contain "?" or "#".');
    }
    // Dot-segments and non-ASCII characters are legal but the cookie is
    // stored under the canonicalized path — say so up front.
    if (
      draft.path.startsWith('/') &&
      !/\s/.test(draft.path) &&
      !/[?#]/.test(draft.path)
    ) {
      const canonical = canonicalizePath(draft.path);
      if (canonical !== draft.path) {
        warnings.push(`Path will be canonicalized to "${canonical}".`);
      }
    }
  }

  // --- cookie prefix rules (case-insensitive, like Chromium)
  const nameLower = draft.name.toLowerCase();
  if (HOST_PREFIX.test(nameLower)) {
    if (!draft.secure) {
      errors.push('__Host- cookies must be Secure.');
      pushFix(AUTO_FIX_SECURE);
    }
    if (draft.path !== '/') {
      errors.push('__Host- cookies must have Path=/.');
      pushFix(AUTO_FIX_PATH);
    }
    if (draft.domain !== '') {
      errors.push('__Host- cookies must not specify a Domain (they are host-only).');
      pushFix(AUTO_FIX_DOMAIN);
    }
  }
  if (SECURE_PREFIX.test(nameLower) && !draft.secure) {
    errors.push('__Secure- cookies must be Secure.');
    pushFix(AUTO_FIX_SECURE);
  }

  // --- SameSite=None requires Secure (auto-upgrade policy)
  if (draft.sameSite === 'no_restriction' && !draft.secure) {
    warnings.push('SameSite=None requires Secure — the cookie will be upgraded to Secure.');
    pushFix(AUTO_FIX_SECURE);
  }

  // --- unrelated target domain (informational; the save proceeds)
  if (ctx.kind === 'ok' && !draft.hostOnly && draft.domain !== '') {
    const normalizedTarget = normalizeDomainInput(draft.domain);
    // Null = unparseable; '' = input that only contained dots/whitespace —
    // both would blow up inside the URL parser at save time, so block here.
    if (normalizedTarget === null || normalizedTarget === '') {
      errors.push('Domain is not a valid hostname.');
    } else {
      const target = normalizedTarget;
      const site = ctx.domain;
      if (
        target !== '' &&
        target !== site &&
        !site.endsWith(`.${target}`) &&
        !target.endsWith(`.${site}`)
      ) {
        warnings.push(
          `Domain "${target}" is unrelated to the current site "${site}" — the cookie is saved anyway.`,
        );
      }
    }
  }

  // --- expiration (seconds epoch; ms is auto-normalized)
  if (!draft.session) {
    const exp = draft.expirationDate;
    if (exp === undefined || exp === null) {
      errors.push('Persistent cookies need an expiration date — enable Session or pick a date.');
    } else if (!Number.isFinite(exp)) {
      errors.push('Expiration date must be a finite number.');
    } else if (exp > MS_EPOCH_THRESHOLD) {
      warnings.push('Expiration looks like milliseconds — it will be normalized to seconds.');
      pushFix(AUTO_FIX_MS);
      if (Math.round(exp / 1000) * 1000 <= nowMs) {
        errors.push('Expiration date is already in the past.');
      }
    } else if (exp <= 0) {
      errors.push('Expiration date must be after the epoch (0 or negative is invalid).');
    } else if (exp * 1000 <= nowMs) {
      errors.push('Expiration date is already in the past.');
    }
  }

  return { ok: errors.length === 0, errors, warnings, autoFixes };
}

/** Applies validate()'s machine fixes to a draft. Pure. */
export function applyAutoFixes(draft: CookieDraft): { draft: CookieDraft; applied: string[] } {
  const fixed: CookieDraft = { ...draft };
  const applied: string[] = [];
  const pushFix = (fix: string): void => {
    if (!applied.includes(fix)) applied.push(fix);
  };

  // Prefixes are matched case-insensitively (Chromium GetCookiePrefix).
  const prefixRequiresSecure = HOST_PREFIX.test(fixed.name) || SECURE_PREFIX.test(fixed.name);
  if ((prefixRequiresSecure || fixed.sameSite === 'no_restriction') && !fixed.secure) {
    fixed.secure = true;
    pushFix(AUTO_FIX_SECURE);
  }
  if (HOST_PREFIX.test(fixed.name) && fixed.path !== '/') {
    fixed.path = '/';
    pushFix(AUTO_FIX_PATH);
  }
  if (HOST_PREFIX.test(fixed.name) && fixed.domain !== '') {
    fixed.hostOnly = true;
    fixed.domain = '';
    pushFix(AUTO_FIX_DOMAIN);
  }
  if (
    !fixed.session &&
    fixed.expirationDate !== undefined &&
    fixed.expirationDate !== null &&
    Number.isFinite(fixed.expirationDate) &&
    fixed.expirationDate > MS_EPOCH_THRESHOLD
  ) {
    fixed.expirationDate = Math.round(fixed.expirationDate / 1000);
    pushFix(AUTO_FIX_MS);
  }
  return { draft: fixed, applied };
}

// -------------------------------------------------------------- persistence

/**
 * Single mapping used by both saveCookie and UndoBuffer so a restored cookie
 * lands with byte-identical attributes.
 */
function cookieToSetDetails(cookie: ScmCookie): chrome.cookies.SetDetails {
  return {
    url: cookieRequestUrl(cookie),
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    // Host-only cookies omit Domain entirely; domain cookies pass the bare host.
    ...(cookie.hostOnly ? {} : { domain: bareDomain(cookie.domain) }),
    // Preserve the cookie store (e.g. incognito) so undo restores cookies
    // into the exact store they came from.
    ...(cookie.storeId !== undefined ? { storeId: cookie.storeId } : {}),
    ...(cookie.session || cookie.expirationDate === undefined
      ? {}
      : { expirationDate: cookie.expirationDate }),
  };
}

export async function saveCookie(
  draft: CookieDraft,
  ctx: TabContext,
): Promise<ServiceResult<ScmCookie>> {
  if (ctx.kind === 'restricted') {
    return { success: false, error: ctx.reason };
  }
  const validation = validateCookieDraft(draft, ctx);
  if (!validation.ok) {
    return { success: false, error: validation.errors.join(' ') };
  }
  const { draft: fixed } = applyAutoFixes(draft);

  const hostOnly = fixed.hostOnly || fixed.domain === '';
  // User-typed domains are punycoded (IDN) so saves match the canonical host.
  const normalizedDomain = hostOnly
    ? ctx.domain
    : `.${normalizeDomainInput(fixed.domain) ?? bareDomain(fixed.domain)}`;
  const normalized: ScmCookie = {
    name: fixed.name,
    value: fixed.value,
    domain: normalizedDomain,
    // Store the canonicalized path so the cookie is always reachable through
    // its own request URL ('/a/../b' → '/b', '/café' → '/caf%C3%A9').
    path: canonicalizePath(fixed.path),
    expirationDate: fixed.session || fixed.expirationDate == null ? undefined : fixed.expirationDate,
    hostOnly,
    httpOnly: fixed.httpOnly,
    secure: fixed.secure,
    session: fixed.session,
    sameSite: fixed.sameSite,
    storeId: '0',
  };

  try {
    const created = await chrome.cookies.set(cookieToSetDetails(normalized));
    if (!created) {
      return { success: false, error: 'The browser rejected the cookie.' };
    }
    // set() resolves with exactly the cookie that was stored — re-reading
    // through getAll() could return an older same-name cookie instead.
    return { success: true, data: cookieToScmCookie(created) };
  } catch (err) {
    return { success: false, error: errorMessage(err) };
  }
}

export async function deleteCookie(
  cookie: ScmCookie,
): Promise<ServiceResult<{ removed: boolean }>> {
  try {
    const url = cookieRequestUrl(cookie);
    // chrome.cookies.remove resolves with details even when nothing matched,
    // so existence is confirmed with a read BEFORE removing — scoped to the
    // same store as the removal.
    const existing = await chrome.cookies.get({
      url,
      name: cookie.name,
      storeId: cookie.storeId,
    });
    if (!existing) {
      return { success: true, data: { removed: false } };
    }
    await chrome.cookies.remove({ url, name: cookie.name, storeId: cookie.storeId });
    return { success: true, data: { removed: true } };
  } catch (err) {
    return { success: false, error: errorMessage(err) };
  }
}

/**
 * Wipes every cookie visible to the tab's URL and returns the snapshot for
 * the undo buffer. NOTE: the Domain Lock (milestone 5) gates the UI button
 * that calls this — the engine itself stays dependency-free.
 */
export async function deleteAllForDomain(
  ctx: TabContext,
): Promise<ServiceResult<{ removed: number; snapshot: ScmCookie[] }>> {
  const listed = await listCookiesForTab(ctx);
  if (!listed.success) {
    return listed;
  }
  const snapshot = listed.data;
  // Removals are sequential: concurrent removes all read the jar before any
  // delete lands, so two same-shape removes can target the same cookie and
  // strand another. A per-cookie catch keeps going on individual failures.
  for (const cookie of snapshot) {
    try {
      await chrome.cookies.remove({
        url: cookieRequestUrl(cookie),
        name: cookie.name,
        storeId: cookie.storeId,
      });
    } catch {
      /* keep removing the rest; the diff below reports reality */
    }
  }
  // chrome.cookies.remove resolves with details even when nothing matched,
  // so a resolved promise is NOT proof of removal — re-list and diff the
  // jar against the snapshot for the true removal count.
  const after = await listCookiesForTab(ctx);
  const remainingKeys = new Set(
    after.success ? after.data.map((cookie) => `${cookie.storeId}|${cookie.domain}|${cookie.path}|${cookie.name}`) : [],
  );
  const removed = snapshot.filter(
    (cookie) => !remainingKeys.has(`${cookie.storeId}|${cookie.domain}|${cookie.path}|${cookie.name}`),
  ).length;
  return { success: true, data: { removed, snapshot } };
}

// --------------------------------------------------------------- undo buffer

interface Snapshot {
  cookies: ScmCookie[];
  atMs: number;
}

/**
 * Single-slot undo buffer: the newest Clear-All replaces any previous
 * snapshot; restores expire after UNDO_TTL_MS (5 s).
 */
export class UndoBuffer {
  private snapshot: Snapshot | null = null;
  private readonly ttlMs: number;

  constructor(ttlMs: number = UNDO_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  pushSnapshot(cookies: ScmCookie[], nowMs: number = Date.now()): void {
    this.snapshot = { cookies: cookies.map((c) => ({ ...c })), atMs: nowMs };
  }

  canUndo(nowMs: number = Date.now()): boolean {
    return this.snapshot !== null && nowMs - this.snapshot.atMs < this.ttlMs;
  }

  clear(): void {
    this.snapshot = null;
  }

  async undo(nowMs: number = Date.now()): Promise<ServiceResult<{ restored: number }>> {
    if (this.snapshot === null) {
      return { success: false, error: 'Nothing to undo.' };
    }
    if (nowMs - this.snapshot.atMs >= this.ttlMs) {
      this.snapshot = null;
      return { success: false, error: 'Undo window expired.' };
    }
    const cookies = this.snapshot.cookies;
    this.snapshot = null;
    let restored = 0;
    for (const cookie of cookies) {
      // Already-expired cookies are intentionally not resurrected.
      if (
        !cookie.session &&
        cookie.expirationDate !== undefined &&
        cookie.expirationDate * 1000 <= nowMs
      ) {
        continue;
      }
      try {
        await chrome.cookies.set(cookieToSetDetails(cookie));
        restored += 1;
      } catch {
        // Keep restoring the rest; only successes count.
      }
    }
    return { success: true, data: { restored } };
  }
}
