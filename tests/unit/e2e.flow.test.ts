import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { installChromeMock, type ChromeMockHandle } from '../mocks/chrome';

/**
 * Full popup lifecycle regression: add → edit → export → clear → undo →
 * import → lock → refusals → unlock, over the real popup.html skeleton
 * against the Chromium-faithful chrome mock. Zero unhandled rejections.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const rootEl = document.documentElement;

function rowButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-row'));
}

function snackbarText(): string {
  return (document.querySelector('#snackbar') as HTMLElement).textContent ?? '';
}

function click(selector: string): void {
  (document.querySelector(selector) as HTMLButtonElement).click();
}

function submitOpenEditor(): void {
  (document.querySelector('form.scm-editor') as HTMLFormElement).requestSubmit();
}

function pressEscape(): void {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

/** Opens the row matching a cookie identity key (idempotent). */
function openRow(key: string): void {
  const row = rowButtons().find((r) => r.getAttribute('data-cookie-key') === key);
  expect(row).toBeDefined();
  if (row!.getAttribute('aria-expanded') !== 'true') {
    row!.click();
  }
}

function openEditorForm(): HTMLFormElement {
  return document.querySelector('form.scm-editor') as HTMLFormElement;
}

function setFieldValue(form: HTMLFormElement, selector: string, value: string): void {
  const field = form.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

function jarList(handle: ChromeMockHandle): string[] {
  return [...handle.state.jar.values()]
    .map((c) => `${c.storeId}|${c.domain}|${c.path}|${c.name}=${c.value}`)
    .sort();
}

function stubExportEnvironment(): { clicked: HTMLAnchorElement[] } {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  URL.createObjectURL = ((blob: Blob) => {
    void blob;
    return 'blob:mock';
  }) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = (() => {}) as unknown as typeof URL.revokeObjectURL;
  const clicked: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  return { clicked };
}

function restoreExportEnvironment(): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  vi.restoreAllMocks();
}

afterEach(() => {
  restoreExportEnvironment();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

describe('E2E: full cookie lifecycle', () => {
  it('add → edit → export → clear → undo → import → lock → refusals → unlock', async () => {
    const handle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
        { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
      ],
    });
    loadPopupFixture();
    await boot();

    // --- 1. Add a cookie through the create drawer
    click('#add-cookie-btn');
    let form = openEditorForm();
    setFieldValue(form, 'input[name="name"]', 'e2e-test');
    setFieldValue(form, 'textarea[name="value"]', 'hello');
    submitOpenEditor();
    await flush();
    expect(jarList(handle)).toContain('0|example.com|/|e2e-test=hello');
    expect(rowButtons()).toHaveLength(3);

    // --- 2. Edit it through the inline editor
    openRow('0|example.com|/|e2e-test');
    form = openEditorForm();
    setFieldValue(form, 'textarea[name="value"]', 'hello-v2');
    submitOpenEditor();
    await flush();
    expect(jarList(handle)).toContain('0|example.com|/|e2e-test=hello-v2');

    // --- 3. Export in every format through the modal
    const { clicked } = stubExportEnvironment();
    click('#export-btn');
    let preview = document.querySelector('.scm-modal-preview') as HTMLTextAreaElement;
    const jsonText = preview.value;
    expect(jsonText).toContain('e2e-test');
    const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="export-format"]'));
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    expect((document.querySelector('.scm-modal-preview') as HTMLTextAreaElement).value).toContain('# Netscape HTTP Cookie File');
    pressEscape();
    click('#export-btn');
    radios[0]!.checked = true;
    radios[0]!.dispatchEvent(new Event('change'));
    preview = document.querySelector('.scm-modal-preview') as HTMLTextAreaElement;
    void clicked;
    pressEscape();
    await flush();

    // --- 4. Clear all, then undo restores everything
    const beforeClear = jarList(handle);
    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toContain('Cleared 3 cookies');
    expect(rowButtons()).toHaveLength(0);
    click('.scm-snackbar-action');
    await flush();
    expect(jarList(handle)).toEqual(beforeClear);
    expect(rowButtons()).toHaveLength(3);

    // --- 5. Import the earlier JSON export (overwrite policy) → identical jar
    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = jsonText;
    click('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain('3 cookies ready');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain('3 duplicates');
    click('[data-modal-action="import"]');
    await flush();
    expect(jarList(handle)).toEqual(beforeClear);
    expect(snackbarText()).toContain('Imported 3, skipped 0, failed 0');
    expect(rowButtons()).toHaveLength(3);

    // --- 6. Lock the domain → destructive ops refuse with precise messages
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toContain('Locked example.com');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to clear cookies');
    expect(handle.state.jar.size).toBe(3);

    openRow('0|example.com|/|e2e-test');
    click('button.scm-btn-danger');
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to delete cookies');
    expect(handle.state.jar.size).toBe(3);

    openRow('0|example.com|/|sid');
    form = openEditorForm();
    setFieldValue(form, 'textarea[name="value"]', 'should-not-save');
    submitOpenEditor();
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to save cookies');
    expect(jarList(handle)).toContain('0|example.com|/|sid=abc');

    // --- 7. Unlock → operations work again
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toContain('Unlocked example.com');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');

    openRow('0|example.com|/|sid');
    form = openEditorForm();
    setFieldValue(form, 'textarea[name="value"]', 'saved-after-unlock');
    submitOpenEditor();
    await flush();
    expect(jarList(handle)).toContain('0|example.com|/|sid=saved-after-unlock');

    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toContain('Cleared 3 cookies');
    expect(handle.state.jar.size).toBe(0);
  });

  it('keeps restricted pages fully inert: no action bar, no modals, no lock', async () => {
    installChromeMock({ activeTabUrl: 'chrome://settings/' });
    loadPopupFixture();
    await boot();
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(true);
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).hidden).toBe(true);
    expect((document.querySelector('#domain-chip') as HTMLElement).hidden).toBe(true);
    // The hidden action bar carries no visible entry points; Esc is a no-op.
    pressEscapeNoop();
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('wires keyboard shortcuts: / focuses search, Esc layers down, Enter submits', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();

    // "/" focuses search from anywhere non-typing.
    document.body.focus();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(document.querySelector('#search-input'));

    // Esc closes the open editor panel; a second Esc closes the create drawer.
    click('#add-cookie-btn');
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    expect(document.querySelector('form.scm-editor')).toBeNull();

    openRow('0|example.com|/|sid');
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flush();
    expect(document.querySelector('form.scm-editor')).toBeNull();

    // Enter inside the open editor's name field submits it.
    openRow('0|example.com|/|sid');
    const form = openEditorForm();
    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.focus();
    nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    // The unchanged editor re-saves the same cookie — snackbar confirms.
    expect(snackbarText()).toContain('Cookie saved');
  });

  function pressEscapeNoop(): void {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }
});
