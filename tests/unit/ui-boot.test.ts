import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { clearEditorDraft } from '../../src/popup/editor';
import { installChromeMock, type ChromeMockHandle } from '../mocks/chrome';

/**
 * Popup integration: the real boot() flow over the real popup.html skeleton
 * against the Chromium-faithful chrome mock — load, search, expand/edit/save,
 * clear-all with the 5-second undo snackbar, restricted-page state, and the
 * theme switcher.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

const rootEl = document.documentElement;

function seededHandle(): ChromeMockHandle {
  return installChromeMock({
    activeTabUrl: 'https://example.com/',
    cookies: [
      { domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/' },
      { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
    ],
  });
}

function rowButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-row'));
}

function snackbar(): HTMLElement {
  return document.querySelector('#snackbar') as HTMLElement;
}

function expandedKeyOf(row: HTMLButtonElement | undefined): string | null {
  return row?.getAttribute('data-cookie-key') ?? null;
}

afterEach(() => {
  vi.useRealTimers();
  clearEditorDraft();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

describe('popup boot', () => {
  it('loads the active tab, header chip, count pill, and cookie rows', async () => {
    seededHandle();
    loadPopupFixture();
    await boot();
    expect((document.querySelector('#domain-chip') as HTMLElement).textContent).toBe('example.com');
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('2');
    expect(rowButtons()).toHaveLength(2);
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(false);
  });

  it('filters rows live from the search box and updates the count pill', async () => {
    seededHandle();
    loadPopupFixture();
    await boot();
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'prefs';
    search.dispatchEvent(new Event('input'));
    expect(rowButtons()).toHaveLength(1);
    expect(rowButtons()[0]?.textContent).toContain('prefs');
    expect((document.querySelector('#count-pill') as HTMLElement).getAttribute('aria-label')).toBe('1 cookie matching filter');
    search.value = '';
    search.dispatchEvent(new Event('input'));
    expect(rowButtons()).toHaveLength(2);
  });

  it('expands a row, saves an edit through the engine, and keeps it expanded', async () => {
    const handle = seededHandle();
    loadPopupFixture();
    await boot();
    // Rows sort by name: target the 'sid' row explicitly.
    const sidRow = rowButtons().find((r) => r.getAttribute('data-cookie-key') === '0|example.com|/|sid');
    expect(sidRow).toBeDefined();
    const sidKey = sidRow?.getAttribute('data-cookie-key');
    sidRow!.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;
    expect(form).not.toBeNull();
    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.value = 'edited-value';
    valueArea.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit'));
    // Allow the async save → refresh → render chain to settle.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'sid' });
    expect(jar[0]?.value).toBe('edited-value');
    // The saved cookie is still expanded under its (unchanged) identity.
    expect((document.querySelector('#snackbar') as HTMLElement).textContent).toContain('Cookie saved');
    expect((document.querySelector('#snackbar') as HTMLElement).classList.contains('scm-snackbar-visible')).toBe(true);
    expect(expandedKeyOf(rowButtons().find((r) => r.getAttribute('aria-expanded') === 'true'))).toBe(sidKey);
    void handle;
  });

  it('clears all cookies and restores them through the undo snackbar', async () => {
    seededHandle();
    loadPopupFixture();
    await boot();
    (document.querySelector('#clear-all-btn') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rowButtons()).toHaveLength(0);
    const bar = snackbar();
    expect(bar.classList.contains('scm-snackbar-visible')).toBe(true);
    expect(bar.textContent).toContain('Cleared 2 cookies');
    const undoBtn = bar.querySelector('button.scm-snackbar-action') as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    undoBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Both cookies are back in the jar and in the list.
    expect(rowButtons()).toHaveLength(2);
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar.map((c) => c.name).sort()).toEqual(['prefs', 'sid']);
    expect(bar.textContent).toContain('Restored 2 cookies');
  });

  it('auto-dismisses the undo window with the snackbar (5 s TTL)', async () => {
    vi.useFakeTimers();
    seededHandle();
    loadPopupFixture();
    await boot();
    (document.querySelector('#clear-all-btn') as HTMLButtonElement).click();
    // Flush the async clear chain.
    await vi.advanceTimersByTimeAsync(0);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(true);
    // TTL passes → snackbar hides; the undo slot expires with it.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(false);
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toEqual([]);
  });

  it('shows the restricted-page empty state and hides the action bar', async () => {
    installChromeMock({ activeTabUrl: 'chrome://settings/' });
    loadPopupFixture();
    await boot();
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.hidden).toBe(false);
    expect(empty.textContent).toContain('Browser internal pages (chrome://)');
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(true);
    expect(rowButtons()).toHaveLength(0);
  });

  it('shows the zero-cookies empty state with its crafted SVG', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    const empty = document.querySelector('#empty-state') as HTMLElement;
    expect(empty.hidden).toBe(false);
    expect(empty.querySelector('svg')).not.toBeNull();
    expect(empty.textContent).toContain('No cookies yet');
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
  });

  it('renders the 3-state theme switcher and persists the choice', async () => {
    installChromeMock();
    loadPopupFixture();
    await boot();
    const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-theme-btn'));
    expect(buttons).toHaveLength(3);
    const modes = buttons.map((b) => b.getAttribute('data-theme-mode'));
    expect(modes).toEqual(['system', 'light', 'dark']);
    const darkBtn = buttons.find((b) => b.getAttribute('data-theme-mode') === 'dark')!;
    darkBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    const stored = await chrome.storage.local.get('scm.theme');
    expect(stored['scm.theme']).toBe('dark');
    // The switcher re-renders on theme change — re-query the live nodes.
    const refreshed = Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-theme-btn'));
    expect(refreshed.find((b) => b.getAttribute('data-theme-mode') === 'dark')?.getAttribute('aria-pressed')).toBe('true');
    expect(refreshed.find((b) => b.getAttribute('data-theme-mode') === 'system')?.getAttribute('aria-pressed')).toBe('false');
  });

  it('deletes a cookie from the editor and refreshes the list', async () => {
    seededHandle();
    loadPopupFixture();
    await boot();
    // Rows sort by name: 'prefs' comes first — delete it.
    rowButtons()[0]!.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;
    (form.querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rowButtons()).toHaveLength(1);
    // The only remaining cookie is the host-only 'sid' cookie.
    expect(rowButtons()[0]?.getAttribute('data-cookie-key')).toBe('0|example.com|/|sid');
  });
});
