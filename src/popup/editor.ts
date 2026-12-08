import {
  applyAutoFixes,
  byteLength,
  decodeValuePreview,
  jsonValuePreview,
  validateCookieDraft,
  MAX_COOKIE_BYTES,
} from '../services/cookieService';
import type { CookieDraft, ScmCookie, ScmSameSite, TabContext } from '../services/types';
import { cookieKey } from './store';
import { el } from './dom';

/**
 * The inline Material card editor shown when a cookie row expands (or when
 * the user adds a cookie). Rendering is a pure function of the cookie +
 * callbacks; validation display recomputes live from the engine so the
 * editor and import share exactly one rule set.
 *
 * - Name is editable on creation, read-only on edit (cookie identity).
 * - The value gets JSON pretty-print / URL-decode previews + copy.
 * - SameSite=None auto-flips Secure on (the engine re-enforces at save).
 * - Host-only cookies hide the domain input (Chrome manages their domain).
 */

export interface EditorCallbacks {
  /** Active tab context; may be null in tests. Validation handles both. */
  ctx: TabContext | null;
  /** Row header clicked — toggles expansion by identity key. */
  onToggle(key: string): void;
  /** Save clicked. `key` is the row identity, or null when creating. */
  onSave(draft: CookieDraft, key: string | null): void;
  onDelete(cookie: ScmCookie): void;
  onCancel(): void;
}

const SAME_SITE_OPTIONS: ReadonlyArray<{ value: ScmSameSite; label: string }> = [
  { value: 'no_restriction', label: 'None (no_restriction)' },
  { value: 'lax', label: 'Lax' },
  { value: 'strict', label: 'Strict' },
  { value: 'unspecified', label: 'Unspecified' },
];

interface EditorForm {
  name: string;
  value: string;
  domain: string;
  path: string;
  session: boolean;
  /** datetime-local input value ('' when session). */
  expiryInput: string;
  sameSite: ScmSameSite;
  hostOnly: boolean;
  httpOnly: boolean;
  secure: boolean;
}

function formFromCookie(cookie: ScmCookie): EditorForm {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.hostOnly ? '' : cookie.domain,
    path: cookie.path,
    session: cookie.session,
    expiryInput: cookie.session || cookie.expirationDate === undefined ? '' : epochToDatetimeInput(cookie.expirationDate),
    sameSite: cookie.sameSite,
    hostOnly: cookie.hostOnly,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
  };
}

function blankForm(): EditorForm {
  return {
    name: '',
    value: '',
    domain: '',
    path: '/',
    session: true,
    expiryInput: '',
    sameSite: 'lax',
    hostOnly: true,
    httpOnly: false,
    secure: false,
  };
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Epoch seconds → 'YYYY-MM-DDTHH:mm' in the local timezone. */
export function epochToDatetimeInput(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 'YYYY-MM-DDTHH:mm' (local) → epoch seconds; NaN when unparseable. */
export function datetimeInputToEpoch(value: string): number {
  const ms = new Date(value).getTime();
  return Math.floor(ms / 1000);
}

function toDraft(form: EditorForm): CookieDraft {
  return {
    name: form.name,
    value: form.value,
    domain: form.hostOnly ? '' : form.domain,
    path: form.path,
    expirationDate: form.session || form.expiryInput === '' ? null : datetimeInputToEpoch(form.expiryInput),
    session: form.session,
    hostOnly: form.hostOnly,
    httpOnly: form.httpOnly,
    secure: form.secure,
    sameSite: form.sameSite,
  };
}

function applyFixedToForm(form: EditorForm, fixed: CookieDraft): EditorForm {
  return {
    ...form,
    domain: fixed.hostOnly ? '' : fixed.domain,
    path: fixed.path,
    session: fixed.session,
    expiryInput:
      fixed.session || fixed.expirationDate === undefined || fixed.expirationDate === null
        ? ''
        : epochToDatetimeInput(fixed.expirationDate),
    hostOnly: fixed.hostOnly,
    httpOnly: fixed.httpOnly,
    secure: fixed.secure,
    sameSite: fixed.sameSite,
  };
}

function switchField(
  labelText: string,
  checked: boolean,
  onChange: (checked: boolean) => void,
  disabled = false,
): HTMLElement {
  const input = el('input', {
    class: 'scm-switch-input',
    attrs: { type: 'checkbox' },
  });
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => onChange(input.checked));
  const label = el('label', { class: 'scm-switch' });
  if (disabled) label.setAttribute('aria-disabled', 'true');
  label.append(
    input,
    el('span', { class: 'scm-switch-track', children: [el('span', { class: 'scm-switch-thumb' })] }),
    el('span', { class: 'scm-switch-label', children: [labelText] }),
  );
  return label;
}

function fieldRow(labelText: string, control: HTMLElement, hint?: string): HTMLElement {
  const label = el('label', { class: 'scm-field' });
  label.append(el('span', { class: 'scm-field-label', children: [labelText] }));
  label.append(control);
  if (hint) label.append(el('span', { class: 'scm-field-hint', children: [hint] }));
  return label;
}

export function renderEditorCard(cookie: ScmCookie | null, callbacks: EditorCallbacks): HTMLElement {
  const isCreate = cookie === null;
  let form: EditorForm = isCreate ? blankForm() : formFromCookie(cookie);
  let previewMode: 'json' | 'decode' | null = null;

  const root = el('form', {
    class: 'scm-editor',
    attrs: { 'aria-label': isCreate ? 'New cookie' : `Edit cookie ${cookie.name}` },
  });
  const grid = el('div', { class: 'scm-editor-grid' });
  root.append(grid);

  // --- name
  const nameInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'name', autocomplete: 'off', spellcheck: 'false' },
  });
  nameInput.value = form.name;
  nameInput.disabled = !isCreate;
  nameInput.addEventListener('input', () => {
    form.name = nameInput.value;
    refreshValidation();
  });
  grid.append(fieldRow('Name', nameInput, isCreate ? undefined : 'Cookie identity — read-only on edit'));

  // --- value + tools
  const valueInput = el('textarea', {
    class: 'scm-input scm-textarea scm-mono',
    attrs: { name: 'value', rows: '3', spellcheck: 'false' },
  });
  valueInput.value = form.value;
  valueInput.addEventListener('input', () => {
    form.value = valueInput.value;
    refreshValidation();
    refreshPreview();
  });
  const previewOut = el('pre', { class: 'scm-preview', attrs: { hidden: true } });
  function refreshPreview(): void {
    if (previewMode === null) {
      previewOut.hidden = true;
      return;
    }
    previewOut.hidden = false;
    previewOut.classList.toggle('scm-preview-miss', previewOut.textContent?.startsWith('(') ?? false);
    if (previewMode === 'json') {
      previewOut.textContent = jsonValuePreview(form.value) ?? '(value is not a JSON object or array)';
    } else {
      previewOut.textContent = decodeValuePreview(form.value) ?? '(malformed percent-encoding)';
    }
  }
  const copyStatus = el('span', { class: 'scm-field-hint', children: [''] });
  async function copyValue(): Promise<void> {
    try {
      await navigator.clipboard.writeText(form.value);
      copyStatus.textContent = 'Copied';
    } catch {
      copyStatus.textContent = 'Copy unavailable';
    }
    window.setTimeout(() => {
      copyStatus.textContent = '';
    }, 1500);
  }
  const valueTools = el('div', {
    class: 'scm-value-tools',
    children: [
      el('button', {
        class: 'scm-tool-btn',
        attrs: { type: 'button' },
        children: ['JSON'],
      }),
      el('button', {
        class: 'scm-tool-btn',
        attrs: { type: 'button' },
        children: ['Decode'],
      }),
      el('button', {
        class: 'scm-tool-btn',
        attrs: { type: 'button' },
        children: ['Copy'],
      }),
      copyStatus,
    ],
  });
  const [jsonBtn, decodeBtn, copyBtn] = Array.from(valueTools.querySelectorAll('button'));
  jsonBtn?.addEventListener('click', () => {
    previewMode = previewMode === 'json' ? null : 'json';
    refreshPreview();
  });
  decodeBtn?.addEventListener('click', () => {
    previewMode = previewMode === 'decode' ? null : 'decode';
    refreshPreview();
  });
  copyBtn?.addEventListener('click', () => {
    void copyValue();
  });
  const valueField = fieldRow('Value', valueInput);
  valueField.append(valueTools, previewOut);
  grid.append(valueField);

  // --- domain + path
  const domainInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'domain', autocomplete: 'off', spellcheck: 'false' },
  });
  domainInput.value = form.domain;
  domainInput.addEventListener('input', () => {
    form.domain = domainInput.value;
    refreshValidation();
  });
  grid.append(fieldRow('Domain', domainInput, 'Blank = current site (host-only)'));

  const pathInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'path', autocomplete: 'off', spellcheck: 'false' },
  });
  pathInput.value = form.path;
  pathInput.addEventListener('input', () => {
    form.path = pathInput.value;
    refreshValidation();
  });
  grid.append(fieldRow('Path', pathInput));

  // --- expiration + session switch
  const expiryInput = el('input', {
    class: 'scm-input',
    attrs: { type: 'datetime-local', name: 'expiration' },
  });
  expiryInput.value = form.expiryInput;
  expiryInput.addEventListener('change', () => {
    form.expiryInput = expiryInput.value;
    refreshValidation();
  });
  const expiryRow = el('div', {
    class: 'scm-expiry-row',
    children: [expiryInput, switchField('Session cookie', form.session, (checked) => {
      form.session = checked;
      expiryInput.disabled = checked;
      if (checked) {
        expiryInput.value = '';
        form.expiryInput = '';
      }
      refreshValidation();
    })],
  });
  grid.append(fieldRow('Expiration', expiryRow, 'Local timezone'));

  // --- sameSite
  const sameSiteSelect = el('select', { class: 'scm-input scm-select', attrs: { name: 'sameSite' } });
  for (const option of SAME_SITE_OPTIONS) {
    const opt = el('option', { attrs: { value: option.value }, children: [option.label] });
    if (option.value === form.sameSite) opt.selected = true;
    sameSiteSelect.append(opt);
  }
  sameSiteSelect.addEventListener('change', () => {
    form.sameSite = sameSiteSelect.value as ScmSameSite;
    // SameSite=None requires Secure — flip the switch visibly (the engine
    // re-enforces this at save time either way).
    if (form.sameSite === 'no_restriction' && !form.secure) {
      form.secure = true;
      secureSwitchInput.checked = true;
    }
    refreshValidation();
  });
  grid.append(fieldRow('SameSite', sameSiteSelect));

  // --- flags
  let secureSwitchInput: HTMLInputElement;
  const flagsRow = el('div', { class: 'scm-flags-row' });
  const hostOnlySwitch = switchField('Host only', form.hostOnly, (checked) => {
    form.hostOnly = checked;
    domainInput.disabled = checked;
    refreshValidation();
  });
  const httpOnlySwitch = switchField('HttpOnly', form.httpOnly, (checked) => {
    form.httpOnly = checked;
    refreshValidation();
  });
  const secureSwitch = switchField('Secure', form.secure, (checked) => {
    form.secure = checked;
    refreshValidation();
  });
  secureSwitchInput = secureSwitch.querySelector('input') as HTMLInputElement;
  flagsRow.append(hostOnlySwitch, httpOnlySwitch, secureSwitch);
  grid.append(flagsRow);

  // --- validation display
  const validation = el('div', { class: 'scm-validation', attrs: { 'aria-live': 'polite' } });
  root.append(validation);

  function refreshValidation(): void {
    validation.textContent = '';
    const ctx: TabContext = callbacks.ctx ?? {
      kind: 'restricted',
      url: '',
      scheme: '',
      reason: 'No active tab',
    };
    const result = validateCookieDraft(toDraft(form), ctx);
    const bytes = byteLength(form.name) + byteLength(form.value);

    if (result.ok && result.warnings.length === 0 && bytes <= MAX_COOKIE_BYTES) {
      validation.append(el('span', { class: 'scm-validation-ok', children: ['Valid cookie'] }));
    }
    for (const error of result.errors) {
      validation.append(el('div', { class: 'scm-validation-error', children: [error] }));
    }
    for (const warning of result.warnings) {
      validation.append(el('div', { class: 'scm-validation-warning', children: [warning] }));
    }
    if (result.autoFixes.length > 0) {
      const fixRow = el('div', { class: 'scm-autofix-row' });
      for (const fix of result.autoFixes) {
        const chip = el('button', {
          class: 'scm-autofix-chip',
          attrs: { type: 'button' },
          children: [`Fix: ${fix}`],
        });
        chip.addEventListener('click', () => {
          const applied = applyAutoFixes(toDraft(form));
          form = applyFixedToForm(form, applied.draft);
          syncFormControls();
          refreshValidation();
        });
        fixRow.append(chip);
      }
      validation.append(fixRow);
    }
  }

  /** Writes the current form state back into the input controls. */
  function syncFormControls(): void {
    nameInput.value = form.name;
    valueInput.value = form.value;
    domainInput.value = form.domain;
    domainInput.disabled = form.hostOnly;
    pathInput.value = form.path;
    expiryInput.value = form.expiryInput;
    expiryInput.disabled = form.session;
    for (const opt of Array.from(sameSiteSelect.options)) {
      opt.selected = opt.value === form.sameSite;
    }
    for (const sw of Array.from(flagsRow.querySelectorAll('input'))) {
      const label = sw.closest('label')?.textContent ?? '';
      if (label.startsWith('Host only')) sw.checked = form.hostOnly;
      if (label.startsWith('HttpOnly')) sw.checked = form.httpOnly;
      if (label.startsWith('Secure')) sw.checked = form.secure;
    }
  }

  refreshValidation();

  // --- actions
  const actions = el('div', { class: 'scm-editor-actions' });
  const saveBtn = el('button', {
    class: 'scm-btn scm-btn-primary',
    attrs: { type: 'submit' },
    children: [isCreate ? 'Add cookie' : 'Save'],
  });
  actions.append(saveBtn);
  if (!isCreate && cookie !== null) {
    const deleteBtn = el('button', {
      class: 'scm-btn scm-btn-danger',
      attrs: { type: 'button' },
      children: ['Delete'],
    });
    deleteBtn.addEventListener('click', () => {
      callbacks.onDelete(cookie);
    });
    actions.append(deleteBtn);
  }
  const cancelBtn = el('button', {
    class: 'scm-btn scm-btn-ghost',
    attrs: { type: 'button' },
    children: ['Cancel'],
  });
  cancelBtn.addEventListener('click', () => {
    callbacks.onCancel();
  });
  actions.append(cancelBtn);
  root.append(actions);

  root.addEventListener('submit', (event) => {
    event.preventDefault();
    callbacks.onSave(toDraft(form), isCreate ? null : cookieKey(cookie));
  });

  return root;
}
