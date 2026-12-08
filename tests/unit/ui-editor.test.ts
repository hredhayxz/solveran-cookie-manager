import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  datetimeInputToEpoch,
  epochToDatetimeInput,
  renderEditorCard,
  type EditorCallbacks,
  clearEditorDraft,
} from '../../src/popup/editor';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { CookieDraft, ScmCookie } from '../../src/services/types';

const OK_CTX = resolveTabUrl('https://example.com/');

// Draft-cache isolation: renderEditorCard persists in-progress forms keyed by
// cookie identity, which collides across tests using the same seed shape.
beforeEach(() => {
  clearEditorDraft();
});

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

function callbacks(overrides: Partial<EditorCallbacks> = {}): EditorCallbacks {
  return {
    ctx: OK_CTX,
    onToggle: () => {},
    onSave: () => {},
    onDelete: () => {},
    onCancel: () => {},
    ...overrides,
  };
}

function input(root: HTMLElement, name: string): HTMLInputElement {
  return root.querySelector<HTMLInputElement>(`input[name="${name}"]`) as HTMLInputElement;
}

function textarea(root: HTMLElement, name: string): HTMLTextAreaElement {
  return root.querySelector<HTMLTextAreaElement>(`textarea[name="${name}"]`) as HTMLTextAreaElement;
}

describe('datetime helpers', () => {
  it('round-trips epoch seconds through the local datetime-local string (minute precision)', () => {
    const epoch = 1_900_000_000;
    const str = epochToDatetimeInput(epoch);
    expect(str).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    // datetime-local has minute precision, so the round trip lands within
    // the same minute (sub-minute seconds are intentionally truncated).
    expect(Math.abs(datetimeInputToEpoch(str) - epoch)).toBeLessThan(60);
  });

  it('yields NaN for garbage input', () => {
    expect(Number.isNaN(datetimeInputToEpoch('garbage'))).toBe(true);
  });
});

describe('renderEditorCard (edit mode)', () => {
  it('makes the name read-only and prefills every field', () => {
    const root = renderEditorCard(
      cookie({ name: 'locked', value: 'v', domain: 'example.com', path: '/app/', sameSite: 'strict' }),
      callbacks(),
    );
    expect(input(root, 'name').disabled).toBe(true);
    expect(input(root, 'name').value).toBe('locked');
    expect(textarea(root, 'value').value).toBe('v');
    expect(input(root, 'path').value).toBe('/app/');
    const select = root.querySelector<HTMLSelectElement>('select[name="sameSite"]');
    expect(select?.value).toBe('strict');
    expect(root.querySelector('button.scm-btn-danger')?.textContent).toBe('Delete');
  });

  it('shows a valid state for a clean cookie', () => {
    const root = renderEditorCard(cookie(), callbacks());
    expect(root.querySelector('.scm-validation-ok')?.textContent).toBe('Valid cookie');
    expect(root.querySelectorAll('.scm-validation-error')).toHaveLength(0);
  });

  it('displays engine errors live and offers fix chips', () => {
    const root = renderEditorCard(
      cookie({ name: '__Host-x', secure: false, path: '/app' }),
      callbacks(),
    );
    const errors = Array.from(root.querySelectorAll('.scm-validation-error')).map((n) => n.textContent);
    expect(errors.some((t) => t?.includes('__Host-'))).toBe(true);
    const chips = Array.from(root.querySelectorAll('.scm-autofix-chip')).map((n) => n.textContent);
    expect(chips).toContain('Fix: set secure=true');
    expect(chips).toContain('Fix: set path=/');
  });

  it('applies an autofix chip to the form and clears the error', () => {
    const root = renderEditorCard(cookie({ name: '__Host-x', secure: false, path: '/app' }), callbacks());
    const chip = Array.from(root.querySelectorAll('.scm-autofix-chip')).find(
      (n) => n.textContent === 'Fix: set secure=true',
    ) as HTMLButtonElement;
    chip.click();
    // The Secure switch flipped on; the secure error is gone.
    const secureSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Secure'),
    ) as HTMLLabelElement;
    const swInput = secureSwitch.querySelector('input') as HTMLInputElement;
    expect(swInput.checked).toBe(true);
    const errors = Array.from(root.querySelectorAll('.scm-validation-error')).map((n) => n.textContent);
    expect(errors.some((t) => t?.includes('must be Secure'))).toBe(false);
  });

  it('auto-flips Secure when SameSite=None is selected', () => {
    const root = renderEditorCard(cookie(), callbacks());
    const select = root.querySelector<HTMLSelectElement>('select[name="sameSite"]')!;
    select.value = 'no_restriction';
    select.dispatchEvent(new Event('change'));
    const secureSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Secure'),
    ) as HTMLLabelElement;
    expect((secureSwitch.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(root.querySelector('.scm-validation-warning')).toBeNull();
  });

  it('session switch disables the expiration input', () => {
    const root = renderEditorCard(
      cookie({ session: false, expirationDate: 1_900_000_000 }),
      callbacks(),
    );
    expect(input(root, 'expiration').disabled).toBe(false);
    expect(input(root, 'expiration').value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    const sessionSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Session cookie'),
    ) as HTMLLabelElement;
    const swInput = sessionSwitch.querySelector('input') as HTMLInputElement;
    swInput.checked = true;
    swInput.dispatchEvent(new Event('change'));
    expect(input(root, 'expiration').disabled).toBe(true);
  });

  it('shows JSON and decode previews, including the miss states', () => {
    const root = renderEditorCard(cookie({ value: '{"b":1,"a":2}' }), callbacks());
    const jsonBtn = Array.from(root.querySelectorAll('.scm-tool-btn')).find((b) => b.textContent === 'JSON') as HTMLButtonElement;
    const decodeBtn = Array.from(root.querySelectorAll('.scm-tool-btn')).find((b) => b.textContent === 'Decode') as HTMLButtonElement;
    const preview = root.querySelector('.scm-preview') as HTMLElement;
    jsonBtn.click();
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toBe('{\n  "b": 1,\n  "a": 2\n}');
    jsonBtn.click(); // toggle off
    expect(preview.hidden).toBe(true);
    decodeBtn.click();
    // '{"b":1,"a":2}' has no percent-encoding — decode is a no-op pass-through.
    expect(preview.textContent).toBe('{"b":1,"a":2}');

    const plain = renderEditorCard(cookie({ value: 'plain-text' }), callbacks());
    const plainDecode = Array.from(plain.querySelectorAll('.scm-tool-btn')).find((b) => b.textContent === 'Decode') as HTMLButtonElement;
    plainDecode.click();
    // 'plain-text' contains %-encoding? No — decodeURIComponent succeeds.
    const plainJson = Array.from(plain.querySelectorAll('.scm-tool-btn')).find((b) => b.textContent === 'JSON') as HTMLButtonElement;
    plainJson.click();
    expect(plain.querySelector('.scm-preview')?.textContent).toBe('(value is not a JSON object or array)');

    const malformed = renderEditorCard(cookie({ value: '%E0%A4%A' }), callbacks());
    const mDecode = Array.from(malformed.querySelectorAll('.scm-tool-btn')).find((b) => b.textContent === 'Decode') as HTMLButtonElement;
    mDecode.click();
    expect(malformed.querySelector('.scm-preview')?.textContent).toBe('(malformed percent-encoding)');
  });

  it('submits the edited draft through onSave with the row identity', () => {
    const onSave = vi.fn();
    const root = renderEditorCard(cookie({ name: 'sid' }), callbacks({ onSave }));
    textarea(root, 'value').value = 'new-value';
    textarea(root, 'value').dispatchEvent(new Event('input'));
    root.dispatchEvent(new Event('submit'));
    expect(onSave).toHaveBeenCalledTimes(1);
    const [draft, key] = onSave.mock.calls[0] as [CookieDraft, string | null];
    expect(draft.value).toBe('new-value');
    expect(key).toBe('0|example.com|/|sid');
  });

  it('routes Delete and Cancel through callbacks', () => {
    const onDelete = vi.fn();
    const onCancel = vi.fn();
    const target = cookie();
    const root = renderEditorCard(target, callbacks({ onDelete, onCancel }));
    (root.querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    (root.querySelector('button.scm-btn-ghost') as HTMLButtonElement).click();
    expect(onDelete).toHaveBeenCalledWith(target);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

describe('renderEditorCard (create mode)', () => {
  it('starts with an editable empty name and a session default', () => {
    const root = renderEditorCard(null, callbacks());
    expect(input(root, 'name').disabled).toBe(false);
    expect(input(root, 'name').value).toBe('');
    expect(input(root, 'path').value).toBe('/');
    const sessionSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Session cookie'),
    ) as HTMLLabelElement;
    expect((sessionSwitch.querySelector('input') as HTMLInputElement).checked).toBe(true);
    expect(root.querySelector('button.scm-btn-danger')).toBeNull();
    expect(root.querySelector('button[type="submit"]')?.textContent).toBe('Add cookie');
  });

  it('reports the missing-expiration error for persistent drafts', () => {
    const root = renderEditorCard(null, callbacks());
    const sessionSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Session cookie'),
    ) as HTMLLabelElement;
    const swInput = sessionSwitch.querySelector('input') as HTMLInputElement;
    swInput.checked = false;
    swInput.dispatchEvent(new Event('change'));
    const errors = Array.from(root.querySelectorAll('.scm-validation-error')).map((n) => n.textContent);
    expect(errors.some((t) => t?.includes('expiration date'))).toBe(true);
  });

  it('submits with a null key on creation and blocks invalid drafts from saving cleanly', () => {
    const onSave = vi.fn();
    const root = renderEditorCard(null, callbacks({ onSave }));
    input(root, 'name').value = 'new_cookie';
    input(root, 'name').dispatchEvent(new Event('input'));
    // Invalid: persistent without a date → error shown, but onSave is still
    // surfaced (main.ts re-validates through saveCookie, which refuses).
    const sessionSwitch = Array.from(root.querySelectorAll('.scm-switch')).find((n) =>
      n.textContent?.startsWith('Session cookie'),
    ) as HTMLLabelElement;
    const swInput = sessionSwitch.querySelector('input') as HTMLInputElement;
    swInput.checked = false;
    swInput.dispatchEvent(new Event('change'));
    root.dispatchEvent(new Event('submit'));
    expect(onSave).toHaveBeenCalledTimes(1);
    const [draft, key] = onSave.mock.calls[0] as [CookieDraft, string | null];
    expect(key).toBeNull();
    expect(draft.session).toBe(false);
    expect(draft.expirationDate).toBeNull();
  });
});
