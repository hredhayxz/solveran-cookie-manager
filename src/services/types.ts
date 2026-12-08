/**
 * Shared types for the Solveran Cookie Manager engine.
 * Pure data contracts — no DOM, no chrome.* calls.
 */

/** SameSite values exactly as the chrome.cookies API spells them. */
export type ScmSameSite = 'no_restriction' | 'lax' | 'strict' | 'unspecified';

/** Normalized internal mirror of chrome.cookies.Cookie. */
export interface ScmCookie {
  name: string;
  value: string;
  /** Chrome stores domain cookies with a leading dot (".example.com"); host-only cookies without one. */
  domain: string;
  path: string;
  /** Epoch SECONDS (chrome convention); undefined for session cookies. */
  expirationDate?: number;
  hostOnly: boolean;
  httpOnly: boolean;
  secure: boolean;
  session: boolean;
  sameSite: ScmSameSite;
  storeId: string;
}

/** The active tab, classified for cookie operations. */
export interface OkTabContext {
  kind: 'ok';
  url: string;
  /** URL hostname, already punycode-normalized for IDN domains. */
  domain: string;
  scheme: string;
  isLocal: boolean;
}

/** A page the cookies API cannot manage (browser pages, file://, data:, …). */
export interface RestrictedTabContext {
  kind: 'restricted';
  url: string;
  scheme: string;
  reason: string;
}

export type TabContext = OkTabContext | RestrictedTabContext;

/**
 * Editable cookie shape used by the add/edit UI. `domain: ''` means
 * "host-only cookie for the current tab's domain".
 */
export interface CookieDraft {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Epoch seconds (or milliseconds — auto-normalized); null/undefined when session. */
  expirationDate?: number | null;
  session: boolean;
  hostOnly: boolean;
  httpOnly: boolean;
  secure: boolean;
  sameSite: ScmSameSite;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** Machine-applicable fixes (descriptions also used by applyAutoFixes). */
  autoFixes: string[];
}

export type ServiceResult<T> =
  | { success: true; data: T }
  | { success: false; error: string };
