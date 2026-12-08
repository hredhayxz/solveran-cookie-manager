import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildImportPlan,
  exportFileName,
  isModalOpen,
  openExportModal,
  openImportModal,
  type ImportExecuteResult,
} from '../../src/popup/modals';
import { exportHeaderCookies, exportJsonCookies, exportNetscapeCookies } from '../../src/services/importExportService';
import type { ScmCookie } from '../../src/services/types';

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
  cookie({ name: 'prefs', value: 'dark', domain: '.example.com', hostOnly: false, expirationDate: 1_900_000_000, session: false, secure: true }),
];

// ---- environment stubs (jsdom lacks clipboard/object URLs) ----
function stubClipboard(writeText: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
}
function restoreClipboard(): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
}
function stubObjectUrls(): { created: Array<{ blob: Blob; url: string }>; revoked: string[]; clicked: HTMLAnchorElement[] } {
  let counter = 0;
  const created: Array<{ blob: Blob; url: string }> = [];
  const revoked: string[] = [];
  const clicked: HTMLAnchorElement[] = [];
  URL.createObjectURL = ((blob: Blob) => {
    const url = `blob:mock-${++counter}`;
    created.push({ blob, url });
    return url;
  }) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as unknown as typeof URL.revokeObjectURL;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
  return { created, revoked, clicked };
}

function pressEscape(): void {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

afterEach(() => {
  restoreClipboard();
  vi.restoreAllMocks();
  document.body.textContent = '';
});

describe('exportFileName', () => {
  it('builds sanitized, format-specific file names', () => {
    expect(exportFileName('example.com', 'json')).toBe('cookies-example.com.json');
    expect(exportFileName('example.com', 'netscape')).toBe('cookies-example.com.txt');
    expect(exportFileName('example.com', 'header')).toBe('cookies-example.com-headers.txt');
    expect(exportFileName('münchen.de', 'json')).toBe('cookies-m-nchen.de.json');
  });
});

describe('export modal', () => {
  function open(cookies: ScmCookie[] = COOKIES): ReturnType<typeof openExportModal> & { opener: HTMLElement } {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const host = document.createElement('div');
    document.body.append(host);
    const modal = openExportModal(host, { cookies, siteDomain: 'example.com', onClose: () => {} });
    (modal as unknown as { opener: HTMLElement }).opener = opener;
    return modal as ReturnType<typeof openExportModal> & { opener: HTMLElement };
  }

  it('renders dialog semantics and the JSON preview by default', () => {
    const modal = open();
    const card = modal.card;
    expect(card.getAttribute('role')).toBe('dialog');
    expect(card.getAttribute('aria-modal')).toBe('true');
    const labelledby = card.getAttribute('aria-labelledby');
    expect(document.getElementById(labelledby ?? '')?.textContent).toBe('Export cookies');
    const preview = card.querySelector('textarea') as HTMLTextAreaElement;
    expect(preview.value).toBe(exportJsonCookies(COOKIES));
    expect(isModalOpen()).toBe(true);
    modal.close();
    expect(isModalOpen()).toBe(false);
  });

  it('switches the preview when the format radio changes', () => {
    const modal = open();
    const radios = Array.from(modal.card.querySelectorAll<HTMLInputElement>('input[name="export-format"]'));
    const preview = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    radios[1]!.checked = true;
    radios[1]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe(exportNetscapeCookies(COOKIES));
    radios[2]!.checked = true;
    radios[2]!.dispatchEvent(new Event('change'));
    expect(preview.value).toBe(exportHeaderCookies(COOKIES));
    modal.close();
  });

  it('copies the current preview through the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const modal = open();
    const copyBtn = modal.card.querySelector('[data-modal-action="copy"]') as HTMLButtonElement;
    copyBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith(exportJsonCookies(COOKIES));
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Copied');
    modal.close();
  });

  it('reports copy failures instead of throwing', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    stubClipboard(writeText);
    const modal = open();
    (modal.card.querySelector('[data-modal-action="copy"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(modal.card.querySelector('.scm-field-hint')?.textContent).toBe('Copy unavailable');
    modal.close();
  });

  it('downloads a format-specific file and revokes the object URL', () => {
    const { created, revoked, clicked } = stubObjectUrls();
    const modal = open();
    (modal.card.querySelector('[data-modal-action="download"]') as HTMLButtonElement).click();
    expect(created).toHaveLength(1);
    expect(created[0]?.blob).toBeInstanceOf(Blob);
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.getAttribute('download')).toBe('cookies-example.com.json');
    expect(revoked).toEqual([created[0]?.url]);
    modal.close();
  });

  it('exports an empty jar as a valid empty payload', () => {
    const modal = open([]);
    const preview = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    expect(preview.value).toBe(exportJsonCookies([]));
    expect(JSON.parse(preview.value)).toEqual([]);
    modal.close();
  });

  it('closes on Escape with focus restored to the opener', () => {
    const modal = open();
    const opener = (modal as unknown as { opener: HTMLElement }).opener;
    pressEscape();
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it('closes on backdrop click and via the Close button', () => {
    const first = open();
    first.root.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
    const second = open();
    (second.card.querySelector('[data-modal-action="cancel"]') as HTMLButtonElement).click();
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('traps Tab focus inside the dialog', () => {
    const modal = open();
    const focusables = Array.from(modal.card.querySelectorAll<HTMLElement>('button, input, textarea'));
    const last = focusables[focusables.length - 1]!;
    last.focus();
    last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(modal.card.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(focusables[0]);
    // Shift+Tab from the first element wraps to the last.
    focusables[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(last);
    modal.close();
  });
});

describe('buildImportPlan', () => {
  it('assigns header imports (domain "") to the current site', () => {
    const plan = buildImportPlan('sid=abc; Secure', [], 'example.com');
    expect(plan.format).toBe('header');
    expect(plan.ready).toBe(1);
    expect(plan.targets[0]?.effectiveDomain).toBe('example.com');
    expect(plan.targets[0]?.duplicate).toBe(false);
  });

  it('detects duplicates against the jar across domain spellings', () => {
    const jar = [cookie({ name: 'sid', domain: '.example.com', hostOnly: false })];
    const text = exportJsonCookies([
      cookie({ name: 'sid', domain: 'example.com', hostOnly: true }),
      cookie({ name: 'new', value: 'v' }),
    ]);
    const plan = buildImportPlan(text, jar, 'example.com');
    expect(plan.ready).toBe(2);
    expect(plan.duplicates).toBe(1);
    // Targets follow the exporter's sorted order ('new' < 'sid').
    expect(plan.targets.map((t) => t.duplicate)).toEqual([false, true]);
  });

  it('exposes per-item errors and warnings from the parser', () => {
    const plan = buildImportPolicyErrors();
    expect(plan.format).toBe('json');
    expect(plan.errors.length).toBeGreaterThan(0);
    expect(plan.warnings).toHaveLength(0);
  });

  function buildImportPolicyErrors() {
    return buildImportPlan('[{"value": "no name"}, {"name": "ok", "value": "1", "domain": "example.com", "session": true}]', [], 'example.com');
  }
});

describe('import modal', () => {
  interface Harness {
    modal: ReturnType<typeof openImportModal>;
    results: ImportExecuteResult[];
    executeCalls: Array<{ policy: string; ready: number }>;
    resolveNext?: (result: ImportExecuteResult) => void;
  }

  function open(): Harness {
    const host = document.createElement('div');
    document.body.append(host);
    const harness: Harness = {
      results: [],
      executeCalls: [],
      modal: null as unknown as ReturnType<typeof openImportModal>,
    };
    harness.modal = openImportModal(host, {
      jar: [cookie({ name: 'sid' })],
      siteDomain: 'example.com',
      execute: (plan, policy) => {
        harness.executeCalls.push({ policy, ready: plan.ready });
        return Promise.resolve({ imported: plan.ready, skipped: 0, failed: 0, blocked: 0 });
      },
      onSummary: (result) => {
        harness.results.push(result);
      },
      onClose: () => {},
    });
    return harness;
  }

  function detect(harness: Harness, text: string): void {
    const pasteArea = harness.modal.card.querySelector('textarea') as HTMLTextAreaElement;
    pasteArea.value = text;
    (harness.modal.card.querySelector('[data-modal-action="detect"]') as HTMLButtonElement).click();
  }

  it('summarizes a detected batch before applying', () => {
    const harness = open();
    detect(harness, exportJsonCookies([cookie(), cookie({ name: 'extra' })]));
    expect(harness.modal.card.querySelector('.scm-import-format-badge')?.textContent).toBe('Format: JSON');
    expect(harness.modal.card.querySelector('.scm-import-counts')?.textContent).toContain('2 cookies ready');
    expect(harness.modal.card.querySelector('.scm-import-counts')?.textContent).toContain('1 duplicate');
    const importBtn = harness.modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement;
    expect(importBtn.textContent).toBe('Import 2 cookies');
    expect(importBtn.disabled).toBe(false);
    harness.modal.close();
  });

  it('warns on unknown formats and disables Import when nothing is ready', () => {
    const harness = open();
    detect(harness, 'this is not a cookie format at all');
    expect(harness.modal.card.querySelector('.scm-validation-warning')?.textContent).toContain('Could not detect');
    expect((harness.modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement).disabled).toBe(true);
    harness.modal.close();
  });

  it('prompts on empty input instead of detecting nothing', () => {
    const harness = open();
    detect(harness, '   ');
    expect(harness.modal.card.querySelector('.scm-validation-warning')?.textContent).toBe('Nothing to import yet.');
    harness.modal.close();
  });

  it('caps the visible error list with a +K more toggle', () => {
    const harness = open();
    const manyErrors = JSON.stringify(
      Array.from({ length: 8 }, (_, i) => ({ name: `c${i}`, value: 'v', badField: true, noDomain: true })),
    );
    detect(harness, manyErrors);
    const errors = Array.from(harness.modal.card.querySelectorAll('.scm-import-error'));
    expect(errors.length).toBeLessThanOrEqual(5);
    const toggle = Array.from(harness.modal.card.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('+'),
    );
    expect(toggle).toBeDefined();
    toggle!.click();
    const after = Array.from(harness.modal.card.querySelectorAll('.scm-import-error'));
    expect(after.length).toBeGreaterThanOrEqual(8);
    harness.modal.close();
  });

  it('executes with the default overwrite policy and reports the summary', async () => {
    const harness = open();
    detect(harness, exportJsonCookies([cookie({ name: 'fresh', value: 'v' })]));
    (harness.modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.executeCalls).toEqual([{ policy: 'overwrite', ready: 1 }]);
    expect(harness.results).toEqual([{ imported: 1, skipped: 0, failed: 0, blocked: 0 }]);
    // The modal closed itself after a successful import.
    expect(document.querySelector('.scm-modal-scrim')).toBeNull();
  });

  it('honors the skip policy for duplicates', async () => {
    const harness = open();
    detect(harness, exportJsonCookies([cookie({ name: 'sid' })])); // duplicate of the jar
    const skipRadio = harness.modal.card.querySelector<HTMLInputElement>('input[name="import-policy"][value="skip"]');
    skipRadio!.checked = true;
    (harness.modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.executeCalls[0]?.policy).toBe('skip');
    harness.modal.close();
  });

  it('recovers when the executor rejects', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    let rejectNext: ((err: Error) => void) | null = null;
    const modal = openImportModal(host, {
      jar: [],
      siteDomain: 'example.com',
      execute: () =>
        new Promise((_resolve, reject) => {
          rejectNext = reject;
        }),
      onSummary: () => {},
      onClose: () => {},
    });
    const pasteArea = modal.card.querySelector('textarea') as HTMLTextAreaElement;
    pasteArea.value = exportJsonCookies([cookie()]);
    (modal.card.querySelector('[data-modal-action="detect"]') as HTMLButtonElement).click();
    const importBtn = modal.card.querySelector('[data-modal-action="import"]') as HTMLButtonElement;
    importBtn.click();
    expect(importBtn.textContent).toBe('Importing…');
    expect(importBtn.disabled).toBe(true);
    rejectNext!(new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(importBtn.textContent).toBe('Import 1 cookies');
    expect(importBtn.disabled).toBe(false);
    expect(modal.card.querySelector('.scm-import-error')?.textContent).toContain('Import failed');
    modal.close();
  });

  it('loads a file through FileReader into the pipeline', async () => {
    const harness = open();
    (harness.modal.card.querySelector('[data-source="file"]') as HTMLButtonElement).click();
    const fileInput = harness.modal.card.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([exportJsonCookies([cookie({ name: 'from-file' })])], 'cookies.json', {
      type: 'application/json',
    });
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [file] });
    fileInput.dispatchEvent(new Event('change'));
    // FileReader.onload fires on its own macrotask — poll for the load.
    for (let i = 0; i < 50 && !(harness.modal.card.querySelector('.scm-field-hint')?.textContent ?? '').includes('Loaded'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(harness.modal.card.querySelector('.scm-field-hint')?.textContent).toContain('Loaded cookies.json');
    detect(harness, '');
    // The file content was loaded into the pipeline: detection used it.
    const pasteArea = harness.modal.card.querySelector('textarea') as HTMLTextAreaElement;
    expect(pasteArea.value).toBe('');
    expect(harness.modal.card.querySelector('.scm-import-counts')?.textContent).toContain('1 cookie ready');
    harness.modal.close();
  });
});
