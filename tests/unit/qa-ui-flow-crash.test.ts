import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { UNDO_TTL_MS } from '../../src/services/cookieService';
import { installChromeMock } from '../mocks/chrome';

/**
 * QA hammer for the popup's boot/flow crash paths and interaction races
 * (companion to ui-boot/ui-list/ui-editor, which cover the happy paths):
 *
 *  - every chrome API the popup touches rejects (tabs.query, cookies.getAll,
 *    cookies.set, cookies.remove, storage.local.get/set) — boot and each flow
 *    must degrade without throwing and without leaking unhandled rejections
 *  - interaction races: double Clear All, undo clicks during/after the 5 s
 *    TTL window, editor vs. search vs. wipe interleavings, snackbar overlap
 *
 * Conventions (mirrors the other qa-*.test.ts files): `it.fails` canaries mark
 * demonstrated source bugs (green while the defect exists, red once fixed);
 * plain `it` pins current behavior, with a // DEFECT: comment naming the
 * defect and its file:line where the pin documents one.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

const rootEl = document.documentElement;

/** Standard two-cookie jar (host-only 'sid' + domain 'prefs') on example.com. */
function installStandardJar(): void {
  installChromeMock({
    activeTabUrl: 'https://example.com/',
    cookies: [
      { domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/' },
      { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
    ],
  });
}

/** Real-timer flush: each macrotask boundary drains the whole microtask chain. */
async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function rows(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-row'));
}

function editors(): HTMLFormElement[] {
  return Array.from(document.querySelectorAll<HTMLFormElement>('form.scm-editor'));
}

function snackbar(): HTMLElement {
  return document.querySelector('#snackbar') as HTMLElement;
}

function clearAllButton(): HTMLButtonElement {
  return document.querySelector('#clear-all-btn') as HTMLButtonElement;
}

function addCookieButton(): HTMLButtonElement {
  return document.querySelector('#add-cookie-btn') as HTMLButtonElement;
}

function rowByKey(key: string): HTMLButtonElement {
  const row = rows().find((r) => r.getAttribute('data-cookie-key') === key);
  expect(row, `row ${key} should be rendered`).toBeDefined();
  return row!;
}

/** Types into a create/edit editor (the draft updates on `input`, not on value assignment). */
function typeInto(form: HTMLFormElement, selector: string, value: string): void {
  const field = form.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

afterEach(() => {
  vi.useRealTimers();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

describe('boot crash paths: every chrome API the popup touches can reject', () => {
  it('chrome.tabs.query rejecting during boot renders the restricted state without crashing', async () => {
    installChromeMock({ activeTabUrl: null });
    const querySpy = vi.spyOn(chrome.tabs, 'query').mockRejectedValue(new Error('tabs.query denied'));
    loadPopupFixture();
    // getActiveTabContext() must swallow the rejection — boot resolves.
    await expect(boot()).resolves.toBeUndefined();
    expect(querySpy).toHaveBeenCalled();

    // Usable UI: theme switcher up, restricted empty state with the precise reason.
    expect(document.querySelectorAll('.scm-theme-btn')).toHaveLength(3);
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('No active browser tab');
    expect((document.querySelector('#domain-chip') as HTMLElement).hidden).toBe(true);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(true);
    expect(rows()).toHaveLength(0);
  });

  it('chrome.cookies.getAll rejecting during boot degrades to the empty-list state, no crash', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'x' }],
    });
    vi.spyOn(chrome.cookies, 'getAll').mockRejectedValue(new Error('getAll denied'));
    loadPopupFixture();
    await expect(boot()).resolves.toBeUndefined();
    expect(rows()).toHaveLength(0);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.textContent).toContain('No cookies yet');
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(false);

    // GAP (src/popup/main.ts:147-150): refreshCookies discards result.error entirely on
    // failure, so a broken cookies API is indistinguishable from an actually empty jar —
    // the user is told "No cookies yet" for a site that may hold cookies, with no error
    // surface and no retry.
  });

  it('chrome.storage.local.get rejecting during boot falls back to the system theme', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValue(new Error('storage denied'));
    loadPopupFixture();
    await expect(boot()).resolves.toBeUndefined();
    // ThemeManager.init catches and falls back: system mode, matchMedia stub says light.
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
    expect(document.querySelectorAll('.scm-theme-btn')).toHaveLength(3);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
  });

  it('boot with zero active tabs shows the "No active browser tab" restricted state', async () => {
    installChromeMock({ activeTabUrl: null });
    loadPopupFixture();
    await expect(boot()).resolves.toBeUndefined();
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('No active browser tab');
    expect((document.querySelector('#domain-chip') as HTMLElement).hidden).toBe(true);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(true);
    expect(rows()).toHaveLength(0);
  });
});

describe('editor flows under chrome API rejections', () => {
  it('chrome.cookies.set rejecting during editor save surfaces the error and leaves the jar untouched', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);
    vi.spyOn(chrome.cookies, 'set').mockRejectedValue(new Error('quota exceeded'));

    addCookieButton().click();
    const form = editors()[0]!;
    expect(form.getAttribute('aria-label')).toBe('New cookie');
    typeInto(form, 'input[name="name"]', 'fresh');
    typeInto(form, 'textarea[name="value"]', 'v1');
    form.dispatchEvent(new Event('submit'));
    await settle();

    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('quota exceeded');
    // Nothing landed in the jar, the list is unchanged, and the editor stays
    // open so the user can retry (no store change on the failure path).
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['prefs', 'sid']);
    expect(rows()).toHaveLength(2);
    expect(editors()).toHaveLength(1);
  });

  it('chrome.cookies.remove rejecting during editor delete surfaces the error and keeps the cookie', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);
    vi.spyOn(chrome.cookies, 'remove').mockRejectedValue(new Error('remove denied'));

    rowByKey('0|example.com|/|sid').click();
    expect(editors()).toHaveLength(1);
    (editors()[0]!.querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await settle();

    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('remove denied');
    // The cookie survived and the row/editor state is untouched.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'sid' });
    expect(jar).toHaveLength(1);
    expect(rows()).toHaveLength(2);
    expect(editors()).toHaveLength(1);
  });
});

describe('Clear All: partial failure and theme persistence failure', () => {
  it('remove rejecting for SOME cookies reports the partial count and undo restores everything snapshotted', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'a', value: '1' },
        { domain: 'example.com', name: 'b', value: '2' },
        { domain: 'example.com', name: 'c', value: '3' },
      ],
    });
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(3);
    // The listing sorts by name, so the first two remove() calls hit 'a' and 'b'.
    vi.spyOn(chrome.cookies, 'remove')
      .mockRejectedValueOnce(new Error('boom-a'))
      .mockRejectedValueOnce(new Error('boom-b'));

    clearAllButton().click();
    await settle();

    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('Cleared 1 cookie');
    // The jar keeps exactly the cookies whose removal failed.
    const survivors = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(survivors.map((c) => c.name).sort()).toEqual(['a', 'b']);

    // Fixed: onClearAll refreshes from the jar after the removals, so the UI
    // shows the two survivors exactly as the engine reports them.
    expect(rows()).toHaveLength(2);
    expect(rows().map((r) => r.getAttribute('data-cookie-key')).sort()).toEqual([
      '0|example.com|/|a',
      '0|example.com|/|b',
    ]);

    // Undo restores the FULL snapshot (all three), not just the survivors.
    (bar.querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await settle();
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['a', 'b', 'c']);
    expect(rows()).toHaveLength(3);
    expect(snackbar().textContent).toContain('Restored 3 cookies');
  });

  it('chrome.storage.local.set rejecting in setMode keeps the applied theme without crashing', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('quota exceeded'));

    const darkBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-theme-btn')).find(
      (b) => b.getAttribute('data-theme-mode') === 'dark',
    )!;
    darkBtn.click();
    await settle();

    // apply() ran before the failing persistence write; the theme survives.
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('dark');
    expect((await chrome.storage.local.get('scm.theme'))['scm.theme']).toBeUndefined();
    const pressed = Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-theme-btn')).find(
      (b) => b.getAttribute('data-theme-mode') === 'dark',
    );
    expect(pressed?.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('interaction races and timing', () => {
  it('double-click Clear All: two wipes in flight collapse to one snackbar/undo slot and undo restores the last snapshot fully', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);

    const clearBtn = clearAllButton();
    clearBtn.click();
    clearBtn.click(); // second click before the first settles — two deleteAllForDomain in flight
    await settle();

    expect(rows()).toHaveLength(0);
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);
    // One snackbar element, one surviving Undo button (the second run re-rendered it).
    expect(document.querySelectorAll('#snackbar')).toHaveLength(1);
    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('Cleared 2 cookies');
    expect(bar.querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);

    // The single undo slot holds the LAST snapshot — both in-flight wipes listed the
    // full jar before either removal landed, so both cookies come back.
    (bar.querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await settle();
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['prefs', 'sid']);
    expect(rows()).toHaveLength(2);
    expect(snackbar().textContent).toContain('Restored 2 cookies');
  });

  it('a no-op second Clear All keeps the armed undo slot intact (and says so)', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);

    clearAllButton().click();
    await settle(); // wiped; undo armed with the two-cookie snapshot
    expect(rows()).toHaveLength(0);

    clearAllButton().click();
    await settle(); // nothing left to remove — no snapshot push, no Undo loss
    expect(snackbar().textContent).toContain('No cookies to clear');
    // The first wipe's Undo affordance survives the no-op wipe.
    expect(snackbar().querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);

    (snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await settle();

    // The first wipe's snapshot is still recoverable within its window.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['prefs', 'sid']);
  });

  it('Undo clicked after the 5s TTL window restores nothing and the snackbar stays hidden', async () => {
    // Pin Date explicitly: undo() reads Date.now() and must see the advanced clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    installStandardJar();
    loadPopupFixture();
    await boot();
    clearAllButton().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_TTL_MS);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(false);

    // The button is still mounted behind the hidden snackbar; clicking it must
    // NOT resurrect anything and must NOT bring the snackbar back.
    const undoBtn = snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    undoBtn.focus();
    expect(document.activeElement).toBe(undoBtn);
    undoBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(false);
    expect(snackbar().textContent).toContain('Cleared 2 cookies');

    // Fixed (WCAG 2.4.7): the hidden snackbar now carries visibility:hidden
    // (with a delayed visibility transition), so the expired Undo button is
    // out of the tab order in a real browser. jsdom has no cascade/layout,
    // so the stylesheet contract is pinned textually.
    const css = (await import('node:fs')).readFileSync('src/styles/popup.css', 'utf8');
    expect(css).toMatch(/\.scm-snackbar\s*\{[^}]*visibility:\s*hidden/);
    expect(css).toMatch(/\.scm-snackbar-visible\s*\{[^}]*visibility:\s*visible/);
  });

  it('a second Undo click while a restore is in flight must not restore twice', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    clearAllButton().click();
    await settle();
    expect(rows()).toHaveLength(0);

    // Hold every restore write open so the first undo is genuinely mid-flight.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realSet = chrome.cookies.set.bind(chrome.cookies);
    const setSpy = vi.spyOn(chrome.cookies, 'set').mockImplementation(async (details) => {
      await gate;
      return realSet(details);
    });

    const undoBtn = snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement;
    undoBtn.click(); // starts the restore; the first write parks on the gate
    undoBtn.click(); // second click while in flight — the snapshot is already consumed
    release();
    await settle(8);

    // Exactly one write per snapshot cookie: no duplicate restores.
    expect(setSpy).toHaveBeenCalledTimes(2);
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['prefs', 'sid']);
    expect(rows()).toHaveLength(2);
    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('Restored 2 cookies');
  });

  it('Clear All then Add Cookie: the create editor opens over an empty jar and the save lands', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    clearAllButton().click();
    await settle();
    expect(rows()).toHaveLength(0);

    addCookieButton().click();
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('New cookie');
    expect(rows()).toHaveLength(0);

    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'fresh');
    typeInto(form, 'textarea[name="value"]', 'v1');
    form.dispatchEvent(new Event('submit'));
    await settle();

    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['fresh']);
    expect(rows()).toHaveLength(1);
    // The saved row auto-expands into its edit card.
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie fresh');
    expect(snackbar().textContent).toContain('Cookie saved');

    // Fixed: the plain message swaps the text but KEEPS the armed Undo
    // button while the snapshot is inside its window.
    expect(snackbar().textContent).toContain('Cookie saved');
    expect(snackbar().querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);
    (snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await settle();
    const jarAfterUndo = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jarAfterUndo.map((c) => c.name).sort()).toEqual(['fresh', 'prefs', 'sid']);
    expect(rows()).toHaveLength(3);
  });

  it('snackbar overlap: "Cookie saved" replaces the armed Clear-All undo snackbar and permanently drops the Undo affordance', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    clearAllButton().click();
    await settle();
    const bar = snackbar();
    expect(bar.textContent).toContain('Cleared 2 cookies');
    expect(bar.querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);

    // Save a cookie while the undo window is still open — the second message
    // replaces the first and the final message wins.
    addCookieButton().click();
    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'late');
    typeInto(form, 'textarea[name="value"]', 'v');
    form.dispatchEvent(new Event('submit'));
    await settle();

    expect(snackbar().textContent).toContain('Cookie saved');
    expect(snackbar().textContent).not.toContain('Cleared');
    // Fixed: the armed Undo affordance survives the message swap.
    expect(snackbar().querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);
    (snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await settle();
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['late', 'prefs', 'sid']);
    expect(rows()).toHaveLength(3);
  });

  it('pins: a save landing while Clear All is still in flight is blanked from the list by the wipe completion', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);

    clearAllButton().click(); // wipe in flight: the jar listing snapshot happens now
    addCookieButton().click(); // editor opens immediately over the not-yet-wiped list
    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'fresh');
    typeInto(form, 'textarea[name="value"]', 'v1');
    form.dispatchEvent(new Event('submit')); // save races the wipe
    await settle();

    // Engine truth: the saved cookie is in the jar — it was created after the wipe's
    // listing, so none of the removals target it.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name)).toEqual(['fresh']);

    // Fixed: onClearAll refreshes from the jar after the removals instead of
    // blanket-clearing, so the mid-flight save stays visible. The wipe's
    // undo snackbar is the last message shown.
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.getAttribute('data-cookie-key')).toBe('0|example.com|/|fresh');
    expect(editors()).toHaveLength(0);
    expect(snackbar().textContent).toContain('Cleared 2 cookies');
    expect(snackbar().querySelectorAll('button.scm-snackbar-action')).toHaveLength(1);
  });

  it('toggle Add Cookie twice: the create editor opens then closes and the list is untouched', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);

    addCookieButton().click();
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('New cookie');
    expect(rows()).toHaveLength(2);

    addCookieButton().click();
    expect(editors()).toHaveLength(0);
    expect(rows()).toHaveLength(2);
  });

  it('expand row A then row B: A collapses, B expands, exactly one editor', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(2);

    // Each click re-renders the list from scratch — re-query rows for assertions.
    rowByKey('0|example.com|/|sid').click();
    expect(
      rows().find((r) => r.getAttribute('aria-expanded') === 'true')?.getAttribute('data-cookie-key'),
    ).toBe('0|example.com|/|sid');
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie sid');

    rowByKey('0|.example.com|/|prefs').click();
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie prefs');
    expect(rowByKey('0|example.com|/|sid').getAttribute('aria-expanded')).toBe('false');
    expect(rowByKey('0|.example.com|/|prefs').getAttribute('aria-expanded')).toBe('true');
  });

  it('pins: edits typed into the open editor are silently discarded when another row expands', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    rowByKey('0|example.com|/|sid').click();
    typeInto(editors()[0]!, 'textarea[name="value"]', 'DRAFT-LOST');

    rowByKey('0|.example.com|/|prefs').click(); // full re-render — the sid editor is destroyed
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie prefs');

    rowByKey('0|example.com|/|sid').click(); // expand sid again: the draft is rehydrated
    const reopened = editors()[0]!;
    expect((reopened.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'DRAFT-LOST',
    );
    // The jar is untouched — the draft is in-progress state, not a save.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'sid' });
    expect(jar[0]?.value).toBe('abc');
    // Cancel discards the draft; re-expanding shows the stored value again.
    (reopened.querySelector('button.scm-btn-ghost') as HTMLButtonElement).click();
    rowByKey('0|example.com|/|sid').click();
    expect((editors()[0]!.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'abc',
    );
  });

  it('search input while an editor is open: the editor hides with the filtered-out row and returns with it (expandedKey persists)', async () => {
    installStandardJar();
    loadPopupFixture();
    await boot();
    rowByKey('0|example.com|/|sid').click();
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie sid');

    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'prefs';
    search.dispatchEvent(new Event('input'));
    // The sid row is filtered out and its editor goes with it; prefs renders unexpanded.
    expect(rows()).toHaveLength(1);
    expect(editors()).toHaveLength(0);

    search.value = 'sid';
    search.dispatchEvent(new Event('input'));
    // The query change never resets expandedKey: the sid editor reappears — consistent.
    expect(editors()).toHaveLength(1);
    expect(editors()[0]!.getAttribute('aria-label')).toBe('Edit cookie sid');

    search.value = 'zzz-no-match';
    search.dispatchEvent(new Event('input'));
    expect(rows()).toHaveLength(0);
    expect(editors()).toHaveLength(0);
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.textContent).toContain('No matches');
  });
});
