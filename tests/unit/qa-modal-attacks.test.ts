import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildImportPlan,
  exportFileName,
  isModalOpen,
  openExportModal,
  openImportModal,
  openModal,
  type ImportExecuteResult,
  type ImportModalCallbacks,
  type ModalHandle,
} from '../../src/popup/modals';
import {
  exportHeaderCookies,
  exportJsonCookies,
  exportNetscapeCookies,
} from '../../src/services/importExportService';
import { DOMAIN_LOCK_STORAGE_KEY } from '../../src/services/lockService';
import { boot } from '../../src/popup/main';
import { installChromeMock, type ChromeMockHandle } from '../mocks/chrome';
import type { ScmCookie } from '../../src/services/types';

/**
 * QA hammer for the export/import modal layer and its popup wiring
 * (src/popup/modals.ts + src/popup/shortcuts.ts + src/popup/main.ts wiring):
 * focus trap / focus restore / Esc + backdrop / stacked modals / idempotent
 * close, hostile export payloads and filenames, clipboard + download failure
 * paths, and the full import pipeline (FileReader, BOM, binary garbage,
 * 10 MB pastes, 1000-item batches, lock + duplicate + mid-flight failure).
 *
 * Conventions (mirrors the other qa-*.test.ts files):
 *  - Passing tests pin CURRENT behavior; a `// DEFECT:` comment naming the
 *    defect and its file:line marks pins that document a bug.
 *  - `it.fails` canaries mark demonstrated source bugs: they fail today (and
 *    keep the suite green) and must be flipped to plain `it` once the source
 *    is fixed.
 */

function cookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
  return {
    name: 'sid',
    value: 'abc',
    domain: 'example.com',
    path: '/',
    expirationDate: undefined,
    hostOnly: true,
    httpOnly: false,
    secure: false,
    session: true,
    sameSite: 'lax',
    storeId: '0',
    ...overrides,
  };
}

const COOKIES: ScmCookie[] = [
  cookie({ name: 'sid', value: 'abc' }),
  cookie({
    name: 'prefs',
    value: 'dark',
    domain: '.example.com',
    hostOnly: false,
    expirationDate: 1_900_000_000,
    session: false,
    secure: true,
  }),
];

// ---- environment stubs (jsdom lacks clipboard/object URLs/FileReader control) ----

function stubClipboard(writeText: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}

function stubObjectUrls(options: { createThrows?: boolean } = {}): {
  created: Array<{ blob: Blob; url: string }>;
  revoked: string[];
  clicked: HTMLAnchorElement[];
} {
  let counter = 0;
  const created: Array<{ blob: Blob; url: string }> = [];
  const revoked: string[] = [];
  const clicked: HTMLAnchorElement[] = [];
  URL.createObjectURL = ((blob: Blob) => {
    if (options.createThrows) throw new Error('quota exceeded');
    const url = `blob:mock-${++counter}`;
    created.push({ blob, url });
    return url;
  }) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as unknown as typeof URL.revokeObjectURL;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicked.push(this);
  });
  return { created, revoked, clicked };
}

function pressEscape(): void {
  document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
  );
}

function pressTab(shift = false): void {
  document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true }),
  );
}

function clickOn(node: Element | null): void {
  (node as HTMLButtonElement).click();
}

/** Exact mirror of the trap's focusable computation (modals.ts). */
function trapRing(card: HTMLElement): HTMLElement[] {
  return Array.from(
    card.querySelectorAll<HTMLElement>('button, [href], input, select, textarea'),
  ).filter(
    (n) =>
      !n.hasAttribute('disabled') &&
      !n.hasAttribute('hidden') &&
      n.closest('[hidden]') === null &&
      n.tabIndex >= 0,
  );
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'));
    reader.readAsText(blob);
  });
}

function openExport(
  host: HTMLElement,
  cookies: ScmCookie[] = COOKIES,
  onClose: () => void = () => {},
): ModalHandle {
  return openExportModal(host, { cookies, siteDomain: 'example.com', onClose });
}

function openImport(
  host: HTMLElement,
  overrides: Partial<ImportModalCallbacks> = {},
): ModalHandle & { executeCalls: Array<{ policy: string; ready: number }> } {
  const executeCalls: Array<{ policy: string; ready: number }> = [];
  const modal = openImportModal(host, {
    jar: [],
    siteDomain: 'example.com',
    execute: (plan, policy) => {
      executeCalls.push({ policy, ready: plan.ready });
      const result: ImportExecuteResult = { imported: plan.ready, skipped: 0, failed: 0, blocked: 0 };
      return Promise.resolve(result);
    },
    onSummary: () => {},
    onClose: () => {},
    ...overrides,
  });
  const wrapped = modal as ModalHandle & { executeCalls: Array<{ policy: string; ready: number }> };
  wrapped.executeCalls = executeCalls;
  return wrapped;
}

function detectText(modal: ModalHandle, text: string): void {
  const pasteArea = modal.card.querySelector('textarea') as HTMLTextAreaElement;
  pasteArea.value = text;
  clickOn(modal.card.querySelector('[data-modal-action="detect"]'));
}

// ---- popup fixture helpers (wiring-level attacks run the real boot) ----

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function snackbarMessage(): string {
  return (document.querySelector('.scm-snackbar-text') as HTMLElement).textContent ?? '';
}

function clickButton(selector: string): void {
  (document.querySelector(selector) as HTMLButtonElement).click();
}

afterEach(() => {
  // Drain any modal a canary or failure path left behind.
  for (let i = 0; i < 5 && document.querySelector('.scm-modal-scrim') !== null; i++) {
    pressEscape();
  }
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.textContent = '';
});

// ---------------------------------------------------------------------
// A. Modal scaffolding: focus trap, Esc, backdrop, stacking, restore
// ---------------------------------------------------------------------

describe('focus trap', () => {
  it('export modal wraps at both ends and never lets focus escape', () => {
    const host = document.createElement('div');
    const opener = document.createElement('button');
    document.body.append(opener, host);
    opener.focus();
    const modal = openExport(host);

    const ring = trapRing(modal.card);
    expect(ring).toHaveLength(7); // 3 format radios + preview + Close/Download/Copy
    // Focus moves into the dialog on open.
    expect(modal.card.contains(document.activeElement)).toBe(true);

    // Last → Tab wraps to first.
    ring[ring.length - 1]!.focus();
    pressTab();
    expect(document.activeElement).toBe(ring[0]);
    // First → Shift+Tab wraps to last.
    pressTab(true);
    expect(document.activeElement).toBe(ring[ring.length - 1]);
    // Focus that escaped to the opener is pulled back in both directions.
    opener.focus();
    pressTab();
    expect(document.activeElement).toBe(ring[0]);
    opener.focus();
    pressTab(true);
    expect(document.activeElement).toBe(ring[ring.length - 1]);
    expect(modal.card.contains(document.activeElement)).toBe(true);
    modal.close();
    expect(document.activeElement).toBe(opener);
  });

  it('import modal ring: the disabled Import button is excluded until Detect enables it', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);

    const before = trapRing(modal.card);
    expect(before[0]).toBe(modal.card.querySelector('[data-source="paste"]'));
    // Import is disabled before detection: Shift+Tab from the first stop wraps
    // to the LAST ENABLED control (Detect), never to the disabled one.
    before[0]!.focus();
    pressTab(true);
    expect(document.activeElement).toBe(before[before.length - 1]);
    expect((document.activeElement as HTMLElement).textContent).toBe('Detect & preview');

    detectText(modal, exportJsonCookies([cookie({ name: 'n1', value: 'v' })]));
    const after = trapRing(modal.card);
    expect(after).toHaveLength(before.length + 1);
    after[0]!.focus();
    pressTab(true);
    expect(document.activeElement).toBe(after[after.length - 1]);
    expect((document.activeElement as HTMLElement).textContent).toBe('Import 1 cookies');
    // …and forward from the enabled Import still wraps to the first stop.
    pressTab();
    expect(document.activeElement).toBe(after[0]);
    modal.close();
  });

  it('the trap does not direct focus into an unrendered (hidden) subtree', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openModal(host, { title: 't' });
    const visible = document.createElement('button');
    visible.textContent = 'visible';
    const pane = document.createElement('div');
    pane.hidden = true; // unrendered in a real browser (display:none)
    const invisible = document.createElement('button');
    invisible.textContent = 'invisible';
    pane.append(invisible);
    modal.card.append(visible, pane);
    visible.focus();
    pressTab(true); // Shift+Tab from the first stop wraps to `last`
    expect(document.activeElement).not.toBe(invisible);
    expect(modal.card.contains(document.activeElement)).toBe(true);
    pressEscape();
  });

  it('the import modal trap ring excludes controls inside hidden panes', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);
    const fileInput = modal.card.querySelector('input[type="file"]') as HTMLInputElement;
    const filePane = fileInput.parentElement as HTMLElement;
    expect(filePane.hidden).toBe(true);
    expect(trapRing(modal.card)).not.toContain(fileInput);

    // Switch to the File source: the paste textarea is now hidden and excluded; fileInput joins.
    clickOn(modal.card.querySelector('[data-source="file"]'));
    const pasteArea = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    expect((pasteArea.parentElement as HTMLElement).hidden).toBe(true);
    expect(trapRing(modal.card)).not.toContain(pasteArea);
    expect(trapRing(modal.card)).toContain(fileInput);
    pressEscape();
  });
});

describe('modal open/close mechanics', () => {
  it('backdrop mousedown closes, but clicks anywhere inside the card do not', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openExport(host);

    // A mousedown bubbling from inside the card (title, body, preview) never closes.
    for (const target of [
      modal.card.querySelector('.scm-modal-title')!,
      modal.body,
      modal.card.querySelector('textarea')!,
    ]) {
      target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      expect(modal.root.isConnected).toBe(true);
      expect(isModalOpen()).toBe(true);
    }
    // A mousedown that lands on the scrim itself closes.
    modal.root.dispatchEvent(new MouseEvent('mousedown'));
    expect(modal.root.isConnected).toBe(false);
    expect(isModalOpen()).toBe(false);
  });

  it('rapid open/close/open is idempotent: one scrim at a time, onClose exactly once per modal, double-close and Esc-then-Close races are safe', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const onClose1 = vi.fn();
    const m1 = openExport(host, COOKIES, onClose1);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(1);
    pressEscape();
    expect(m1.root.isConnected).toBe(false);
    expect(onClose1).toHaveBeenCalledTimes(1);
    expect(isModalOpen()).toBe(false);
    pressEscape(); // stray Escape after close: no throw, no effect
    expect(onClose1).toHaveBeenCalledTimes(1);

    const onClose2 = vi.fn();
    openExport(host, COOKIES, onClose2);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(1);
    clickOn(document.querySelector('[data-modal-action="cancel"]'));
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(0);

    const onClose3 = vi.fn();
    const m3 = openExport(host, COOKIES, onClose3);
    m3.close();
    m3.close(); // double-close is a no-op
    expect(onClose3).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(0);

    // Esc + Close-button race: both paths run, close happens once.
    const onClose4 = vi.fn();
    openExport(host, COOKIES, onClose4);
    const cancelBtn = document.querySelector('[data-modal-action="cancel"]');
    pressEscape();
    clickOn(cancelBtn);
    expect(onClose4).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(0);
  });

  it('stacking policy: opening Import while Export is open stacks, Tab stays in the top card, and Escape pops one modal at a time', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const bottom = openExport(host);
    const top = openImport(host);
    expect(isModalOpen()).toBe(true);
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(2);
    expect(bottom.root.isConnected).toBe(true);
    expect(top.root.isConnected).toBe(true);

    const topRing = trapRing(top.card);
    topRing[topRing.length - 1]!.focus();
    pressTab();
    expect(top.card.contains(document.activeElement)).toBe(true);
    pressEscape(); // closes only top
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(1);
    pressEscape(); // closes bottom
    expect(document.querySelectorAll('.scm-modal-scrim')).toHaveLength(0);
  });

  it('one Escape closes only the topmost modal and leaves the one beneath open', () => {
    const host = document.createElement('div');
    document.body.append(host);
    openExport(host); // bottom (registered first)
    openImport(host); // top (registered last)
    pressEscape();
    const titles = Array.from(document.querySelectorAll('.scm-modal-scrim .scm-modal-title')).map(
      (n) => n.textContent,
    );
    expect(titles).not.toContain('Import cookies'); // top is gone
    expect(titles).toContain('Export cookies'); // bottom survives
    pressEscape();
  });

  it('opening a modal moves focus into the dialog', () => {
    const host = document.createElement('div');
    const opener = document.createElement('button');
    document.body.append(opener, host);
    opener.focus();
    const modal = openExport(host);
    expect(modal.card.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(opener);
    modal.close();
  });
});

describe('focus restore and shortcut deferral (popup wiring)', () => {
  it('Esc after opening Export restores focus to THE Export button; same for Import; interleaved opens restore their own openers', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    const exportBtn = document.querySelector('#export-btn') as HTMLButtonElement;
    const importBtn = document.querySelector('#import-btn') as HTMLButtonElement;

    exportBtn.focus();
    exportBtn.click();
    expect(document.querySelector('.scm-modal-scrim')).not.toBeNull();
    pressEscape();
    expect(document.activeElement).toBe(exportBtn);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(document.querySelector('.scm-theme-btn'));

    importBtn.focus();
    importBtn.click();
    pressEscape();
    expect(document.activeElement).toBe(importBtn);

    // Interleaved: Export → close → Import → close targets the right opener each time.
    exportBtn.focus();
    exportBtn.click();
    pressEscape();
    expect(document.activeElement).toBe(exportBtn);
    importBtn.focus();
    importBtn.click();
    pressEscape();
    expect(document.activeElement).toBe(importBtn);
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('Esc while a modal is open closes only the modal — the editor underneath stays open (shortcuts defer to the modal layer)', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    clickOn(document.querySelector('.scm-row'));
    expect(document.querySelector('form.scm-editor')).not.toBeNull();

    clickButton('#export-btn');
    pressEscape();
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    // A second Esc (modal layer now empty) closes the editor layer.
    pressEscape();
    expect(document.querySelector('form.scm-editor')).toBeNull();
  });

  it('"/" does not steal focus for the search box while a modal is open', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    clickButton('#export-btn');
    document.body.focus();
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }),
    );
    expect(document.activeElement).not.toBe(document.querySelector('#search-input'));
    pressEscape();
  });
});

// ---------------------------------------------------------------------
// B. Export modal: hostile payloads, filenames, clipboard, download
// ---------------------------------------------------------------------

describe('export preview recompute', () => {
  it('recomputes per format for hostile cookies: IDN domain, 5000-byte value, quote characters — no truncation, no mangling', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const hostile: ScmCookie[] = [
      cookie({ name: 'ru', value: 'v', domain: 'xn--e1afmkfd.xn--p1ai', hostOnly: false }),
      cookie({ name: 'big', value: 'y'.repeat(5000) }),
      cookie({ name: 'a"b', value: 'q"v' }),
    ];
    const modal = openExport(host, hostile);
    const preview = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    const radios = Array.from(
      modal.card.querySelectorAll<HTMLInputElement>('input[name="export-format"]'),
    );

    expect(preview.value).toBe(exportJsonCookies(hostile));
    expect(preview.value).toContain('"a\\"b"');
    expect(preview.value).toContain('y'.repeat(5000)); // the 4096-byte save budget does NOT clamp exports

    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe(exportNetscapeCookies(hostile));
    expect(preview.value).toContain('.xn--e1afmkfd.xn--p1ai');

    radios[2]!.checked = true;
    radios[2]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe(exportHeaderCookies(hostile));
    expect(preview.value).toContain('a"b=q"v');
    expect(preview.value).toContain('y'.repeat(5000));
    modal.close();
  });

  it('zero cookies is a valid payload in every format: JSON "[]", Netscape header-only, header ""', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openExport(host, []);
    const preview = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    const radios = Array.from(
      modal.card.querySelectorAll<HTMLInputElement>('input[name="export-format"]'),
    );

    expect(preview.value).toBe('[]\n');
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe('# Netscape HTTP Cookie File\n# This is a generated file! Do not edit.\n\n');
    radios[2]!.checked = true;
    radios[2]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe('');
    modal.close();
  });
});

describe('export file names', () => {
  it('pins sanitization exactly: punycode IDN hosts pass through, case is preserved, the empty domain falls back to "site", and every non-allowlisted char becomes "-"', () => {
    // 'xn--e1afmkfd.xn--p1ai' (пример.рф punycode): every char is allowlisted → unchanged.
    expect(exportFileName('xn--e1afmkfd.xn--p1ai', 'json')).toBe('cookies-xn--e1afmkfd.xn--p1ai.json');
    // 'EXAMPLE.com': the sanitizer never lowercases → case-preserved file name.
    expect(exportFileName('EXAMPLE.com', 'json')).toBe('cookies-EXAMPLE.com.json');
    expect(exportFileName('EXAMPLE.com', 'netscape')).toBe('cookies-EXAMPLE.com.txt');
    expect(exportFileName('EXAMPLE.com', 'header')).toBe('cookies-EXAMPLE.com-headers.txt');
    // Empty domain → the `|| 'site'` fallback.
    expect(exportFileName('', 'json')).toBe('cookies-site.json');
    // Ports/paths/unicode: every dropped char becomes exactly one '-' (no collapsing).
    expect(exportFileName('sub.example.com:8080', 'header')).toBe('cookies-sub.example.com-8080-headers.txt');
    expect(exportFileName('münchen.de', 'json')).toBe('cookies-m-nchen.de.json');
    expect(exportFileName('пример.рф', 'json')).toBe('cookies-------.--.json');
  });

  it('wiring: an IDN active site (пример.рф → punycode hostname) downloads as cookies-<punycode>.json with an empty-jar payload', async () => {
    installChromeMock({ activeTabUrl: 'https://пример.рф/' });
    loadPopupFixture();
    await boot();
    const { created, clicked, revoked } = stubObjectUrls();
    stubClipboard(vi.fn().mockResolvedValue(undefined));
    clickButton('#export-btn');
    expect(document.querySelector('.scm-modal-scrim')).not.toBeNull();
    clickButton('[data-modal-action="download"]');
    expect(clicked).toHaveLength(1);
    expect(clicked[0]!.getAttribute('download')).toBe('cookies-xn--e1afmkfd.xn--p1ai.json');
    expect(clicked[0]!.isConnected).toBe(false); // anchor removed after click
    expect(revoked).toEqual([created[0]!.url]);
    expect(await readBlobText(created[0]!.blob)).toBe('[]\n'); // empty jar payload
    pressEscape();
  });
});

describe('export download + clipboard failure paths', () => {
  it('download captures the CURRENT format: switching to Netscape changes the file name and the blob payload; the anchor is removed and the URL revoked', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const { created, clicked, revoked } = stubObjectUrls();
    const modal = openExport(host);

    clickOn(modal.card.querySelector('[data-modal-action="download"]'));
    expect(clicked[0]!.getAttribute('download')).toBe('cookies-example.com.json');
    expect(await readBlobText(created[0]!.blob)).toBe(exportJsonCookies(COOKIES));

    const radios = Array.from(
      modal.card.querySelectorAll<HTMLInputElement>('input[name="export-format"]'),
    );
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    clickOn(modal.card.querySelector('[data-modal-action="download"]'));
    expect(clicked[1]!.getAttribute('download')).toBe('cookies-example.com.txt');
    expect(await readBlobText(created[1]!.blob)).toBe(exportNetscapeCookies(COOKIES));
    expect(revoked).toEqual([created[0]!.url, created[1]!.url]);
    expect(clicked.every((a) => !a.isConnected)).toBe(true);
    modal.close();
  });

  it('createObjectURL rejecting surfaces "Download unavailable" without crashing or leaking an anchor', () => {
    const host = document.createElement('div');
    document.body.append(host);
    stubObjectUrls({ createThrows: true });
    const modal = openExport(host);
    clickOn(modal.card.querySelector('[data-modal-action="download"]'));
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Download unavailable');
    expect(modal.card.querySelectorAll('[data-modal-action="download"]')).toHaveLength(1); // still usable
    expect(document.querySelectorAll('a[download]')).toHaveLength(0);
    expect(modal.root.isConnected).toBe(true);
    modal.close();
  });

  it('copies a ~100KB export in full: writeText receives the exact preview text once', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const big: ScmCookie[] = Array.from({ length: 25 }, (_, i) =>
      cookie({ name: `k${i}`, value: 'v'.repeat(4000) }),
    );
    const modal = openExport(host, big);
    const preview = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    expect(preview.value.length).toBeGreaterThan(100_000);
    clickOn(modal.card.querySelector('[data-modal-action="copy"]'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(preview.value);
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Copied');
    modal.close();
  });

  it('a copy failure AFTER a successful copy flips the status to "Copy unavailable" and keeps the modal usable', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('permission dropped'));
    stubClipboard(writeText);
    const modal = openExport(host, [cookie()]);
    clickOn(modal.card.querySelector('[data-modal-action="copy"]'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Copied');
    clickOn(modal.card.querySelector('[data-modal-action="copy"]'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Copy unavailable');
    expect(modal.root.isConnected).toBe(true);
    modal.close();
  });
});

// ---------------------------------------------------------------------
// C. Import pipeline attacks (modal level)
// ---------------------------------------------------------------------

describe('import source attacks', () => {
  it('FileReader rejecting surfaces "Could not read the file." and leaves the paste pipeline intact', async () => {
    class RejectingReader {
      onload: ((ev: unknown) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      result: string | null = null;
      readAsText(): void {
        setTimeout(() => this.onerror?.(new Event('error')), 0);
      }
    }
    vi.stubGlobal('FileReader', RejectingReader);
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);

    clickOn(modal.card.querySelector('[data-source="file"]'));
    const fileInput = modal.card.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new File(['[{"name":"x"}]'], 'broken.json')],
    });
    fileInput.dispatchEvent(new Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      Array.from(modal.card.querySelectorAll('.scm-field-hint')).map((h) => h.textContent),
    ).toContain('Could not read the file.');

    // Switching back to paste works cleanly after the failed file read.
    clickOn(modal.card.querySelector('[data-source="paste"]'));
    detectText(modal, exportJsonCookies([cookie({ name: 'after-failure', value: 'v' })]));
    expect(modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe('Format: JSON');
    expect(modal.executeCalls).toHaveLength(0); // nothing auto-executed
    modal.close();
  });

  it('the file-load status label reports true UTF-8 byte length for non-ASCII content', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);
    clickOn(modal.card.querySelector('[data-source="file"]'));
    const fileInput = modal.card.querySelector('input[type="file"]') as HTMLInputElement;
    const content = '{"name":"café"}'; // 15 UTF-16 code units, 16 UTF-8 bytes
    Object.defineProperty(fileInput, 'files', {
      configurable: true,
      value: [new File([content], 'i.json')],
    });
    fileInput.dispatchEvent(new Event('change'));
    const hint = modal.card.querySelector('.scm-field-hint') as HTMLElement;
    for (let i = 0; i < 50 && !hint.textContent?.includes('Loaded'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const expectedBytes = new TextEncoder().encode(content).length;
    expect(expectedBytes).toBe(16);
    expect(hint.textContent).toBe(`Loaded i.json (${expectedBytes} bytes)`);
    modal.close();
  });

  it('BOM-prefixed JSON and Netscape pastes are detected and counted correctly', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);

    const BOM = String.fromCharCode(0xfeff);
    detectText(modal, BOM + exportJsonCookies([cookie({ name: 'bom', value: 'v' })]));
    expect(modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe('Format: JSON');
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '1 cookie ready · 0 duplicates · 0 errors',
    );

    const netscapeRow = ['# Netscape HTTP Cookie File', '.example.com\tTRUE\t/\tFALSE\t1900000000\tprefs\tdark', ''].join('\n');
    detectText(modal, BOM + netscapeRow);
    expect(modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe('Format: Netscape');
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '1 cookie ready · 0 duplicates · 0 errors',
    );
    modal.close();
  });

  it('binary garbage bytes: "Could not detect the format.", zero ready, Import disabled, no crash', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);
    // Binary garbage: NUL/SOX/STX bytes, DEL, an unpaired BMP maximum, stray spaces.
    const garbage =
      String.fromCharCode(0x00, 0x01, 0x02) +
      'binary' +
      String.fromCharCode(0x7f) +
      String.fromCharCode(0xffff) +
      ' garbage ' +
      String.fromCharCode(0x00, 0x00, 0x01, 0x02);
    detectText(modal, garbage);
    expect(modal.card.querySelector('.scm-import-format-badge')).toBeNull();
    expect(modal.card.querySelector('.scm-validation-warning')?.textContent).toBe(
      'Could not detect the format.',
    );
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '0 cookies ready · 0 duplicates · 0 errors',
    );
    expect(
      (modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    modal.close();
  });

  it('10MB paste: 2500 × 4KB header pairs parse + validate with exact counts and sane latency', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);
    const big = Array.from({ length: 2500 }, (_, i) => `n${i}=${'x'.repeat(4000)}`).join('; ');
    expect(big.length).toBeGreaterThan(9_000_000);

    const t0 = performance.now();
    detectText(modal, big);
    const elapsed = performance.now() - t0;
    expect(modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe(
      'Format: Header String',
    );
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '2500 cookies ready · 0 duplicates · 0 errors',
    );
    expect(
      (modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement).textContent,
    ).toBe('Import 2500 cookies');
    expect(elapsed).toBeLessThan(8000); // generous sanity bound; measured ~30ms
    modal.close();
  }, 20_000);
});

describe('large batches and the error-toggle math', () => {
  it('1000-item batch: exact summary counts, Import label, and the +K-more toggle reveals exactly the hidden remainder', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const valid = Array.from({ length: 993 }, (_, i) => ({
      name: `k${i}`,
      value: 'v',
      domain: 'example.com',
    }));
    const invalid = Array.from({ length: 7 }, () => ({ value: 'no name' }));
    const modal = openImport(host);
    detectText(modal, exportJsonCookies([...valid, ...invalid] as ScmCookie[]));

    expect(modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe('Format: JSON');
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '993 cookies ready · 0 duplicates · 7 errors',
    );
    const importBtn = modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement;
    expect(importBtn.textContent).toBe('Import 993 cookies');
    expect(importBtn.disabled).toBe(false);

    // Only MAX_VISIBLE_ERRORS = 5 render; the toggle names the exact remainder.
    expect(modal.card.querySelectorAll('.scm-import-error')).toHaveLength(5);
    expect(modal.card.querySelector('[data-modal-action="toggle-errors"]')?.textContent).toBe(
      '+2 more errors',
    );
    clickOn(modal.card.querySelector('[data-modal-action="toggle-errors"]'));
    expect(modal.card.querySelectorAll('.scm-import-error')).toHaveLength(7);
    expect(modal.card.querySelector('[data-modal-action="toggle-errors"]')?.textContent).toBe(
      'Show fewer errors',
    );
    clickOn(modal.card.querySelector('[data-modal-action="toggle-errors"]'));
    expect(modal.card.querySelectorAll('.scm-import-error')).toHaveLength(5);
    expect(modal.card.querySelector('[data-modal-action="toggle-errors"]')?.textContent).toBe(
      '+2 more errors',
    );

    // Executing hands over exactly the ready targets and errors.
    clickOn(modal.card.querySelector('[data-modal-action="import"]'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.executeCalls).toEqual([{ policy: 'overwrite', ready: 993 }]);
    expect(document.querySelector('.scm-modal-scrim')).toBeNull(); // modal closed itself
  });

  it('singular grammar at the +K boundary: 6 errors → "+1 more errors" → 6 shown → "Show fewer errors"', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);
    const text = JSON.stringify([
      { name: 'a', value: 'v', domain: 'example.com' },
      { name: 'b', value: 'v', domain: 'example.com' },
      { value: 'x' },
      { value: 'x' },
      { value: 'x' },
      { value: 'x' },
      { value: 'x' },
      { value: 'x' },
    ]);
    detectText(modal, text);
    expect(modal.card.querySelector('.scm-import-counts')?.textContent).toBe(
      '2 cookies ready · 0 duplicates · 6 errors',
    );
    expect(modal.card.querySelectorAll('.scm-import-error')).toHaveLength(5);
    expect(modal.card.querySelector('[data-modal-action="toggle-errors"]')?.textContent).toBe(
      '+1 more errors',
    );
    clickOn(modal.card.querySelector('[data-modal-action="toggle-errors"]'));
    expect(modal.card.querySelectorAll('.scm-import-error')).toHaveLength(6);
    expect(modal.card.querySelector('[data-modal-action="toggle-errors"]')?.textContent).toBe(
      'Show fewer errors',
    );
    modal.close();
  });
});

describe('plan staleness and execution races', () => {
  it('editing the textarea after Detect invalidates the stale plan and disables Import until re-detected', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openImport(host);

    detectText(modal, exportJsonCookies([cookie({ name: 'one' }), cookie({ name: 'two' })]));
    expect(modal.executeCalls).toHaveLength(0);

    // The user trims the paste down to ONE cookie; the input event invalidates the old plan.
    const edited = exportJsonCookies([cookie({ name: 'only-survivor', value: 'v' })]);
    const textarea = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = edited;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const importBtn = modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement;
    expect(importBtn.disabled).toBe(true);
    clickOn(importBtn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.executeCalls).toHaveLength(0);

    // Re-detecting builds the fresh 1-cookie plan and imports only that cookie.
    clickOn(modal.card.querySelector('[data-modal-action="detect"]'));
    expect(importBtn.disabled).toBe(false);
    clickOn(importBtn);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.executeCalls).toEqual([{ policy: 'overwrite', ready: 1 }]);
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('re-detecting while an import is in flight keeps the Import button disabled and blocks a second execute', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let executeCount = 0;
    const modal = openImport(host, {
      execute: () => {
        executeCount += 1;
        return gate.then(() => ({ imported: 1, skipped: 0, failed: 0, blocked: 0 }));
      },
    });

    detectText(modal, exportJsonCookies([cookie({ name: 'n1', value: 'v' })]));
    clickOn(modal.card.querySelector('[data-modal-action="import"]'));
    expect(executeCount).toBe(1);
    const importBtn = modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement;
    expect(importBtn.textContent).toBe('Importing…');
    expect(importBtn.disabled).toBe(true);

    // Detect while in flight: button stays disabled and executing guard prevents double-run.
    detectText(modal, exportJsonCookies([cookie({ name: 'n1', value: 'v' })]));
    expect(importBtn.disabled).toBe(true);
    expect(importBtn.textContent).toBe('Importing…');
    clickOn(importBtn);
    expect(executeCount).toBe(1);

    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('.scm-modal-scrim')).toBeNull(); // closed exactly once
    modal.close(); // already removed; idempotent
  });
});

describe('duplicate detection normalization (buildImportPlan)', () => {
  it('matches duplicates in BOTH dot directions: jar ".example.com" vs typed "example.com" and jar "example.com" vs typed ".example.com"', () => {
    const text = exportJsonCookies([
      cookie({ name: 'sid', domain: 'example.com' }),
      cookie({ name: 'prefs', value: 'dark', domain: '.example.com', hostOnly: false }),
    ]);

    const dottedJar = buildImportPlan(
      text,
      [cookie({ name: 'sid', domain: '.example.com', hostOnly: false })],
      'example.com',
    );
    expect(Object.fromEntries(dottedJar.targets.map((t) => [t.draft.name, t.duplicate]))).toEqual({
      sid: true,
      prefs: false,
    });

    const hostJar = buildImportPlan(
      text,
      [cookie({ name: 'prefs', value: 'dark', domain: 'example.com' })],
      'example.com',
    );
    expect(Object.fromEntries(hostJar.targets.map((t) => [t.draft.name, t.duplicate]))).toEqual({
      sid: false,
      prefs: true,
    });
  });

  it('normalization boundaries: domain case folds, but path, name case, and subdomains stay distinct identities', () => {
    const text = exportJsonCookies([cookie({ name: 'sid', domain: 'example.com' })]);
    // Jar spelled with uppercase → folds to a duplicate.
    expect(
      buildImportPlan(text, [cookie({ name: 'sid', domain: '.EXAMPLE.com', hostOnly: false })], 'example.com')
        .targets[0]!.duplicate,
    ).toBe(true);
    // Different path → not a duplicate.
    expect(
      buildImportPlan(text, [cookie({ name: 'sid', path: '/x' })], 'example.com').targets[0]!.duplicate,
    ).toBe(false);
    // Cookie names are case-sensitive → not a duplicate.
    expect(
      buildImportPlan(text, [cookie({ name: 'SID' })], 'example.com').targets[0]!.duplicate,
    ).toBe(false);
    // A subdomain target → not a duplicate of the parent's cookie.
    expect(
      buildImportPlan(
        text,
        [cookie({ name: 'sid', domain: 'sub.example.com', hostOnly: false })],
        'example.com',
      ).targets[0]!.duplicate,
    ).toBe(false);
  });

  it('store-aware duplicate detection: a jar cookie with storeId "1" does NOT collide with a store-0 import target', () => {
    const text = exportJsonCookies([cookie({ name: 'sid', domain: 'example.com' })]);
    const plan = buildImportPlan(
      text,
      [cookie({ name: 'sid', domain: 'example.com', storeId: '1' })],
      'example.com',
    );
    expect(plan.targets[0]!.duplicate).toBe(false);
    expect(plan.duplicates).toBe(0);
  });

  it('normalizes header-assigned siteDomain to lowercase so duplicates match regardless of caller casing', () => {
    const plan = buildImportPlan(
      'sid=abc',
      [cookie({ name: 'sid', domain: 'example.com' })],
      'EXAMPLE.com',
    );
    expect(plan.targets[0]!.effectiveDomain).toBe('example.com');
    expect(plan.targets[0]!.duplicate).toBe(true);
    // Lowercase caller → matches.
    expect(
      buildImportPlan('sid=abc', [cookie({ name: 'sid', domain: 'example.com' })], 'example.com')
        .targets[0]!.duplicate,
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------
// D. Import flow through the popup wiring (real boot + chrome mock)
// ---------------------------------------------------------------------

describe('wired import execution', () => {
  it('locked targets: exact summary text "…, blocked N by lock", the jar is untouched for locked domains, and no write even attempts them', async () => {
    const handle: ChromeMockHandle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['locked.com'] } },
      cookies: [{ domain: 'locked.com', name: 'lk', value: 'old', path: '/' }],
    });
    const setSpy = vi.spyOn(chrome.cookies, 'set');
    loadPopupFixture();
    await boot();

    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'a', value: 'v1' }),
      cookie({ name: 'lk', value: 'NEW', domain: 'locked.com', hostOnly: false }),
      cookie({ name: 'c', value: 'v3' }),
    ]);
    clickButton('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toBe(
      '3 cookies ready · 0 duplicates · 0 errors',
    );
    clickButton('[data-modal-action="import"]');
    await settle();

    expect(snackbarMessage()).toBe('Imported 2, skipped 0, failed 0, blocked 1 by lock');
    // The locked target never reached the cookies API.
    expect(
      setSpy.mock.calls.filter(
        (call) => (call[0] as chrome.cookies.SetDetails).domain?.includes('locked'),
      ),
    ).toHaveLength(0);
    // The pre-existing locked.com cookie is byte-identical.
    const lockedCookie = [...handle.state.jar.values()].find((c) => c.domain === 'locked.com');
    expect(lockedCookie?.value).toBe('old');
    // The unlocked imports landed.
    const jarNames = [...handle.state.jar.values()]
      .filter((c) => c.domain === 'example.com')
      .map((c) => c.name)
      .sort();
    expect(jarNames).toEqual(['a', 'c']);
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('locked SITE + duplicate batch: Skip counts them as skipped (no blocked clause); Overwrite counts them as blocked and performs zero writes', async () => {
    // --- skip policy: skip wins over the lock check
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] } },
      cookies: [
        { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
        { domain: '.example.com', name: 'prefs', value: 'dark', path: '/' },
      ],
    });
    loadPopupFixture();
    await boot();
    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'sid', domain: 'example.com' }),
      cookie({ name: 'prefs', value: 'dark', domain: '.example.com', hostOnly: false }),
    ]);
    clickButton('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toBe(
      '2 cookies ready · 2 duplicates · 0 errors',
    );
    (
      document.querySelector('input[name="import-policy"][value="skip"]') as HTMLInputElement
    ).checked = true;
    clickButton('[data-modal-action="import"]');
    await settle();
    expect(snackbarMessage()).toBe('Imported 0, skipped 2, failed 0');

    // --- overwrite policy on a fresh boot: the same batch is blocked
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] } },
      cookies: [
        { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
        { domain: '.example.com', name: 'prefs', value: 'dark', path: '/' },
      ],
    });
    const setSpy = vi.spyOn(chrome.cookies, 'set');
    loadPopupFixture();
    await boot();
    clickButton('#import-btn');
    const paste2 = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste2.value = exportJsonCookies([
      cookie({ name: 'sid', domain: 'example.com' }),
      cookie({ name: 'prefs', value: 'dark', domain: '.example.com', hostOnly: false }),
    ]);
    clickButton('[data-modal-action="detect"]');
    clickButton('[data-modal-action="import"]');
    await settle();
    expect(snackbarMessage()).toBe('Imported 0, skipped 0, failed 0, blocked 2 by lock');
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('saveCookie failing for one item mid-import: failed count is exact, the others land, no unhandled rejection', async () => {
    const handle: ChromeMockHandle = installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    // Import order follows the exporter's sort (a, b, c): reject the FIRST write only.
    vi.spyOn(chrome.cookies, 'set').mockRejectedValueOnce(new Error('quota exceeded'));

    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'a', value: '1' }),
      cookie({ name: 'b', value: '2' }),
      cookie({ name: 'c', value: '3' }),
    ]);
    clickButton('[data-modal-action="detect"]');
    clickButton('[data-modal-action="import"]');
    await settle();

    expect(snackbarMessage()).toBe('Imported 2, skipped 0, failed 1');
    const jarNames = [...handle.state.jar.values()]
      .filter((c) => c.domain === 'example.com')
      .map((c) => c.name)
      .sort();
    expect(jarNames).toEqual(['b', 'c']);
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('skip policy against a live jar: duplicates keep their stored value, fresh cookies land — "Imported 1, skipped 1, failed 0"', async () => {
    const handle: ChromeMockHandle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'sid', value: 'OVERWRITE-ATTEMPT' }), // duplicate (host-spelled)
      cookie({ name: 'fresh', value: 'v' }),
    ]);
    clickButton('[data-modal-action="detect"]');
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toBe(
      '2 cookies ready · 1 duplicate · 0 errors',
    );
    (
      document.querySelector('input[name="import-policy"][value="skip"]') as HTMLInputElement
    ).checked = true;
    clickButton('[data-modal-action="import"]');
    await settle();

    expect(snackbarMessage()).toBe('Imported 1, skipped 1, failed 0');
    const sid = [...handle.state.jar.values()].find((c) => c.name === 'sid');
    expect(sid?.value).toBe('abc'); // skip left it untouched
    const fresh = [...handle.state.jar.values()].find((c) => c.name === 'fresh');
    expect(fresh?.value).toBe('v');
  });

  it('import while a search filter is active: rows stay filtered and the jar is still fully correct', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'nomatch-xyz';
    search.dispatchEvent(new Event('input'));
    await settle(1);
    expect(document.querySelectorAll('.scm-row')).toHaveLength(0);

    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'imp1', value: 'v' }),
      cookie({ name: 'imp2', value: 'v' }),
    ]);
    clickButton('[data-modal-action="detect"]');
    clickButton('[data-modal-action="import"]');
    await settle();

    expect(snackbarMessage()).toBe('Imported 2, skipped 0, failed 0');
    // The imported rows are filtered out of the list…
    expect(document.querySelectorAll('.scm-row')).toHaveLength(0);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('0');
    // …but the jar holds both.
    search.value = '';
    search.dispatchEvent(new Event('input'));
    await settle(1);
    expect(document.querySelectorAll('.scm-row')).toHaveLength(2);
  });

  it('import then Clear All + Undo: the import summary arms no undo slot, the wipe snapshot includes the imported cookies, and undo restores them', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([cookie({ name: 'imp1', value: 'v' })]);
    clickButton('[data-modal-action="detect"]');
    clickButton('[data-modal-action="import"]');
    await settle();
    expect(snackbarMessage()).toBe('Imported 1, skipped 0, failed 0');
    // No Undo affordance is armed by an import summary.
    expect(document.querySelectorAll('#snackbar button.scm-snackbar-action')).toHaveLength(0);

    clickButton('#clear-all-btn');
    await settle();
    expect(snackbarMessage()).toBe('Cleared 1 cookie');
    expect(document.querySelectorAll('.scm-row')).toHaveLength(0);

    clickButton('.scm-snackbar-action');
    await settle();
    expect(snackbarMessage()).toBe('Restored 1 cookie');
    expect(document.querySelectorAll('.scm-row')).toHaveLength(1);
    expect((document.querySelector('.scm-row') as HTMLButtonElement).getAttribute('data-cookie-key')).toBe(
      '0|example.com|/|imp1',
    );
  });

  it('the single undo slot survives an import summary: Undo stays armed and restores the PRE-CLEAR snapshot while imported cookies remain', async () => {
    const handle: ChromeMockHandle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
        { domain: '.example.com', name: 'prefs', value: 'dark', path: '/', expirationDate: 1_900_000_000 },
      ],
    });
    loadPopupFixture();
    await boot();
    clickButton('#clear-all-btn');
    await settle();
    expect(snackbarMessage()).toBe('Cleared 2 cookies');
    expect(document.querySelectorAll('.scm-row')).toHaveLength(0);

    // Import two NEW cookies while the undo window is open.
    clickButton('#import-btn');
    const paste = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    paste.value = exportJsonCookies([
      cookie({ name: 'imp1', value: 'v' }),
      cookie({ name: 'imp2', value: 'v' }),
    ]);
    clickButton('[data-modal-action="detect"]');
    clickButton('[data-modal-action="import"]');
    await settle();
    expect(snackbarMessage()).toBe('Imported 2, skipped 0, failed 0');
    // The plain import message kept the armed Undo affordance alive.
    expect(document.querySelectorAll('#snackbar button.scm-snackbar-action')).toHaveLength(1);

    clickButton('.scm-snackbar-action');
    await settle();
    expect(snackbarMessage()).toBe('Restored 2 cookies');
    const jarNames = [...handle.state.jar.values()].map((c) => c.name).sort();
    expect(jarNames).toEqual(['imp1', 'imp2', 'prefs', 'sid']); // pre-clear snapshot + survivors
    expect(document.querySelectorAll('.scm-row')).toHaveLength(4);
  });
});
