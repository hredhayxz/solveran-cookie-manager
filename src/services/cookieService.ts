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
 * state. Domain-lock enforcement is a UI-layer concern (milestone 5) and
 * deliberately lives outside this module.
 */

const MAX_VALUE_BYTES = 4096;
/**
 * Values above this many "seconds" are actually epoch MILLISECONDS
 * (1e11 seconds ≈ year 5138) and get normalized down to seconds.
 */
const MS_EPOCH_THRESHOLD = 100_000_000_000;
/** How long a Clear-All snapshot stays undoable. */
export const UNDO_TTL_MS = 10_000;

const VALID_SAME_SITE: readonly ScmSameSite[] = ['no_restriction', 'lax', 'strict', 'unspecified'];

const valueEncoder = new TextEncoder();

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ------------------------------------------------------------- pure helpers

/** Strips the leading dot Chrome uses for domain cookies. */
export function bareDomain(domain: string): string {
  return domain.replace(/^\./, '');
}

/** Builds the request URL that scopes a cookie (scheme from `secure`; cookies are port-agnostic). */
export function cookieRequestUrl(cookie: Pick<ScmCookie, 'domain' | 'path' | 'secure'>): string {
  const host = bareDomain(cookie.domain);
  return `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path || '/'}`;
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

/** Pretty-printed JSON preview (2-space); null when the value is not JSON. */
export function jsonValuePreview(value: string): string | null {
  try {
    return JSON.stringify(JSON.parse(value) as unknown, null, 2);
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
  }

  // --- value (anything goes; some shapes deserve a heads-up)
  const valueBytes = byteLength(draft.value);
  if (valueBytes > MAX_VALUE_BYTES) {
    warnings.push(
      `Cookie value is ${valueBytes} bytes — browsers may reject values over ${MAX_VALUE_BYTES} bytes.`,
    );
  }
  if (draft.value.includes(';')) {
    warnings.push('Value contains ";" which breaks cookie-header (k=v; k2=v2) exports.');
  }
  if (/[\u0000-\u001f\u007f]/.test(draft.value)) {
    warnings.push('Value contains control characters.');
  }

  // --- cookie prefix rules
  if (draft.name.startsWith('__Host-')) {
    if (!draft.secure) {
      errors.push('__Host- cookies must be Secure.');
      autoFixes.push(AUTO_FIX_SECURE);
    }
    if (draft.path !== '/') {
      errors.push('__Host- cookies must have Path=/.');
      autoFixes.push(AUTO_FIX_PATH);
    }
    if (!draft.hostOnly && draft.domain !== '') {
      errors.push('__Host- cookies must not specify a Domain (they are host-only).');
      autoFixes.push(AUTO_FIX_DOMAIN);
    }
  }
  if (draft.name.startsWith('__Secure-') && !draft.secure) {
    errors.push('__Secure- cookies must be Secure.');
    autoFixes.push(AUTO_FIX_SECURE);
  }

  // --- SameSite=None requires Secure (auto-upgrade policy)
  if (draft.sameSite === 'no_restriction' && !draft.secure) {
    warnings.push('SameSite=None requires Secure — the cookie will be upgraded to Secure.');
    autoFixes.push(AUTO_FIX_SECURE);
  }

  // --- unrelated target domain (informational; the save proceeds)
  if (ctx.kind === 'ok' && !draft.hostOnly && draft.domain !== '') {
    const target = bareDomain(draft.domain).toLowerCase();
    const site = ctx.domain;
    if (
      target !== site &&
      !site.endsWith(`.${target}`) &&
      !target.endsWith(`.${site}`)
    ) {
      warnings.push(
        `Domain "${target}" is unrelated to the current site "${site}" — the cookie is saved anyway.`,
      );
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
      autoFixes.push(AUTO_FIX_MS);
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

  const prefixRequiresSecure =
    fixed.name.startsWith('__Host-') || fixed.name.startsWith('__Secure-');
  if ((prefixRequiresSecure || fixed.sameSite === 'no_restriction') && !fixed.secure) {
    fixed.secure = true;
    applied.push(AUTO_FIX_SECURE);
  }
  if (fixed.name.startsWith('__Host-') && fixed.path !== '/') {
    fixed.path = '/';
    applied.push(AUTO_FIX_PATH);
  }
  if (fixed.name.startsWith('__Host-') && !fixed.hostOnly && fixed.domain !== '') {
    fixed.hostOnly = true;
    fixed.domain = '';
    applied.push(AUTO_FIX_DOMAIN);
  }
  if (
    !fixed.session &&
    fixed.expirationDate !== undefined &&
    fixed.expirationDate !== null &&
    Number.isFinite(fixed.expirationDate) &&
    fixed.expirationDate > MS_EPOCH_THRESHOLD
  ) {
    fixed.expirationDate = Math.round(fixed.expirationDate / 1000);
    applied.push(AUTO_FIX_MS);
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
  const normalized: ScmCookie = {
    name: fixed.name,
    value: fixed.value,
    domain: hostOnly ? ctx.domain : `.${bareDomain(fixed.domain)}`,
    path: fixed.path === '' ? '/' : fixed.path,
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
    // Re-read through the API so the result reflects what was actually stored.
    const all = await chrome.cookies.getAll({
      url: cookieRequestUrl(normalized),
      name: fixed.name,
    });
    return { success: true, data: cookieToScmCookie(all[0] ?? created) };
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
    // so existence is confirmed with a read BEFORE removing.
    const existing = await chrome.cookies.get({ url, name: cookie.name });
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
  const results = await Promise.allSettled(
    snapshot.map((cookie) =>
      chrome.cookies.remove({
        url: cookieRequestUrl(cookie),
        name: cookie.name,
        storeId: cookie.storeId,
      }),
    ),
  );
  const removed = results.filter((r) => r.status === 'fulfilled').length;
  return { success: true, data: { removed, snapshot } };
}

// --------------------------------------------------------------- undo buffer

interface Snapshot {
  cookies: ScmCookie[];
  atMs: number;
}

/**
 * Single-slot undo buffer: the newest Clear-All replaces any previous
 * snapshot; restores expire after UNDO_TTL_MS (10 s).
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
