import {
  bareDomain,
  byteLength,
} from '@/services/cookieService';
import {
  exportHeaderCookies,
  exportJsonCookies,
  exportNetscapeCookies,
  importCookies,
  type ImportBatch,
  type ImportError,
  type ImportFormat,
} from '@/services/importExportService';
import type { CookieDraft, ScmCookie } from '@/services/types';
import { el } from './dom';

/**
 * Export / import modals. Shared scaffolding provides the scrim, dialog
 * semantics (role=dialog + aria-modal + labelled title), focus trap, Esc and
 * backdrop close, and focus restoration to the opener. All dynamic content
 * flows through textContent; both modals are hosted in #modal-host.
 */

const FOCUSABLE = 'button, [href], input, select, textarea';

export interface ModalHandle {
  /** The scrim root (also the backdrop). */
  root: HTMLElement;
  card: HTMLElement;
  body: HTMLElement;
  actions: HTMLElement;
  /** Moves focus to the first visible focusable control inside the dialog. */
  focusFirst(): void;
  close(): void;
}

export interface ModalOptions {
  title: string;
  /** Optional host notification after the modal removed itself. */
  onClose?(): void;
}

/** Live modal stack — topmost modal owns Esc/Tab; shortcuts defer while non-empty. */
const openModals: symbol[] = [];
let modalIdCounter = 0;

/** True while any modal is open — shortcuts defer to the modal layer. */
export function isModalOpen(): boolean {
  return openModals.length > 0;
}

function getFocusables(card: HTMLElement): HTMLElement[] {
  // offsetParent is always null in JSDOM — check disabled, hidden, hidden ancestors, and tabIndex.
  return Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (n) =>
      !n.hasAttribute('disabled') &&
      !n.hasAttribute('hidden') &&
      n.closest('[hidden]') === null &&
      n.tabIndex >= 0,
  );
}

export function openModal(host: HTMLElement, options: ModalOptions): ModalHandle {
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const titleId = `scm-modal-title-${++modalIdCounter}`;
  const token = Symbol('scm-modal');
  const scrim = el('div', { class: 'scm-modal-scrim' });
  const card = el('div', {
    class: 'scm-modal-card',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
  });
  const title = el('h2', { class: 'scm-modal-title', attrs: { id: titleId }, children: [options.title] });
  const body = el('div', { class: 'scm-modal-body' });
  const actions = el('div', { class: 'scm-modal-actions' });
  card.append(title, body, actions);
  scrim.append(card);
  host.append(scrim);
  openModals.push(token);

  // Idempotent: Esc, backdrop, and the Close button can all race for it.
  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeydown, true);
    const idx = openModals.lastIndexOf(token);
    if (idx !== -1) openModals.splice(idx, 1);
    scrim.remove();
    previouslyFocused?.focus();
    options.onClose?.();
  }

  function focusFirst(): void {
    const first = getFocusables(card)[0];
    first?.focus();
  }

  function trapTab(event: KeyboardEvent): void {
    const focusables = getFocusables(card);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !card.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !card.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  }

  function onKeydown(event: KeyboardEvent): void {
    // Only the topmost modal owns keyboard events when modals are stacked.
    if (openModals[openModals.length - 1] !== token) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    } else if (event.key === 'Tab') {
      trapTab(event);
    }
  }
  document.addEventListener('keydown', onKeydown, true);
  scrim.addEventListener('mousedown', (event) => {
    if (event.target === scrim) close();
  });

  focusFirst();
  return { root: scrim, card, body, actions, focusFirst, close };
}

// ------------------------------------------------------------------ export

export type ExportFormat = 'json' | 'netscape' | 'header';

const EXPORT_BUILDERS: Record<ExportFormat, (cookies: ScmCookie[]) => string> = {
  json: exportJsonCookies,
  netscape: exportNetscapeCookies,
  header: exportHeaderCookies,
};

export const EXPORT_FORMAT_LABEL: Record<ExportFormat, string> = {
  json: 'JSON',
  netscape: 'Netscape',
  header: 'Header String',
};

export function exportFileName(siteDomain: string, format: ExportFormat): string {
  const host = siteDomain.replace(/[^a-zA-Z0-9.-]/g, '-') || 'site';
  const suffix = format === 'json' ? '.json' : format === 'netscape' ? '.txt' : '-headers.txt';
  return `cookies-${host}${suffix}`;
}

export interface ExportModalOptions {
  cookies: ScmCookie[];
  siteDomain: string;
  onClose(): void;
}

export function openExportModal(host: HTMLElement, options: ExportModalOptions): ModalHandle {
  const modal = openModal(host, { title: 'Export cookies', onClose: options.onClose });
  const { body, actions, close } = modal;
  let format: ExportFormat = 'json';
  let copyTimer = 0;

  const radioRow = el('div', { class: 'scm-segmented', attrs: { role: 'radiogroup', 'aria-label': 'Export format' } });
  const radios = new Map<ExportFormat, HTMLInputElement>();
  for (const key of Object.keys(EXPORT_FORMAT_LABEL) as ExportFormat[]) {
    const input = el('input', {
      class: 'scm-segment-input',
      attrs: { type: 'radio', name: 'export-format', value: key },
    });
    input.checked = key === format;
    input.addEventListener('change', () => {
      if (input.checked) {
        format = key;
        refreshPreview();
      }
    });
    radios.set(key, input);
    radioRow.append(
      el('label', { class: 'scm-segment-label', children: [input, EXPORT_FORMAT_LABEL[key]] }),
    );
  }
  body.append(radioRow);

  const preview = el('textarea', {
    class: 'scm-modal-preview scm-mono',
    attrs: { readonly: true, 'aria-label': 'Export preview' },
  });
  body.append(preview);

  const status = el('span', { class: 'scm-field-hint', children: [''] });
  function currentText(): string {
    return EXPORT_BUILDERS[format](options.cookies);
  }
  function refreshPreview(): void {
    preview.value = currentText();
  }
  refreshPreview();

  async function copyText(): Promise<void> {
    try {
      await navigator.clipboard.writeText(currentText());
      status.textContent = 'Copied';
    } catch {
      status.textContent = 'Copy unavailable';
    }
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      status.textContent = '';
    }, 1500);
  }

  function downloadText(): void {
    try {
      const blob = new Blob([currentText()], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const anchor = el('a', {
        attrs: { href: url, download: exportFileName(options.siteDomain, format) },
      });
      anchor.style.display = 'none';
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      status.textContent = 'Downloaded';
    } catch {
      status.textContent = 'Download unavailable';
    }
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      status.textContent = '';
    }, 1500);
  }

  actions.append(
    el('button', {
      class: 'scm-btn scm-btn-ghost',
      attrs: { type: 'button', 'data-modal-action': 'cancel' },
      children: ['Close'],
    }),
    el('button', {
      class: 'scm-btn scm-btn-danger-ghost',
      attrs: { type: 'button', 'data-modal-action': 'download' },
      children: ['Download'],
    }),
    el('button', {
      class: 'scm-btn scm-btn-primary',
      attrs: { type: 'button', 'data-modal-action': 'copy' },
      children: ['Copy'],
    }),
  );
  body.append(status);

  modal.card.querySelector('[data-modal-action="cancel"]')?.addEventListener('click', close);
  modal.card.querySelector('[data-modal-action="copy"]')?.addEventListener('click', () => {
    void copyText();
  });
  modal.card.querySelector('[data-modal-action="download"]')?.addEventListener('click', () => {
    downloadText();
  });
  modal.focusFirst();
  return modal;
}

// ------------------------------------------------------------------ import

export interface ImportTarget {
  draft: CookieDraft;
  /** Bare hostname this cookie will land on ('' never occurs post-assignment). */
  effectiveDomain: string;
  duplicate: boolean;
}

export interface ImportPlan {
  format: ImportFormat;
  /** Number of executable targets (pre-policy). */
  ready: number;
  duplicates: number;
  errors: ImportError[];
  warnings: string[];
  targets: ImportTarget[];
}

/**
 * Runs the parser + validation pipeline and builds the executable target
 * list. Header imports carry no domain: they are assigned to the current
 * site. Duplicate detection normalizes both sides (bare domains, default
 * store) so '.example.com' and 'example.com' compare equal.
 */
export function buildImportPlan(
  text: string,
  jar: ScmCookie[],
  siteDomain: string,
  nowMs?: number,
): ImportPlan {
  const batch: ImportBatch = importCookies(text, { ...(nowMs !== undefined ? { nowMs } : {}) });
  const normalizedSite = bareDomain(siteDomain).trim().toLowerCase();
  const jarKeys = new Set(
    jar.map((c) => `${c.storeId ?? '0'}|${bareDomain(c.domain).toLowerCase()}|${c.path}|${c.name}`),
  );
  const targets: ImportTarget[] = [];
  for (const cookie of batch.cookies) {
    const hostOnly = cookie.hostOnly || cookie.domain === '';
    const effectiveDomain =
      cookie.domain === '' ? normalizedSite : bareDomain(cookie.domain).toLowerCase();
    const key = `0|${effectiveDomain}|${cookie.path}|${cookie.name}`;
    targets.push({
      duplicate: jarKeys.has(key),
      effectiveDomain,
      draft: {
        name: cookie.name,
        value: cookie.value,
        domain: hostOnly ? '' : effectiveDomain,
        path: cookie.path,
        expirationDate: cookie.session ? null : (cookie.expirationDate ?? null),
        session: cookie.session,
        hostOnly,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite,
      },
    });
  }
  return {
    format: batch.format,
    ready: targets.length,
    duplicates: targets.filter((t) => t.duplicate).length,
    errors: batch.errors,
    warnings: batch.warnings,
    targets,
  };
}

export interface ImportExecuteResult {
  imported: number;
  skipped: number;
  failed: number;
  blocked: number;
}

export type ImportConflictPolicy = 'overwrite' | 'skip';

export interface ImportModalCallbacks {
  jar: ScmCookie[];
  siteDomain: string;
  /** Executed on the Import button; returns the summary for the snackbar. */
  execute(plan: ImportPlan, policy: ImportConflictPolicy): Promise<ImportExecuteResult>;
  onSummary(result: ImportExecuteResult): void;
  onClose(): void;
}

const MAX_VISIBLE_ERRORS = 5;

function describeError(error: ImportError, format: ImportFormat): string {
  if (format === 'netscape' && error.line !== undefined) {
    return `line ${error.line}: ${error.message}`;
  }
  return `item ${error.index}: ${error.message}`;
}

export function openImportModal(host: HTMLElement, callbacks: ImportModalCallbacks): ModalHandle {
  const modal = openModal(host, { title: 'Import cookies', onClose: callbacks.onClose });
  const { body, actions, close } = modal;
  let text = '';
  let plan: ImportPlan | null = null;
  let showAllErrors = false;
  let executing = false;

  // --- source picker
  const sourceRow = el('div', { class: 'scm-segmented', attrs: { role: 'group', 'aria-label': 'Import source' } });
  const pasteBtn = el('button', {
    class: 'scm-segment-btn scm-segment-btn-active',
    attrs: { type: 'button', 'aria-pressed': 'true', 'data-source': 'paste' },
    children: ['Paste'],
  });
  const fileBtn = el('button', {
    class: 'scm-segment-btn',
    attrs: { type: 'button', 'aria-pressed': 'false', 'data-source': 'file' },
    children: ['File'],
  });
  sourceRow.append(pasteBtn, fileBtn);
  body.append(sourceRow);

  const pastePane = el('div', { class: 'scm-import-pane' });
  const pasteArea = el('textarea', {
    class: 'scm-modal-input scm-mono',
    attrs: { 'aria-label': 'Paste cookies to import', rows: '6', spellcheck: 'false', placeholder: 'Paste JSON, a Netscape file, or a cookie-header string…' },
  });
  pastePane.append(pasteArea);

  const filePane = el('div', { class: 'scm-import-pane', attrs: { hidden: true } });
  const fileInput = el('input', {
    class: 'scm-file-input',
    attrs: { type: 'file', accept: '.json,.txt,application/json,text/plain', 'aria-label': 'Choose a cookie file' },
  });
  const fileStatus = el('span', { class: 'scm-field-hint', children: [''] });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      text = typeof reader.result === 'string' ? reader.result : '';
      fileStatus.textContent = `Loaded ${file.name} (${byteLength(text)} bytes)`;
      invalidatePlan();
    };
    reader.onerror = () => {
      text = '';
      fileStatus.textContent = 'Could not read the file.';
      invalidatePlan();
    };
    reader.readAsText(file);
  });
  filePane.append(fileInput, fileStatus);
  body.append(pastePane, filePane);

  function setSource(source: 'paste' | 'file'): void {
    pastePane.hidden = source !== 'paste';
    filePane.hidden = source !== 'file';
    pasteBtn.classList.toggle('scm-segment-btn-active', source === 'paste');
    fileBtn.classList.toggle('scm-segment-btn-active', source === 'file');
    pasteBtn.setAttribute('aria-pressed', source === 'paste' ? 'true' : 'false');
    fileBtn.setAttribute('aria-pressed', source === 'file' ? 'true' : 'false');
    invalidatePlan();
  }
  pasteBtn.addEventListener('click', () => setSource('paste'));
  fileBtn.addEventListener('click', () => setSource('file'));

  function currentText(): string {
    return pastePane.hidden ? text : pasteArea.value;
  }

  // --- conflict policy
  const policyRow = el('div', { class: 'scm-policy-row' });
  const policies = new Map<ImportConflictPolicy, HTMLInputElement>();
  for (const [key, label, hint] of [
    ['overwrite', 'Overwrite', 'Replace existing cookies with the same identity'],
    ['skip', 'Skip', 'Leave existing cookies untouched'],
  ] as const) {
    const input = el('input', {
      class: 'scm-radio-input',
      attrs: { type: 'radio', name: 'import-policy', value: key },
    });
    input.checked = key === 'overwrite';
    policies.set(key, input);
    policyRow.append(el('label', { class: 'scm-policy-label', children: [input, el('span', { children: [label] }), el('span', { class: 'scm-field-hint', children: [hint] })] }));
  }
  body.append(policyRow);

  // --- summary + preview step
  const summary = el('div', { class: 'scm-import-summary', attrs: { 'aria-live': 'polite' } });
  body.append(summary);

  const detectBtn = el('button', {
    class: 'scm-btn scm-btn-ghost',
    attrs: { type: 'button', 'data-modal-action': 'detect' },
    children: ['Detect & preview'],
  });
  const importBtn = el('button', {
    class: 'scm-btn scm-btn-primary',
    attrs: { type: 'button', 'data-modal-action': 'import', disabled: true },
    children: ['Import'],
  });
  actions.append(
    el('button', {
      class: 'scm-btn scm-btn-ghost',
      attrs: { type: 'button', 'data-modal-action': 'cancel' },
      children: ['Close'],
    }),
    detectBtn,
    importBtn,
  );

  function renderSummary(): void {
    summary.textContent = '';
    if (plan === null) return;
    if (plan.format === 'unknown') {
      summary.append(el('div', { class: 'scm-validation-warning', children: ['Could not detect the format.'] }));
    } else {
      summary.append(el('div', { class: 'scm-import-format-badge', children: [`Format: ${EXPORT_FORMAT_LABEL[plan.format]}`] }));
    }
    summary.append(
      el('div', {
        class: 'scm-import-counts',
        children: [
          `${plan.ready} cookie${plan.ready === 1 ? '' : 's'} ready · ${plan.duplicates} duplicate${plan.duplicates === 1 ? '' : 's'} · ${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}`,
        ],
      }),
    );
    for (const warning of plan.warnings) {
      summary.append(el('div', { class: 'scm-validation-warning', children: [warning] }));
    }
    const visible = showAllErrors ? plan.errors : plan.errors.slice(0, MAX_VISIBLE_ERRORS);
    for (const error of visible) {
      summary.append(el('div', { class: 'scm-import-error', children: [describeError(error, plan.format)] }));
    }
    if (plan.errors.length > MAX_VISIBLE_ERRORS) {
      const remaining = plan.errors.length - MAX_VISIBLE_ERRORS;
      summary.append(
        el('button', {
          class: 'scm-tool-btn',
          attrs: { type: 'button', 'data-modal-action': 'toggle-errors' },
          children: [showAllErrors ? 'Show fewer errors' : `+${remaining} more errors`],
        }),
      );
    }
  }

  function invalidatePlan(): void {
    if (executing) return;
    plan = null;
    showAllErrors = false;
    summary.textContent = '';
    importBtn.disabled = true;
    importBtn.textContent = 'Import';
  }

  pasteArea.addEventListener('input', () => {
    invalidatePlan();
  });

  detectBtn.addEventListener('click', () => {
    const source = currentText();
    if (source.trim() === '') {
      plan = null;
      summary.textContent = '';
      summary.append(el('div', { class: 'scm-validation-warning', children: ['Nothing to import yet.'] }));
      if (!executing) {
        importBtn.disabled = true;
        importBtn.textContent = 'Import';
      }
      return;
    }
    plan = buildImportPlan(source, callbacks.jar, callbacks.siteDomain);
    if (!executing) {
      importBtn.disabled = plan.ready === 0;
      importBtn.textContent = plan.ready === 0 ? 'Import' : `Import ${plan.ready} cookies`;
    }
    renderSummary();
  });

  summary.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target.matches('[data-modal-action="toggle-errors"]')) {
      showAllErrors = !showAllErrors;
      renderSummary();
    }
  });

  importBtn.addEventListener('click', () => {
    if (plan === null || executing || plan.ready === 0) return;
    const activePlan: ImportPlan = plan;
    const policy: ImportConflictPolicy = policies.get('skip')?.checked === true ? 'skip' : 'overwrite';
    executing = true;
    importBtn.disabled = true;
    importBtn.textContent = 'Importing…';
    void callbacks
      .execute(activePlan, policy)
      .then((result) => {
        close();
        callbacks.onSummary(result);
      })
      .catch(() => {
        executing = false;
        importBtn.disabled = false;
        importBtn.textContent = `Import ${activePlan.ready} cookies`;
        summary.append(el('div', { class: 'scm-import-error', children: ['Import failed — please try again.'] }));
      });
  });

  modal.card.querySelector('[data-modal-action="cancel"]')?.addEventListener('click', close);
  modal.focusFirst();
  return modal;
}
