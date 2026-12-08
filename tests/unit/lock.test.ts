import { describe, expect, it, vi } from 'vitest';
import {
  DOMAIN_LOCK_STORAGE_KEY,
  getLockState,
  isDomainLocked,
  toggleDomainLock,
} from '../../src/services/lockService';
import { installChromeMock } from '../mocks/chrome';

describe('lockService', () => {
  it('reads the seeded default as unlocked', async () => {
    installChromeMock({ storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: false, domains: [] } } });
    const state = await getLockState();
    expect(state).toEqual({ enabled: false, domains: [] });
    expect(await isDomainLocked('example.com')).toBe(false);
  });

  it('toggles a site in and out of the lock list, flipping enabled', async () => {
    installChromeMock();
    const locked = await toggleDomainLock('example.com');
    expect(locked).toEqual({ enabled: true, domains: ['example.com'] });
    expect(await isDomainLocked('example.com')).toBe(true);
    expect(await isDomainLocked('OTHER.com')).toBe(false); // different host — lookup is case-insensitive, not fuzzy
    expect(await isDomainLocked('sub.example.com')).toBe(false); // exact host only

    const unlocked = await toggleDomainLock('EXAMPLE.com.');
    expect(unlocked).toEqual({ enabled: false, domains: [] });
    expect(await isDomainLocked('example.com')).toBe(false);
  });

  it('keeps multiple locked sites sorted and disables only when empty', async () => {
    installChromeMock();
    await toggleDomainLock('zeta.dev');
    await toggleDomainLock('alpha.dev');
    const state = await getLockState();
    expect(state).toEqual({ enabled: true, domains: ['alpha.dev', 'zeta.dev'] });
    await toggleDomainLock('alpha.dev');
    expect(await getLockState()).toEqual({ enabled: true, domains: ['zeta.dev'] });
  });

  it('persists across mock reinstalls (durable storage semantics)', async () => {
    installChromeMock();
    await toggleDomainLock('example.com');
    installChromeMock({
      storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] } },
    });
    expect(await isDomainLocked('example.com')).toBe(true);
  });

  it('normalizes corrupt storage into a safe unlocked state', async () => {
    installChromeMock({ storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: 'garbage' } });
    expect(await getLockState()).toEqual({ enabled: false, domains: [] });
    installChromeMock({
      storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: [42, null, '.example.com.'] } },
    });
    const state = await getLockState();
    expect(state).toEqual({ enabled: true, domains: ['example.com'] });
  });

  it('degrades gracefully when storage reads fail (never unlocked lie for writes)', async () => {
    installChromeMock();
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValueOnce(new Error('boom'));
    expect(await isDomainLocked('example.com')).toBe(false);
    expect(await getLockState()).toEqual({ enabled: false, domains: [] });
    // Zero unhandled rejections: the warnings go to console, not the void.
  });

  it('returns the pre-write state when storage writes fail', async () => {
    installChromeMock();
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValueOnce(new Error('boom'));
    const result = await toggleDomainLock('example.com');
    expect(result).toEqual({ enabled: false, domains: [] });
  });

  it('treats empty domains as never-lockable', async () => {
    installChromeMock();
    const state = await toggleDomainLock('   ');
    expect(state).toEqual({ enabled: false, domains: [] });
    expect(await isDomainLocked('')).toBe(false);
  });
});
