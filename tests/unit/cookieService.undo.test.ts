import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UNDO_TTL_MS,
  UndoBuffer,
  cookieToScmCookie,
  deleteAllForDomain,
  listCookiesForTab,
} from '../../src/services/cookieService';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { ScmCookie } from '../../src/services/types';
import { installChromeMock, type SeedCookieOptions } from '../mocks/chrome';

const HTTPS_CTX = resolveTabUrl('https://example.com/');
const NOW_MS = 1_000_000_000_000;

/** Far-future epoch seconds (year 2030) — survives every mock clock. */
const PERSISTENT_EXP = 1_900_000_000;

function seedRow(): SeedCookieOptions[] {
  return [
    { url: 'https://example.com/', domain: 'example.com', name: 'host', value: 'h1' },
    { domain: '.example.com', name: 'domain', value: 'd1' },
    {
      url: 'https://example.com/',
      domain: 'example.com',
      name: 'secure',
      value: 's1',
      secure: true,
      httpOnly: true,
    },
    {
      url: 'https://example.com/',
      domain: 'example.com',
      name: 'persistent',
      value: 'p1',
      expirationDate: PERSISTENT_EXP,
    },
    { url: 'https://example.com/', domain: 'example.com', name: 'samesite', value: 'ss1', sameSite: 'strict' },
  ];
}

beforeEach(() => {
  installChromeMock({ activeTabUrl: 'https://example.com/' });
});

describe('clear-all → undo restores identical cookies', () => {
  it('restores every attribute of every wiped cookie', async () => {
    const handle = installChromeMock();
    for (const seed of seedRow()) handle.seedCookie(seed);
    const before = await listCookiesForTab(HTTPS_CTX);
    if (!before.success) {
      expect.unreachable('list failed');
      return;
    }
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(before.data, NOW_MS);

    const wipe = await deleteAllForDomain(HTTPS_CTX);
    expect(wipe.success).toBe(true);
    if (!wipe.success) return;
    expect(wipe.data.removed).toBe(5);
    const afterWipe = await listCookiesForTab(HTTPS_CTX);
    if (afterWipe.success) expect(afterWipe.data).toHaveLength(0);

    const undone = await buffer.undo(NOW_MS + 1000);
    expect(undone).toMatchObject({ success: true, data: { restored: 5 } });

    const restored = await listCookiesForTab(HTTPS_CTX);
    if (!restored.success) {
      expect.unreachable('list failed');
      return;
    }
    // Attribute-by-attribute identity (order differs only by re-creation time).
    const beforeSorted = [...before.data].sort((a, b) => (a.name < b.name ? -1 : 1));
    const restoredSorted = [...restored.data].sort((a, b) => (a.name < b.name ? -1 : 1));
    expect(restoredSorted.map((c) => ({ ...c, storeId: c.storeId }))).toEqual(
      beforeSorted.map((c) => ({ ...c, storeId: c.storeId })),
    );
    for (const cookie of restoredSorted) {
      expect(cookie).toMatchObject(
        expect.objectContaining({
          hostOnly: expect.any(Boolean),
          httpOnly: expect.any(Boolean),
          secure: expect.any(Boolean),
          session: expect.any(Boolean),
        }),
      );
    }
    // Spot-check the tricky attributes survived the set() round-trip.
    const secure = restoredSorted.find((c) => c.name === 'secure');
    expect(secure).toMatchObject({ secure: true, httpOnly: true });
    const persistent = restoredSorted.find((c) => c.name === 'persistent');
    expect(persistent).toMatchObject({
      session: false,
      expirationDate: PERSISTENT_EXP,
    });
    const samesite = restoredSorted.find((c) => c.name === 'samesite');
    expect(samesite).toMatchObject({ sameSite: 'strict' });
    void handle;
  });

  it('leaves cookies of other domains untouched', async () => {
    const handle = installChromeMock();
    handle.seedCookie({ domain: 'example.com', name: 'mine', value: '1' });
    handle.seedCookie({ domain: 'other.com', name: 'theirs', value: '1' });
    const before = await listCookiesForTab(HTTPS_CTX);
    if (!before.success) return;
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(before.data, NOW_MS);
    await deleteAllForDomain(HTTPS_CTX);
    await buffer.undo(NOW_MS + 100);
    const theirs = await chrome.cookies.getAll({ domain: 'other.com' });
    expect(theirs.map((c) => c.name)).toEqual(['theirs']);
  });
});

describe('TTL and single-slot semantics', () => {
  it('allows undo inside the 10 s window and blocks after it', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot(
      [{ name: 'a', value: '1', domain: 'example.com', path: '/', hostOnly: true, httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0' }],
      NOW_MS,
    );
    expect(buffer.canUndo(NOW_MS)).toBe(true);
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS - 1)).toBe(true);
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS)).toBe(false);
    const result = await buffer.undo(NOW_MS + UNDO_TTL_MS);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('expired') });
    // A failed (expired) undo consumed the slot.
    expect(buffer.canUndo(NOW_MS + UNDO_TTL_MS + 1)).toBe(false);
  });

  it('uses the default 10 s TTL when constructed without arguments', () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([], 0);
    expect(buffer.canUndo(UNDO_TTL_MS - 1)).toBe(true);
    expect(buffer.canUndo(UNDO_TTL_MS)).toBe(false);
  });

  it('replaces the previous snapshot on a new push (single slot)', async () => {
    const buffer = new UndoBuffer();
    const first: ScmCookie = { name: 'first', value: '1', domain: 'example.com', path: '/', hostOnly: true, httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0' };
    const second: ScmCookie = { name: 'second', value: '2', domain: 'example.com', path: '/', hostOnly: true, httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0' };
    buffer.pushSnapshot([first], NOW_MS);
    buffer.pushSnapshot([second], NOW_MS + 100);
    const undone = await buffer.undo(NOW_MS + 200);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['second']);
  });

  it('deep-clones snapshots so later mutations cannot corrupt undo', async () => {
    const buffer = new UndoBuffer();
    const cookie: ScmCookie = {
      name: 'a', value: 'original', domain: 'example.com', path: '/', hostOnly: true,
      httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
    };
    buffer.pushSnapshot([cookie], NOW_MS);
    cookie.value = 'mutated';
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar[0]?.value).toBe('original');
  });
});

describe('edge cases', () => {
  it('errors on undo without any snapshot', async () => {
    const buffer = new UndoBuffer();
    expect(await buffer.undo(NOW_MS)).toMatchObject({ success: false, error: /Nothing to undo/ });
  });

  it('succeeds with restored:0 for an empty snapshot', async () => {
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([], NOW_MS);
    expect(await buffer.undo(NOW_MS + 1)).toMatchObject({ success: true, data: { restored: 0 } });
  });

  it('skips already-expired cookies while restoring live ones', async () => {
    const handle = installChromeMock({ nowSeconds: NOW_MS / 1000 });
    const expired = handle.seedCookie({
      domain: 'example.com',
      name: 'stale',
      value: '1',
      expirationDate: NOW_MS / 1000 - 10,
    });
    const live = handle.seedCookie({ domain: 'example.com', name: 'live', value: '1' });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(expired), cookieToScmCookie(live)], NOW_MS);
    const undone = await buffer.undo(NOW_MS + 500);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['live']);
  });

  it('counts only successful restores when the API rejects mid-way', async () => {
    const handle = installChromeMock();
    const a = handle.seedCookie({ domain: 'example.com', name: 'a', value: '1' });
    const b = handle.seedCookie({ domain: 'example.com', name: 'b', value: '1' });
    const buffer = new UndoBuffer();
    buffer.pushSnapshot([cookieToScmCookie(a), cookieToScmCookie(b)], NOW_MS);
    await deleteAllForDomain(HTTPS_CTX); // jar is now empty
    vi.spyOn(chrome.cookies, 'set').mockRejectedValueOnce(new Error('boom'));
    const undone = await buffer.undo(NOW_MS + 100);
    expect(undone).toMatchObject({ success: true, data: { restored: 1 } });
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['b']);
  });

  it('clear() empties the buffer', async () => {
    const buffer = new UndoBuffer();
    const snapshotCookie: ScmCookie = {
      name: 'a', value: '1', domain: 'example.com', path: '/', hostOnly: true,
      httpOnly: false, secure: false, session: true, sameSite: 'lax', storeId: '0',
    };
    buffer.pushSnapshot([snapshotCookie], NOW_MS);
    expect(buffer.canUndo(NOW_MS + 1)).toBe(true);
    buffer.clear();
    expect(buffer.canUndo(NOW_MS + 1)).toBe(false);
    expect(await buffer.undo(NOW_MS + 1)).toMatchObject({ success: false });
  });
});
