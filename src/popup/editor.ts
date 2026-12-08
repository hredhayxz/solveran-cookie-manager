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
 * - Host-only cookies disable the domain input (Chrome manages their domain).
 *
 * In-progress drafts survive re-renders: every keystroke lands in a
 * module-level cache keyed by the row identity (or 'creating'), and
 * renderEditorCard rehydrates from it. main.ts clears entries via
 * clearEditorDraft() when a draft is committed, cancelled, or invalidated.
 *
 * Field markup follows the WHATWG label content model: caption labels use
 * label[for] pointing at the control's id, and tools/switches never nest
 * inside a caption label.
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

export interface EditorForm {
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

const CREATE_DRAFT_KEY = 'creating';
const draftCache = new Map<string, EditorForm>();

/** Drops cached in-progress drafts (one key, or all). */
export function clearEditorDraft(key?: string): void {
  if (key === undefined) {
    draftCache.clear();
  } else {
    draftCache.delete(key);
  }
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

/** Epoch seconds → 'YYYY-MM-DDTHH:mm' in the local timezone (minute precision). */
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

let uidCounter = 0;

function switchField(
  labelText: string,
  flag: 'hostOnly' | 'httpOnly' | 'secure' | 'session',
  checked: boolean,
  onChange: (checked: boolean) => void,
  disabled = false,
): HTMLElement {
  const input = el('input', {
    class: 'scm-switch-input',
    attrs: { type: 'checkbox', 'data-flag': flag },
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

/**
 * Caption + control + hint as siblings (WHATWG label content model: caption
 * labels use label[for], never wrapping labelable descendants).
 */
function fieldRow(
  labelText: string,
  controlId: string,
  control: HTMLElement,
  hint?: string,
): HTMLElement {
  const row = el('div', { class: 'scm-field' });
  row.append(el('label', { class: 'scm-field-label', attrs: { for: controlId }, children: [labelText] }));
  row.append(control);
  if (hint) row.append(el('span', { class: 'scm-field-hint', children: [hint] }));
  return row;
}

export function renderEditorCard(cookie: ScmCookie | null, callbacks: EditorCallbacks): HTMLElement {
  const isCreate = cookie === null;
  const cacheKey = isCreate ? CREATE_DRAFT_KEY : cookieKey(cookie);
  let form: EditorForm = draftCache.get(cacheKey) ?? (isCreate ? blankForm() : formFromCookie(cookie));
  let previewMode: 'json' | 'decode' | null = null;
  let copyTimer = 0;

  const saveDraft = (): void => {
    draftCache.set(cacheKey, { ...form });
  };

  const root = el('form', {
    class: 'scm-editor',
    attrs: { 'aria-label': isCreate ? 'New cookie' : `Edit cookie ${cookie.name}` },
  });
  const grid = el('div', { class: 'scm-editor-grid' });
  root.append(grid);

  // --- name
  const nameId = `scm-field-${++uidCounter}`;
  const nameInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'name', id: nameId, autocomplete: 'off', spellcheck: 'false' },
  });
  nameInput.value = form.name;
  nameInput.disabled = !isCreate;
  nameInput.addEventListener('input', () => {
    form.name = nameInput.value;
    saveDraft();
    refreshValidation();
  });
  grid.append(fieldRow('Name', nameId, nameInput, isCreate ? undefined : 'Cookie identity — read-only on edit'));

  // --- value + tools (tools and preview are siblings of the caption label)
  const valueId = `scm-field-${++uidCounter}`;
  const valueInput = el('textarea', {
    class: 'scm-input scm-textarea scm-mono',
    attrs: { name: 'value', id: valueId, rows: '3', spellcheck: 'false' },
  });
  valueInput.value = form.value;
  valueInput.addEventListener('input', () => {
    form.value = valueInput.value;
    saveDraft();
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
    // Compute the text first, then style from the fresh string (a stale
    // read used to lag the miss styling one refresh behind).
    const text =
      previewMode === 'json'
        ? (jsonValuePreview(form.value) ?? '(value is not a JSON object or array)')
        : (decodeValuePreview(form.value) ?? '(malformed percent-encoding)');
    previewOut.textContent = text;
    previewOut.classList.toggle('scm-preview-miss', text.startsWith('('));
  }
  const copyStatus = el('span', { class: 'scm-field-hint', children: [''] });
  async function copyValue(): Promise<void> {
    try {
      await navigator.clipboard.writeText(form.value);
      copyStatus.textContent = 'Copied';
    } catch {
      copyStatus.textContent = 'Copy unavailable';
    }
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copyStatus.textContent = '';
    }, 1500);
  }
  const valueTools = el('div', {
    class: 'scm-value-tools',
    children: [
      el('button', { class: 'scm-tool-btn', attrs: { type: 'button', 'data-tool': 'json' }, children: ['JSON'] }),
      el('button', { class: 'scm-tool-btn', attrs: { type: 'button', 'data-tool': 'decode' }, children: ['Decode'] }),
      el('button', { class: 'scm-tool-btn', attrs: { type: 'button', 'data-tool': 'copy' }, children: ['Copy'] }),
      copyStatus,
    ],
  });
  valueTools.querySelector<HTMLButtonElement>('[data-tool="json"]')?.addEventListener('click', () => {
    previewMode = previewMode === 'json' ? null : 'json';
    refreshPreview();
  });
  valueTools.querySelector<HTMLButtonElement>('[data-tool="decode"]')?.addEventListener('click', () => {
    previewMode = previewMode === 'decode' ? null : 'decode';
    refreshPreview();
  });
  valueTools.querySelector<HTMLButtonElement>('[data-tool="copy"]')?.addEventListener('click', () => {
    void copyValue();
  });
  const valueField = fieldRow('Value', valueId, valueInput);
  valueField.append(valueTools, previewOut);
  grid.append(valueField);

  // --- domain + path
  const domainId = `scm-field-${++uidCounter}`;
  const domainInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'domain', id: domainId, autocomplete: 'off', spellcheck: 'false' },
  });
  domainInput.value = form.domain;
  // Host-only cookies are Chrome-managed: the domain field is inert whenever
  // the switch is on (at render time, not only on flips).
  domainInput.disabled = form.hostOnly;
  domainInput.addEventListener('input', () => {
    form.domain = domainInput.value;
    saveDraft();
    refreshValidation();
  });
  grid.append(fieldRow('Domain', domainId, domainInput, 'Blank = current site (host-only)'));

  const pathId = `scm-field-${++uidCounter}`;
  const pathInput = el('input', {
    class: 'scm-input scm-mono',
    attrs: { type: 'text', name: 'path', id: pathId, autocomplete: 'off', spellcheck: 'false' },
  });
  pathInput.value = form.path;
  pathInput.addEventListener('input', () => {
    form.path = pathInput.value;
    saveDraft();
    refreshValidation();
  });
  grid.append(fieldRow('Path', pathId, pathInput));

  // --- expiration + session switch (switch lives OUTSIDE the caption label)
  const expiryId = `scm-field-${++uidCounter}`;
  const expiryInput = el('input', {
    class: 'scm-input',
    attrs: { type: 'datetime-local', name: 'expiration', id: expiryId },
  });
  expiryInput.value = form.expiryInput;
  expiryInput.disabled = form.session;
  expiryInput.addEventListener('change', () => {
    form.expiryInput = expiryInput.value;
    saveDraft();
    refreshValidation();
  });
  const sessionSwitch = switchField('Session cookie', 'session', form.session, (checked) => {
    form.session = checked;
    expiryInput.disabled = checked;
    if (checked) {
      expiryInput.value = '';
      form.expiryInput = '';
    }
    saveDraft();
    refreshValidation();
  });
  const expiryRow = el('div', { class: 'scm-expiry-row', children: [expiryInput, sessionSwitch] });
  grid.append(fieldRow('Expiration', expiryId, expiryRow, 'Local timezone'));

  // --- sameSite
  const sameSiteId = `scm-field-${++uidCounter}`;
  const sameSiteSelect = el('select', { class: 'scm-input scm-select', attrs: { name: 'sameSite', id: sameSiteId } });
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
    saveDraft();
    refreshValidation();
  });
  grid.append(fieldRow('SameSite', sameSiteId, sameSiteSelect));

  // --- flags
  let secureSwitchInput: HTMLInputElement;
  const flagsRow = el('div', { class: 'scm-flags-row' });
  const hostOnlySwitch = switchField('Host only', 'hostOnly', form.hostOnly, (checked) => {
    form.hostOnly = checked;
    domainInput.disabled = checked;
    saveDraft();
    refreshValidation();
  });
  const httpOnlySwitch = switchField('HttpOnly', 'httpOnly', form.httpOnly, (checked) => {
    form.httpOnly = checked;
    saveDraft();
    refreshValidation();
  });
  const secureSwitch = switchField('Secure', 'secure', form.secure, (checked) => {
    form.secure = checked;
    saveDraft();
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

    // Local editor hint: unchecking Host only with a blank domain silently
    // saves a host-only cookie — explain the snap-back before it happens.
    if (!form.hostOnly && form.domain.trim() === '') {
      validation.append(
        el('div', {
          class: 'scm-validation-warning',
          children: ['Blank domain saves a host-only cookie for the current site.'],
        }),
      );
    }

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
          saveDraft();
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
    const byFlag = (flag: string): HTMLInputElement | null =>
      flagsRow.querySelector<HTMLInputElement>(`input[data-flag="${flag}"]`);
    const hostOnlyInput = byFlag('hostOnly');
    const httpOnlyInput = byFlag('httpOnly');
    const secureInput = byFlag('secure');
    if (hostOnlyInput) hostOnlyInput.checked = form.hostOnly;
    if (httpOnlyInput) httpOnlyInput.checked = form.httpOnly;
    if (secureInput) secureInput.checked = form.secure;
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
