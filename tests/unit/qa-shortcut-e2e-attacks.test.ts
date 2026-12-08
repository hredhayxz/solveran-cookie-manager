import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { UNDO_TTL_MS } from '../../src/services/cookieService';
import { clearEditorDraft } from '../../src/popup/editor';
import { installChromeMock, type ChromeMockHandle } from '../mocks/chrome';

/**
 * QA hammer for milestone 5's keyboard shortcuts (src/popup/shortcuts.ts)
 * plus adversarial E2E flows over the full popup lifecycle:
 *
 *  - "/" attack matrix: every focus context (body, the search box itself,
 *    editor single-line inputs, the value textarea, a modal textarea, a
 *    select), every modifier combo, repeated presses (idempotent focus)
 *  - Esc layering: modal → editor → create drawer → no-op, incl. two rapid
 *    presses out of a modal+editor state
 *  - Enter / Cmd+Enter submission rules, incl. modal inertness and keys on
 *    the editor's own buttons
 *  - restricted-page behavior
 *  - adversarial E2E: export-Copy (all three formats) → clear-all → undo →
 *    import-overwrite with a byte-comparable jar; lock-before-import blocked
 *    buckets; a Netscape batch with 3 invalid lines; undo-TTL expiry under an
 *    open import modal; draft-cache interplay with modals/search/Esc
 *  - zero unhandled rejections across every flow (process-level sink)
 *
 * Conventions (mirrors the other qa-*.test.ts files): plain `it` pins current
 * behavior; pins that document a deviation from the documented product spec
 * carry a `// DEFECT:` comment naming the source file:line.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

/** Real-timer flush: each macrotask boundary drains the whole microtask chain. */
async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function pressKey(
  target: Element,
  key: string,
  mods: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ctrlKey: mods.ctrl === true,
    metaKey: mods.meta === true,
    shiftKey: mods.shift === true,
    altKey: mods.alt === true,
  });
  target.dispatchEvent(event);
  return event;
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

function scrim(): Element | null {
  return document.querySelector('.scm-modal-scrim');
}

function click(selector: string): void {
  const node = document.querySelector(selector) as HTMLButtonElement | null;
  if (node === null) throw new Error(`missing element: ${selector}`);
  node.click();
}

function openRow(key: string): void {
  const row = rows().find((r) => r.getAttribute('data-cookie-key') === key);
  if (row === undefined) throw new Error(`row ${key} is not rendered`);
  if (row.getAttribute('aria-expanded') !== 'true') row.click();
}

/** Types into an editor field (the draft updates on `input`, not on value assignment). */
function typeInto(form: HTMLFormElement, selector: string, value: string): void {
  const field = form.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

/** Canonical full-attribute dump of the jar, sorted — "byte-comparable" oracle. */
function canonicalJar(handle: ChromeMockHandle): string[] {
  return [...handle.state.jar.values()]
    .map((c) =>
      JSON.stringify({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        hostOnly: c.hostOnly,
        session: c.session,
        sameSite: c.sameSite,
        expirationDate: c.expirationDate ?? null,
        storeId: c.storeId,
      }),
    )
    .sort();
}

const clipboardWriteText = vi.fn<(text: string) => Promise<void>>(async () => {});

function stubClipboard(): typeof clipboardWriteText {
  clipboardWriteText.mockClear();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboardWriteText },
  });
  return clipboardWriteText;
}

// ------------------------------------------------- unhandled rejection sink

const unhandledRejections: unknown[] = [];
const rejectionSink = (reason: unknown): void => {
  unhandledRejections.push(reason);
};

beforeEach(() => {
  unhandledRejections.length = 0;
  process.on('unhandledRejection', rejectionSink);
});

afterEach(() => {
  process.off('unhandledRejection', rejectionSink);

  // Close any modal left open so the module-level token set behind
  // isModalOpen() (src/popup/modals.ts:41-47) cannot leak into the next test.
  for (let i = 0; i < 6 && scrim() !== null; i++) {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
  }
  expect(scrim()).toBeNull();
  // The editor draft cache is module-level (src/popup/editor.ts:67) — wipe it
  // so drafts typed in one test cannot rehydrate into the next test's editors.
  clearEditorDraft();

  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  document.documentElement.className = '';
  delete document.documentElement.dataset.themeMode;

  // Flow (6) of the brief: no flow may leak an unhandled rejection. (Vitest's
  // own global handler also fails the run independently of this assertion.)
  expect(unhandledRejections).toEqual([]);
});

/** Two-cookie jar (host-only 'sid' + domain 'prefs') on example.com. */
function standardJar(handle?: ChromeMockHandle[]): void {
  const installed = installChromeMock({
    activeTabUrl: 'https://example.com/',
    cookies: [
      { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
      { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
    ],
  });
  handle?.push(installed);
}

async function bootStandard(handle?: ChromeMockHandle[]): Promise<ChromeMockHandle> {
  const stack: ChromeMockHandle[] = [];
  standardJar(stack);
  handle?.push(stack[0]!);
  loadPopupFixture();
  await boot();
  return stack[0]!;
}

/**
 * Boots with arbitrary seed cookies. Seeds MUST go through the mock's
 * install options: seedCookie() after boot() writes behind the popup's back
 * (the store only refreshes on UI actions), so the list would not show it.
 */
async function bootWith(
  cookies: Parameters<ChromeMockHandle['seedCookie']>[0][],
): Promise<ChromeMockHandle> {
  const handle = installChromeMock({ activeTabUrl: 'https://example.com/', cookies });
  loadPopupFixture();
  await boot();
  return handle;
}

/** The three-cookie jar used by the import/export round-trip flows. */
async function bootThreeCookieJar(): Promise<ChromeMockHandle> {
  return bootWith([
    { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
    { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
    { domain: 'example.com', name: 'h1', value: 'hh', httpOnly: true, path: '/' },
  ]);
}

// ---------------------------------------------------------------- "/" matrix

describe('shortcut attack matrix: "/" focus-search guards', () => {
  it('focuses search from body, stays harmless on the focused search box, and re-focuses from a row button (idempotent)', async () => {
    await bootStandard();
    const search = document.querySelector('#search-input') as HTMLInputElement;

    const first = pressKey(document.body, '/');
    expect(first.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);

    // Second press lands ON the search input: a no-op that must not move
    // focus or swallow the character a real browser would type there.
    const second = pressKey(search, '/');
    expect(second.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(search);

    // A non-typing target anywhere in the popup re-focuses search.
    const row = rows()[0]!;
    const third = pressKey(row, '/');
    expect(third.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);
  });

  it('never steals focus from editor text inputs, the value textarea, a select, or a modal textarea', async () => {
    await bootStandard();
    click('#add-cookie-btn');
    const form = editors()[0]!;

    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.focus();
    const inName = pressKey(nameInput, '/');
    expect(inName.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(nameInput);

    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.focus();
    const inValue = pressKey(valueArea, '/');
    expect(inValue.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(valueArea);

    const select = form.querySelector('select[name="sameSite"]') as HTMLSelectElement;
    select.focus();
    const inSelect = pressKey(select, '/');
    expect(inSelect.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(select);

    // Modals defer: "/" inside the import modal's paste textarea must not
    // yank focus to the search box underneath the scrim.
    pressKey(document.body, 'Escape');
    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.focus();
    const inModal = pressKey(pasteArea, '/');
    expect(inModal.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(pasteArea);
    const fromBodyUnderModal = pressKey(document.body, '/');
    expect(fromBodyUnderModal.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(pasteArea);
  });

  it('ignores every modifier combination (Ctrl/⌘/Alt/Shift, and pairs)', async () => {
    await bootStandard();
    const search = document.querySelector('#search-input') as HTMLInputElement;
    document.body.focus();

    for (const mods of [
      { ctrl: true },
      { meta: true },
      { alt: true },
      { shift: true },
      { ctrl: true, shift: true },
      { meta: true, shift: true },
    ]) {
      const event = pressKey(document.body, '/', mods);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(document.body);
      void search;
    }
  });
});

// ------------------------------------------------------------- Esc layering

describe('Esc layering attacks', () => {
  it('modal + editor open: first Esc closes only the modal, second collapses the editor, third is a no-op', async () => {
    await bootStandard();
    openRow('0|example.com|/|sid');
    expect(editors()).toHaveLength(1);

    click('#export-btn');
    expect(scrim()).not.toBeNull();

    pressKey(document.body, 'Escape');
    expect(scrim()).toBeNull(); // modal gone…
    expect(editors()).toHaveLength(1); // …editor untouched

    pressKey(document.body, 'Escape');
    expect(editors()).toHaveLength(0); // editor collapses

    const before = rows().map((r) => r.getAttribute('data-cookie-key'));
    pressKey(document.body, 'Escape');
    expect(rows().map((r) => r.getAttribute('data-cookie-key'))).toEqual(before);
    expect(editors()).toHaveLength(0);
    expect(scrim()).toBeNull();
  });

  it('editor panel open (no modal): Esc collapses it and the draft survives reopening', async () => {
    await bootStandard();
    openRow('0|example.com|/|sid');
    const form = editors()[0]!;
    typeInto(form, 'textarea[name="value"]', 'ESC-KEPT');

    pressKey(document.body, 'Escape');
    expect(editors()).toHaveLength(0);

    openRow('0|example.com|/|sid');
    expect(editors()).toHaveLength(1);
    expect((editors()[0]!.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'ESC-KEPT',
    );
  });

  it('create drawer open (no editor/modal): Esc cancels the drawer — and the drawer draft is discarded (pin)', async () => {
    await bootStandard();
    click('#add-cookie-btn');
    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'WIP-DRAFT');

    pressKey(form.querySelector('input[name="name"]') as HTMLInputElement, 'Escape');
    expect(editors()).toHaveLength(0);

    // Unlike the row editor (draft cache keyed by identity, above), the
    // create drawer's Esc goes through closeTopLayer's cancel path, which
    // calls clearEditorDraft() for the 'creating' key — reopening starts
    // from a blank form. Pinned: Esc on the drawer is a cancel, and cancel
    // discards the draft (src/popup/main.ts:611-621).
    click('#add-cookie-btn');
    expect(editors()).toHaveLength(1);
    expect((editors()[0]!.querySelector('input[name="name"]') as HTMLInputElement).value).toBe('');
  });

  it('nothing open: Esc is a no-op that still preventDefaults (pin)', async () => {
    await bootStandard();
    const event = pressKey(document.body, 'Escape');
    // shortcuts.ts:49-51 calls preventDefault unconditionally on Esc, even
    // when there is no layer to close.
    expect(event.defaultPrevented).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(editors()).toHaveLength(0);
    expect(scrim()).toBeNull();
    expect(snackbar().textContent).toBe('');
  });
});

// ------------------------------------------------------ Enter / Cmd+Enter

describe('Enter / Cmd+Enter submission attacks', () => {
  it('Enter in the editor name input runs the real save path', async () => {
    const handle = await bootStandard();
    click('#add-cookie-btn');
    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'via-enter');
    typeInto(form, 'textarea[name="value"]', 'v-enter');

    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.focus();
    const event = pressKey(nameInput, 'Enter');
    expect(event.defaultPrevented).toBe(true);
    await settle();

    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'via-enter' });
    expect(jar).toHaveLength(1);
    expect(jar[0]!.value).toBe('v-enter');
    expect(snackbar().textContent).toContain('Cookie saved');
    expect(canonicalJar(handle)).toContain(
      JSON.stringify({
        name: 'via-enter',
        value: 'v-enter',
        domain: 'example.com',
        path: '/',
        secure: false,
        httpOnly: false,
        hostOnly: true,
        session: true,
        sameSite: 'lax', // blankForm()'s default SameSite
        expirationDate: null,
        storeId: '0',
      }),
    );
  });

  it('plain Enter in the value textarea does not submit (real browser newline); Cmd/Ctrl+Enter submits — and still validates', async () => {
    const handle = await bootStandard();
    click('#add-cookie-btn');
    const form = editors()[0]!;
    typeInto(form, 'textarea[name="value"]', 'typed-in-textarea');

    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.focus();
    const plain = pressKey(valueArea, 'Enter');
    // JSDOM performs no default insertion; the contract we can pin is that
    // the shortcut neither submits nor preventDefaults (so a real browser
    // inserts the newline).
    expect(plain.defaultPrevented).toBe(false);
    await settle();
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(2);
    expect(snackbar().textContent).toBe('');

    // Cmd+Enter from the textarea submits — with a blank name the engine must
    // refuse: submission never bypasses validation.
    const cmd = pressKey(valueArea, 'Enter', { meta: true });
    expect(cmd.defaultPrevented).toBe(true);
    await settle();
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(2);
    expect(snackbar().textContent).toContain('Cookie name is required.');

    typeInto(form, 'input[name="name"]', 'cmd-enter');
    pressKey(valueArea, 'Enter', { ctrl: true });
    await settle();
    const saved = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'cmd-enter' });
    expect(saved[0]!.value).toBe('typed-in-textarea');
    expect(canonicalJar(handle)).toHaveLength(3);
    expect(snackbar().textContent).toContain('Cookie saved');
  });

  it('Enter in the import modal textarea is inert (plain and Cmd): no detect, no import, no preventDefault', async () => {
    await bootStandard();
    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.focus();
    pasteArea.value = 'sid=abc';

    const plain = pressKey(pasteArea, 'Enter');
    expect(plain.defaultPrevented).toBe(false);
    const meta = pressKey(pasteArea, 'Enter', { meta: true });
    expect(meta.defaultPrevented).toBe(false);

    // Nothing ran: the Import button is still disabled (no detect step) and
    // the jar is untouched.
    expect((document.querySelector('[data-modal-action="import"]') as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(2);
    expect(scrim()).not.toBeNull();
    expect(document.querySelector('.scm-import-counts')).toBeNull();
  });

  it('Enter with no editor open is a no-op, even from a row button or the search box', async () => {
    await bootStandard();
    const fromBody = pressKey(document.body, 'Enter');
    expect(fromBody.defaultPrevented).toBe(false);
    const fromRow = pressKey(rows()[0]!, 'Enter');
    expect(fromRow.defaultPrevented).toBe(false);
    const fromSearch = pressKey(
      document.querySelector('#search-input') as HTMLInputElement,
      'Enter',
    );
    expect(fromSearch.defaultPrevented).toBe(false);
    expect(snackbar().textContent).toBe('');
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(2);
  });

  it('Shift+Enter in a single-line input submits too (pin)', async () => {
    const handle = await bootStandard();
    click('#add-cookie-btn');
    const form = editors()[0]!;
    typeInto(form, 'input[name="name"]', 'shift-enter');
    typeInto(form, 'textarea[name="value"]', 'sv');

    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    nameInput.focus();
    const event = pressKey(nameInput, 'Enter', { shift: true });
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(await chrome.cookies.getAll({ url: 'https://example.com/', name: 'shift-enter' })).toHaveLength(1);
    expect(canonicalJar(handle)).toHaveLength(3);
  });

  it('Enter on the editor Cancel button does NOT submit the editor', async () => {
    await bootStandard();
    openRow('0|example.com|/|sid');
    const form = editors()[0]!;
    typeInto(form, 'textarea[name="value"]', 'KEYBOARD-OVERWRITE');

    const cancelBtn = form.querySelector(
      '.scm-editor-actions button.scm-btn-ghost',
    ) as HTMLButtonElement;
    cancelBtn.focus();
    pressKey(cancelBtn, 'Enter');
    await settle();

    // Shortcuts defer to the focused button instead of submitting the form.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'sid' });
    expect(jar[0]!.value).toBe('abc');
    expect(snackbar().textContent).not.toContain('Cookie saved');
  });
});

// ------------------------------------------------------------ domain lock

describe('domain lock × snackbar undo interplay', () => {
  it('a still-armed Clear-All Undo refuses to restore cookies into a LOCKED domain', async () => {
    await bootStandard();
    click('#clear-all-btn');
    await settle();
    expect(rows()).toHaveLength(0);
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);

    click('#lock-btn');
    await settle();
    expect(snackbar().textContent).toContain('Locked example.com');
    const undoBtn = snackbar().querySelector(
      'button.scm-snackbar-action',
    ) as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    undoBtn.click();
    await settle();

    // Lock gate blocks the restore — the jar stays empty and the lock stays engaged.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    expect(jar).toEqual([]);
    expect(rows()).toHaveLength(0);
    expect(
      (document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed'),
    ).toBe('true');
    expect(snackbar().textContent).toBe('example.com is locked — unlock to restore cookies');
  });
});

// -------------------------------------------------------- restricted pages

describe('shortcuts on restricted pages', () => {
  it('Esc and Enter are no-ops; "/" still reaches the permanent search box (pin)', async () => {
    installChromeMock({ activeTabUrl: 'chrome://settings/' });
    loadPopupFixture();
    await boot();
    expect((document.querySelector('#actionbar') as HTMLElement).hidden).toBe(true);
    expect(document.querySelector('#search-input')).not.toBeNull();

    pressKey(document.body, 'Escape');
    expect(editors()).toHaveLength(0);
    expect(rows()).toHaveLength(0);

    const enter = pressKey(document.body, 'Enter');
    expect(enter.defaultPrevented).toBe(false);

    // The search input is a permanent header control (popup.html:34-42) and
    // the "/" spec has no restricted-page carve-out, so "/" still focuses it;
    // the editor/actionbar-dependent shortcuts are the inert ones here.
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.focus();
    const onSearch = pressKey(search, '/');
    expect(onSearch.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(search);

    document.body.focus();
    const fromBody = pressKey(document.body, '/');
    expect(fromBody.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);
  });
});

// -------------------------------------------------------- adversarial E2E

describe('adversarial E2E flows', () => {
  it('export Copy in all three formats → clear-all → undo → import pasted JSON (overwrite) → jar byte-comparable to pre-clear', async () => {
    const handle = await bootThreeCookieJar();
    expect(rows()).toHaveLength(3);
    const preClear = canonicalJar(handle);

    const writeText = stubClipboard();
    click('#export-btn');
    const radios = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[name="export-format"]'),
    );
    expect(radios).toHaveLength(3);
    const copies: string[] = [];
    for (const radio of radios) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
      click('[data-modal-action="copy"]');
      await settle();
      copies.push(writeText.mock.calls.at(-1)![0]);
    }
    const [jsonText, netscapeText, headerText] = copies;
    expect(jsonText).toContain('"name": "sid"');
    expect(jsonText).toContain('"httpOnly": true');
    expect(netscapeText!.startsWith('# Netscape HTTP Cookie File')).toBe(true);
    expect(headerText).toContain('sid=abc');
    expect(new Set(copies).size).toBe(3);
    pressKey(document.body, 'Escape');
    expect(scrim()).toBeNull();

    click('#clear-all-btn');
    await settle();
    expect(rows()).toHaveLength(0);
    expect(snackbar().textContent).toContain('Cleared 3 cookies');
    click('.scm-snackbar-action');
    await settle();
    expect(snackbar().textContent).toContain('Restored 3 cookies');
    expect(canonicalJar(handle)).toEqual(preClear);
    // showImportSummary re-renders with armedUndo — an armed slot from an
    // earlier message may keep a live Undo button mounted, so snackbar text
    // assertions use toContain + explicit button checks (module-level
    // armedUndo survives across tests in one worker).

    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = jsonText!;
    click('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain(
      '3 cookies ready',
    );
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain(
      '3 duplicates',
    );
    click('[data-modal-action="import"]');
    await settle();

    expect(scrim()).toBeNull(); // modal closed on success
    expect(canonicalJar(handle)).toEqual(preClear); // byte-comparable round-trip
    expect(snackbar().textContent).toContain('Imported 3, skipped 0, failed 0');
    expect(rows()).toHaveLength(3);
  });

  it('locking the site BEFORE import → every target lands in the blocked bucket, jar stays empty; unlock → re-import restores the exact pre-clear jar', async () => {
    const handle = await bootThreeCookieJar();
    expect(rows()).toHaveLength(3);
    const preClear = canonicalJar(handle);
    expect(preClear).toHaveLength(3);

    stubClipboard();
    click('#export-btn');
    const jsonText = (document.querySelector('.scm-modal-preview') as HTMLTextAreaElement).value;
    pressKey(document.body, 'Escape');

    click('#clear-all-btn');
    await settle();
    expect(rows()).toHaveLength(0);

    click('#lock-btn');
    await settle();
    expect(snackbar().textContent).toContain('Locked example.com');

    click('#import-btn');
    let pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = jsonText;
    click('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain(
      '3 cookies ready',
    );
    click('[data-modal-action="import"]');
    await settle();

    expect(scrim()).toBeNull();
    expect(snackbar().textContent).toContain('Imported 0, skipped 0, failed 0');
    expect(snackbar().textContent).toContain('blocked 3 by lock');
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);
    expect(rows()).toHaveLength(0);

    click('#lock-btn');
    await settle();
    expect(snackbar().textContent).toContain('Unlocked example.com');

    click('#import-btn');
    pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = jsonText;
    click('[data-modal-action="detect"]');
    click('[data-modal-action="import"]');
    await settle();

    expect(canonicalJar(handle)).toEqual(preClear);
    expect(snackbar().textContent).toContain('Imported 3, skipped 0, failed 0');
    expect(rows()).toHaveLength(3);
  });

  it('Netscape file with 3 invalid lines → exactly 3 line-prefixed errors in the summary, valid rows land', async () => {
    const handle = await bootStandard();
    const netscape = [
      '# Netscape HTTP Cookie File',
      '.example.com\tTRUE\t/\tFALSE\t1900000000\tgood_a\talpha',
      '.example.com\tmaybe\t/\tFALSE\t1900000000\tbad_flag\tx',
      '\tTRUE\t/\tFALSE\t1900000000\tno_domain\tx',
      '.example.com\tTRUE\t/\tFALSE\tnot-a-number\tbad_exp\tx',
      '.example.com\tTRUE\t/\tFALSE\t1900000000\tgood_b\tbeta',
      '',
    ].join('\n');

    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = netscape;
    click('[data-modal-action="detect"]');

    expect(
      (document.querySelector('.scm-import-format-badge') as HTMLElement).textContent,
    ).toBe('Format: Netscape');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toBe(
      '2 cookies ready · 0 duplicates · 3 errors',
    );
    const renderedErrors = Array.from(
      document.querySelectorAll<HTMLElement>('.scm-import-error'),
    ).map((n) => n.textContent);
    expect(renderedErrors).toEqual([
      'line 3: includeSubdomains must be TRUE or FALSE, got "maybe".',
      'line 4: Domain is required.',
      'line 5: Expiration must be epoch seconds, "*" or "0", got "not-a-number".',
    ]);

    click('[data-modal-action="import"]');
    await settle();

    expect(scrim()).toBeNull();
    expect(snackbar().textContent).toContain('Imported 2, skipped 0, failed 0');
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/' });
    // The two valid rows land; the two seeded cookies are untouched.
    expect(jar.map((c) => `${c.domain}|${c.name}=${c.value}`).sort()).toEqual([
      '.example.com|good_a=alpha',
      '.example.com|good_b=beta',
      '.example.com|prefs=dark',
      'example.com|sid=abc',
    ]);
    expect(handle.state.jar.size).toBe(4);
    expect(rows()).toHaveLength(4);
  });

  it('pins: undo TTL expiry under the open import modal hides the snackbar; the dead Undo click restores nothing and stays silent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await bootStandard();
    click('#clear-all-btn');
    await vi.advanceTimersByTimeAsync(0);
    expect(rows()).toHaveLength(0);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(true);

    click('#import-btn');
    expect(scrim()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(UNDO_TTL_MS);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(false);

    // The Undo button is still mounted behind the hidden bar and the modal
    // scrim (unreachable by pointer in a real browser; stressed here). The
    // 5 s timer nulled armedUndo (src/popup/main.ts:156-159) before this
    // click, so the click handler (src/popup/main.ts:146-151) only runs
    // hideSnackbar on the already-hidden bar and never reaches the engine's
    // own "Undo window expired." feedback (src/popup/main.ts:181-184).
    const undoBtn = snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    undoBtn.click();
    await vi.advanceTimersByTimeAsync(0);

    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(false);
    expect(snackbar().textContent).toContain('Cleared 2 cookies');
    expect(scrim()).not.toBeNull(); // import modal unaffected
  });

  it('a snackbar re-render extends the hide timer past the undo TTL: the expired Undo click then surfaces "Undo window expired." while the import modal is open', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await bootStandard();
    click('#clear-all-btn');
    await vi.advanceTimersByTimeAsync(0); // undo armed at t≈0
    expect(snackbar().textContent).toContain('Cleared 2 cookies');

    click('#import-btn'); // modal open for the rest of the flow
    expect(scrim()).not.toBeNull();

    // A message swap (no-op Clear All) re-arms the snackbar and resets its hide
    // timer to t+5s, while the undo snapshot's own 5 s TTL keeps running.
    await vi.advanceTimersByTimeAsync(2000);
    click('#clear-all-btn');
    await vi.advanceTimersByTimeAsync(0);
    expect(snackbar().textContent).toContain('No cookies to clear');
    expect(snackbar().querySelector('button.scm-snackbar-action')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(4000); // t=6000: undo TTL expired, hide timer (t=7000) pending
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(true);

    (snackbar().querySelector('button.scm-snackbar-action') as HTMLButtonElement).click();
    await vi.advanceTimersByTimeAsync(0);

    // Expired no-op WITH visible feedback: the engine reports the expiry and
    // nothing is restored.
    expect(snackbar().textContent).toBe('Undo window expired.');
    expect(snackbar().classList.contains('scm-snackbar-visible')).toBe(true);
    expect(snackbar().querySelector('button.scm-snackbar-action')).toBeNull();
    expect(await chrome.cookies.getAll({ url: 'https://example.com/' })).toHaveLength(0);
    expect(rows()).toHaveLength(0);
    expect(scrim()).not.toBeNull(); // import modal still open throughout
  });

  it('rapid alternation: the editor draft survives search filtering, an export modal open/close, Esc collapse, and reopen', async () => {
    await bootStandard();
    openRow('0|example.com|/|sid');
    typeInto(editors()[0]!, 'textarea[name="value"]', 'DRAFT-KEEP');
    expect(editors()).toHaveLength(1);

    // Search filter that hides the row entirely — the editor goes with it.
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'zzz-no-match';
    search.dispatchEvent(new Event('input'));
    expect(rows()).toHaveLength(0);
    expect(editors()).toHaveLength(0);

    search.value = 'sid';
    search.dispatchEvent(new Event('input'));
    expect(rows()).toHaveLength(1);
    expect(editors()).toHaveLength(1);
    expect((editors()[0]!.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'DRAFT-KEEP',
    );

    // A modal opening on top must not wipe the identity-keyed draft cache.
    click('#export-btn');
    expect(scrim()).not.toBeNull();
    pressKey(document.body, 'Escape'); // modal's own Esc — editor untouched
    expect(scrim()).toBeNull();
    expect(editors()).toHaveLength(1);
    expect((editors()[0]!.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'DRAFT-KEEP',
    );

    // Esc collapses the editor; the cache persists for the reopen.
    pressKey(document.body, 'Escape');
    expect(editors()).toHaveLength(0);
    pressKey(document.body, 'Escape'); // nothing open — no-op

    openRow('0|example.com|/|sid');
    expect(editors()).toHaveLength(1);
    expect((editors()[0]!.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'DRAFT-KEEP',
    );
    // The jar was never written by any of the alternation.
    const jar = await chrome.cookies.getAll({ url: 'https://example.com/', name: 'sid' });
    expect(jar[0]!.value).toBe('abc');
  });
});
