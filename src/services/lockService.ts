import { bareDomain } from './cookieService';

/**
 * Domain lock: a user-managed protection list that gates destructive cookie
 * operations in the UI layer (Clear All / delete / save for a locked site).
 * The engine stays dependency-free by design — the popup consults this
 * service before it calls into the engine.
 *
 * Storage shape under chrome.storage.local key 'scm.domainLock'
 * (seeded by the background worker on install):
 *   { enabled: boolean, domains: string[] }   // bare hostnames, lowercase
 *
 * Every call degrades gracefully: a failing storage API never produces an
 * unhandled rejection — reads fall back to "unlocked", writes warn and
 * return the last known state.
 */

export interface DomainLockState {
  enabled: boolean;
  domains: string[];
}

export const DOMAIN_LOCK_STORAGE_KEY = 'scm.domainLock';

const DEFAULT_LOCK: DomainLockState = { enabled: false, domains: [] };

function warn(message: string, err: unknown): void {
  console.warn(`Solveran Cookie Manager: ${message}`, err);
}

/** Validates unknown storage content into a safe lock state. */
function normalizeState(raw: unknown): DomainLockState {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_LOCK, domains: [] };
  const candidate = raw as { enabled?: unknown; domains?: unknown };
  const domains = Array.isArray(candidate.domains)
    ? candidate.domains
        .filter((d): d is string => typeof d === 'string')
        .map((d) => bareDomain(d).toLowerCase())
        .filter((d) => d !== '')
    : [];
  return { enabled: candidate.enabled === true && domains.length > 0, domains };
}

/** Reads the persisted lock state; unreadable storage reads as unlocked. */
export async function getLockState(): Promise<DomainLockState> {
  try {
    const result = await chrome.storage.local.get(DOMAIN_LOCK_STORAGE_KEY);
    return normalizeState(result[DOMAIN_LOCK_STORAGE_KEY]);
  } catch (err) {
    warn('domain lock state unavailable — treating as unlocked', err);
    return { ...DEFAULT_LOCK, domains: [] };
  }
}

/** True when the site (bare hostname) is locked and the lock is enabled. */
export async function isDomainLocked(domain: string): Promise<boolean> {
  const bare = bareDomain(domain).trim().toLowerCase();
  if (bare === '') return false;
  const state = await getLockState();
  return state.enabled && state.domains.includes(bare);
}

/**
 * Adds or removes the site from the lock list. When the list empties the
 * lock flips disabled; the first entry enables it. Returns the persisted
 * state (or the pre-write state when storage fails).
 */
export async function toggleDomainLock(domain: string): Promise<DomainLockState> {
  const bare = bareDomain(domain).trim().toLowerCase();
  if (bare === '') return getLockState();
  const current = await getLockState();
  const domains = current.domains.includes(bare)
    ? current.domains.filter((d) => d !== bare)
    : [...current.domains, bare].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const next: DomainLockState = { enabled: domains.length > 0, domains };
  try {
    await chrome.storage.local.set({ [DOMAIN_LOCK_STORAGE_KEY]: next });
    return next;
  } catch (err) {
    warn('could not persist the domain lock', err);
    return current;
  }
}
