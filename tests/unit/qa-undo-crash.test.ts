import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UNDO_TTL_MS,
  UndoBuffer,
  cookieToScmCookie,
  deleteAllForDomain,
  deleteCookie,
  listCookiesForTab,
  saveCookie,
} from '../../src/services/cookieService';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { ChromeMockHandle } from '../mocks/chrome';
import { installChromeMock } from '../mocks/chrome';
import type { CookieDraft, ScmCookie } from '../../src/services/types';

/**
 * QA hammer for the cookie engine's failure paths: UndoBuffer semantics
 * (TTL boundary, single slot, partial restore, store handling), and the
 * error paths of saveCookie / deleteCookie / deleteAllForDomain.
 *
 * The former "SOURCE BUG" it.fails() canaries (undo dropping storeId,
 * saveCookie's stale re-read) were converted to plain it() once the engine
 * was hardened — they now pin the FIXED behavior.
 */

const NOW_MS = 1_000_000_000_000;
/** Mock jar clock kept consistent with NOW_MS (mock clocks run in seconds). */
const NOW_S = NOW_MS / 1000;
const HTTPS_CTX = resolveTabUrl('https://example.com/');

let handle: ChromeMockHandle;

function scmCookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
  return {
    name: 'a',
    value: '1',
    domain: 'example.com',
    path: '/',
    hostOnly: true,
    httpOnly: false,
    secure: false,
    session: true,
    sameSite: 'lax',
    storeId: '0',
    ...overrides,
  };
}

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

beforeEach(() => {
  handle = installChromeMock({ activeTabUrl: 'https://example.com/', nowSeconds: NOW_S });
});

describe('UndoBuffer: restore across cookie stores', () => {
  it('restores a default-store snapshot cookie back into store 0 (control)', async () => {
    const seeded = handle.seedCookie({
      domain: 'example.com',
      name: 'plain',
      value: 'v0',
      storeId: '0',
    });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(seeded)], NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe).toMatchObject({ success: true, data: { removed: 1 } });
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const store0 = await chrome.cookies.getAll({ storeId: '0', name: 'plain' });
    expect(store0.map((c) => c.value)).toEqual(['v0']);
  });

  it('restores a store-1 snapshot cookie back into store 1 (storeId rides through cookieToSetDetails)', async () => {
    const seeded = handle.seedCookie({
      domain: 'example.com',
      name: 'incog',
      value: 'secret',
      storeId: '1',
    });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(seeded)], NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe).toMatchObject({ success: true, data: { removed: 1 } });
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    // The snapshot cookie had storeId '1', so the restore must target store 1.
    const inStore1 = await chrome.cookies.getAll({ storeId: '1' });
    expect(inStore1.map((c) => c.name)).toEqual(['incog']);
    const inStore0 = await chrome.cookies.getAll({ storeId: '0' });
    expect(inStore0.map((c) => c.name)).toEqual([]);
  });

  it('restores same-name cookies from stores 0 and 1 into their own stores without collapsing them', async () => {
    const regular = handle.seedCookie({
      domain: 'example.com',
      name: 'sid',
      value: 'regular',
      storeId: '0',
    });
    const incognito = handle.seedCookie({
      domain: 'example.com',
      name: 'sid',
      value: 'incognito',
      storeId: '1',
    });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(regular), cookieToScmCookie(incognito)], NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe).toMatchObject({ success: true, data: { removed: 2 } });
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 2 } });
    // Both snapshot cookies must come back, each in its own store.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar).toHaveLength(2);
    const inStore1 = await chrome.cookies.getAll({ storeId: '1' });
    expect(inStore1.map((c) => c.value)).toEqual(['incognito']);
    const inStore0 = await chrome.cookies.getAll({ storeId: '0' });
    expect(inStore0.map((c) => c.value)).toEqual(['regular']);
  });
});

describe('UndoBuffer: duplicate names across domains and paths', () => {
  it('restores every same-name cookie when domain/path differ', async () => {
    const appCtx = resolveTabUrl('https://example.com/app/page');
    handle.seedCookie({ domain: 'example.com', name: 'sid', value: 'host-root' });
    handle.seedCookie({ domain: '.example.com', name: 'sid', value: 'domain-root' });
    handle.seedCookie({ domain: 'example.com', name: 'sid', value: 'host-app', path: '/app/' });
    const listed = await listCookiesForTab(appCtx);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    expect(listed.data).toHaveLength(3);
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(listed.data, NOW_MS);
    const wipe = await deleteAllForDomain(appCtx);
    expect(wipe).toMatchObject({ success: true, data: { removed: 3 } });
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 3 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/app/page' });
    expect(jar).toHaveLength(3);
    const byKey = new Map(jar.map((c) => [`${c.domain}|${c.path}`, c.value]));
    expect(byKey.get('example.com|/')).toBe('host-root');
    expect(byKey.get('.example.com|/')).toBe('domain-root');
    expect(byKey.get('example.com|/app/')).toBe('host-app');
  });
});

describe('UndoBuffer: snapshot immutability', () => {
  it('survives array and element mutations made after pushSnapshot', async () => {
    const original = scmCookie({ name: 'a', value: 'orig' });
    const list = [original];
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(list, NOW_MS);
    // Mutate everything the caller still holds references to.
    original.value = 'mutated';
    const viaList = list[0];
    if (viaList) viaList.name = 'renamed';
    list.push(scmCookie({ name: 'intruder', value: 'x' }));
    list.length = 0;
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['a']);
    expect(jar[0]?.value).toBe('orig');
  });
});

describe('UndoBuffer: TTL boundary', () => {
  it('allows undo at TTL-1 and consumes the slot for a second attempt', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([scmCookie()], NOW_MS);
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS - 1)).toBe(true);
    const undone = await buffer.undo(NOW_MS + UNDO_TTL_MS - 1);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    // The successful undo emptied the slot: a later attempt is "nothing to
    // undo", not "expired".
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS)).toBe(false);
    expect(await buffer.undo(NOW_MS + UNDO_TTL_MS + 1)).toMatchObject({
      success: false,
      error: 'Nothing to undo.',
    });
  });

  it('rejects undo at exactly TTL, consumes the slot, and re-arms on a fresh push', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([scmCookie({ name: 'first' })], NOW_MS);
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS)).toBe(false);
    expect(await buffer.undo(NOW_MS + UNDO_TTL_MS)).toMatchObject({
      success: false,
      error: 'Undo window expired.',
    });
    // Expiry consumed the slot...
    expect(await buffer.undo(NOW_MS + UNDO_TTL_MS + 1)).toMatchObject({
      success: false,
      error: 'Nothing to undo.',
    });
    // ...but a new push re-arms it well past the old deadline.
    buffer.pushSnapshot([scmCookie({ name: 'second' })], NOW_MS + UNDO_TTL_MS + 100);
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS + 200)).toBe(true);
    const reUndone = await buffer.undo(NOW_MS + UNDO_TTL_MS + 200);
    expect(reUndone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['second']);
  });

  it('honors a custom TTL constructor argument at the exact boundary', () => {
    const buffer = new UndoBuffer(5000);
    buffer.pushSnapshot([scmCookie()], 0);
    expect(buffer.canUndo(4999)).toBe(true);
    expect(buffer.canUndo(5000)).toBe(false);
  });
});

describe('UndoBuffer: push → undo → push → undo sequences', () => {
  it('supports consecutive push/undo cycles with the newest snapshot each time', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([scmCookie({ name: 'a', value: '1' })], NOW_MS);
    const first = await buffer.undo(NOW_MS + 10);
    expect(first).toMatchObject({ success: true, data: { restored: 1 } });
    buffer.pushSnapshot([scmCookie({ name: 'b', value: '2' })], NOW_MS + 20);
    const second = await buffer.undo(NOW_MS + 30);
    expect(second).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['a', 'b']);
    expect(await buffer.undo(NOW_MS + 40)).toMatchObject({
      success: false,
      error: 'Nothing to undo.',
    });
  });

  it('keeps working with the real clock via the default nowMs arguments', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([scmCookie({ name: 'wallclock', value: '1' })]);
    expect(buffer.canUndo()).toBe(true);
    expect(await buffer.undo()).toMatchObject({ success: true, data: { restored: 1 } });
  });
});

describe('UndoBuffer: partial restore under API failures', () => {
  it('restores the survivors when chrome.cookies.set rejects for 2 of 5 cookies', async () => {
    for (const name of ['c1', 'c2', 'c3', 'c4', 'c5']) {
      handle.seedCookie({ domain: 'example.com', name, value: `v-${name}` });
    }
    const listed = await listCookiesForTab(HTTPS_CTX);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(listed.data, NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe).toMatchObject({ success: true, data: { removed: 5 } });

    vi.spyOn(chrome.cookies, 'set')
      .mockRejectedValueOnce(new Error('boom-1'))
      .mockRejectedValueOnce(new Error('boom-2'));

    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 3 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['c3', 'c4', 'c5']);
    // The buffer is spent even after a partial restore (single-shot semantics).
    expect(buffer.canUndo(NOW_MS + 200)).toBe(false);
  });
});

describe('deleteAllForDomain under API failures', () => {
  it('counts only fulfilled removes when chrome.cookies.remove rejects for 2 of 4 cookies', async () => {
    for (const name of ['a', 'b', 'c', 'd']) {
      handle.seedCookie({ domain: 'example.com', name, value: 'v' });
    }
    vi.spyOn(chrome.cookies, 'remove')
      .mockRejectedValueOnce(new Error('boom-1'))
      .mockRejectedValueOnce(new Error('boom-2'));

    const result = await deleteAllForDomain(HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.removed).toBe(2);
    expect(result.data.snapshot).toHaveLength(4);
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['a', 'b']);
  });

  it('fails gracefully for a restricted context without touching the cookies API', async () => {
    const getAllSpy = vi.spyOn(chrome.cookies, 'getAll');
    const result = await deleteAllForDomain(resolveTabUrl('chrome://settings/'));
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining('chrome://'),
    });
    expect(getAllSpy).not.toHaveBeenCalled();
  });
});

describe('saveCookie error paths', () => {
  it('reports failure without throwing when chrome.cookies.set rejects', async () => {
    vi.spyOn(chrome.cookies, 'set').mockRejectedValueOnce(new Error('boom'));
    const result = await saveCookie(draft({ name: 'rejected' }), HTTPS_CTX);
    expect(result).toMatchObject({ success: false, error: 'boom' });
    const jar = await chrome.cookies.getAll({});
    expect(jar).toHaveLength(0);
  });

  it('reports "The browser rejected the cookie." when set resolves nullish', async () => {
    vi.spyOn(chrome.cookies, 'set').mockImplementation(
      async () => undefined as unknown as chrome.cookies.Cookie,
    );
    const result = await saveCookie(draft({ name: 'ghost' }), HTTPS_CTX);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('rejected') });
    const jar = await chrome.cookies.getAll({});
    expect(jar).toHaveLength(0);
  });

  it('succeeds without any verification read — getAll is never called during a save', async () => {
    // saveCookie used to re-read through getAll({url, name}) after set(); that
    // verification read is gone — set() resolves with exactly the stored
    // cookie. A save therefore cannot fail or corrupt via a rejecting read,
    // and the getAll spy stays a silent witness (a mockRejectedValueOnce here
    // would never be consumed and would surface as an unhandled rejection).
    const getAllSpy = vi.spyOn(chrome.cookies, 'getAll');
    const result = await saveCookie(draft({ name: 'survivor', value: 'kept' }), HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ name: 'survivor', value: 'kept', hostOnly: true });
    expect(getAllSpy).not.toHaveBeenCalled();
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'survivor' });
    expect(jar.map((c) => c.value)).toEqual(['kept']);
  });

  it('returns the fresh stored cookie when no older same-name cookie exists (control)', async () => {
    const result = await saveCookie(draft({ name: 'sid', value: 'new-host-value' }), HTTPS_CTX);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ value: 'new-host-value', hostOnly: true });
  });

  it('returns the just-saved cookie even when an older same-name cookie already exists', async () => {
    // Pre-existing host-only cookie, same name and path as the cookie about to be saved.
    handle.seedCookie({ domain: 'example.com', name: 'sid', value: 'old-host-value' });
    const result = await saveCookie(
      draft({ name: 'sid', value: 'new-domain-value', hostOnly: false, domain: 'example.com' }),
      HTTPS_CTX,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    // set() resolves with the cookie that was just stored — no stale re-read.
    expect(result.data.value).toBe('new-domain-value');
    expect(result.data).toMatchObject({ hostOnly: false, domain: '.example.com' });
    // The jar holds both cookies: the new domain cookie and the old host-only one.
    const jar = [...handle.state.jar.values()];
    expect(jar.map((c) => c.value).sort()).toEqual(['new-domain-value', 'old-host-value']);
  });
});

describe('deleteCookie error paths', () => {
  it('degrades gracefully when the existence pre-check rejects', async () => {
    const seeded = handle.seedCookie({ domain: 'example.com', name: 'victim', value: 'v' });
    vi.spyOn(chrome.cookies, 'get').mockRejectedValueOnce(new Error('boom'));
    const result = await deleteCookie(cookieToScmCookie(seeded));
    expect(result).toMatchObject({ success: false, error: 'boom' });
    // The cookie survived the failed pre-check...
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'victim' });
    expect(jar).toHaveLength(1);
    // ...and a retry (the spy was one-shot) deletes it cleanly.
    const retry = await deleteCookie(cookieToScmCookie(seeded));
    expect(retry).toMatchObject({ success: true, data: { removed: true } });
  });
});

describe('UndoBuffer: expiration skip boundary', () => {
  it('skips a cookie expiring exactly at undo time and restores one expiring a second later', async () => {
    const boundary = handle.seedCookie({
      domain: 'example.com',
      name: 'boundary',
      value: '1',
      expirationDate: NOW_S,
    });
    const fresh = handle.seedCookie({
      domain: 'example.com',
      name: 'fresh',
      value: '1',
      expirationDate: NOW_S + 1,
    });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(boundary), cookieToScmCookie(fresh)], NOW_MS);
    const undone = await buffer.undo(NOW_MS);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['fresh']);
  });
});

describe('UndoBuffer: tricky attribute round-trips', () => {
  it('restores __Host-, __Secure- and httpOnly cookies through chrome.cookies.set prefix rules', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(
      [
        scmCookie({ name: '__Host-a', value: 'h', hostOnly: true, secure: true, sameSite: 'lax' }),
        scmCookie({
          name: '__Secure-b',
          value: 's',
          domain: '.example.com',
          hostOnly: false,
          secure: true,
          sameSite: 'no_restriction',
        }),
        scmCookie({ name: 'lock', value: 'l', httpOnly: true, sameSite: 'strict' }),
      ],
      NOW_MS,
    );
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 3 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar).toHaveLength(3);
    const byName = new Map(jar.map((c) => [c.name, c]));
    expect(byName.get('__Host-a')).toMatchObject({
      hostOnly: true,
      secure: true,
      path: '/',
      domain: 'example.com',
    });
    expect(byName.get('__Secure-b')).toMatchObject({
      hostOnly: false,
      secure: true,
      domain: '.example.com',
    });
    expect(byName.get('lock')).toMatchObject({ httpOnly: true, secure: false, hostOnly: true });
  });
});

describe('scale sanity: 300 cookies', () => {
  it('snapshots, wipes and restores 300 cookies within a sane time budget', async () => {
    for (let i = 0; i < 300; i++) {
      handle.seedCookie({
        domain: 'example.com',
        name: `k${String(i).padStart(3, '0')}`,
        value: `v${i}`,
      });
    }
    const listed = await listCookiesForTab(HTTPS_CTX);
    expect(listed.success).toBe(true);
    if (!listed.success) return;
    expect(listed.data).toHaveLength(300);

    const buffer = new UndoBuffer();
    buffer.pushSnapshot(listed.data, NOW_MS);
    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe).toMatchObject({ success: true, data: { removed: 300 } });

    const startedAt = Date.now();
    const undone = await buffer.undo(NOW_MS + 1000);
    const elapsedMs = Date.now() - startedAt;
    expect(undone).toMatchObject({ success: true, data: { restored: 300 } });
    expect(elapsedMs).toBeLessThan(2000);
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar).toHaveLength(300);
  });
});
