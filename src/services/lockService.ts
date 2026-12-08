import { bareDomain, normalizeDomainInput } from './cookieService';

/**
 * Domain lock: a user-managed protection list that gates destructive cookie
 * operations in the UI layer (Clear All / delete / save for a locked site).
 * The engine stays dependency-free by design — the popup consults this
 * service before it calls into the engine.
 *
 * Storage shape under chrome.storage.local key 'scm.domainLock'
 * (seeded by the background worker on install):
 *   { enabled: boolean, domains: string[] }   // bare hostnames, lowercase ASCII/punycode
 *
 * Every call degrades gracefully: a failing storage API never produces an
 * unhandled rejection — reads fall back to "unlocked", writes never overwrite
 * on a failed read, concurrent toggles are serialized, and failed writes warn
 * and return the pre-write state.
 */

export interface DomainLockState {
  enabled: boolean;
  domains: string[];
}

export const DOMAIN_LOCK_STORAGE_KEY = 'scm.domainLock';

const DEFAULT_LOCK: DomainLockState = { enabled: false, domains: [] };

/** Serializes read-modify-write toggles so concurrent calls cannot clobber each other. */
let writeQueue: Promise<unknown> = Promise.resolve();

function warn(message: string, err: unknown): void {
  console.warn(`Solveran Cookie Manager: ${message}`, err);
}

/**
 * Normalizes a domain to canonical lowercase ASCII/punycode with surrounding
 * whitespace and leading/trailing dots removed.
 */
function normalizeLockDomain(domain: string): string {
  const trimmed = domain.trim();
  if (trimmed === '') return '';
  const stripped = bareDomain(trimmed);
  if (stripped === '') return '';
  const punycoded = normalizeDomainInput(stripped);
  if (punycoded !== null && punycoded !== '') {
    return punycoded.toLowerCase();
  }
  return stripped.toLowerCase();
}

/** Validates unknown storage content into a safe, deduplicated lock state. */
function normalizeState(raw: unknown): DomainLockState {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_LOCK, domains: [] };
  const candidate = raw as { enabled?: unknown; domains?: unknown };
  const domains = Array.isArray(candidate.domains)
    ? Array.from(
        new Set(
          candidate.domains
            .filter((d): d is string => typeof d === 'string')
            .map((d) => normalizeLockDomain(d))
            .filter((d) => d !== ''),
        ),
      )
    : [];
  return { enabled: candidate.enabled === true && domains.length > 0, domains };
}

/** Reads persisted lock state without swallowing storage errors (for write paths). */
async function readLockStateStrict(): Promise<DomainLockState> {
  const result = await chrome.storage.local.get(DOMAIN_LOCK_STORAGE_KEY);
  return normalizeState(result[DOMAIN_LOCK_STORAGE_KEY]);
}

/** Reads the persisted lock state; unreadable storage reads as unlocked. */
export async function getLockState(): Promise<DomainLockState> {
  try {
    return await readLockStateStrict();
  } catch (err) {
    warn('domain lock state unavailable — treating as unlocked', err);
    return { ...DEFAULT_LOCK, domains: [] };
  }
}

/** True when the site (bare hostname) is locked and the lock is enabled. */
export async function isDomainLocked(domain: string): Promise<boolean> {
  const bare = normalizeLockDomain(domain);
  if (bare === '') return false;
  const state = await getLockState();
  return state.enabled && state.domains.includes(bare);
}

/**
 * Adds or removes the site from the lock list. When the list empties the
 * lock flips disabled; the first entry enables it. Serialized to prevent
 * concurrent read-modify-write races; aborts without writing if the read
 * fails. Returns the persisted state (or the pre-write state on write failure).
 */
export function toggleDomainLock(domain: string): Promise<DomainLockState> {
  const run = async (): Promise<DomainLockState> => {
    const bare = normalizeLockDomain(domain);
    if (bare === '') return getLockState();
    let current: DomainLockState;
    try {
      current = await readLockStateStrict();
    } catch (err) {
      warn('could not read the domain lock before toggling — aborting write', err);
      return { ...DEFAULT_LOCK, domains: [] };
    }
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
  };
  const next = writeQueue.then(run, run);
  writeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}
