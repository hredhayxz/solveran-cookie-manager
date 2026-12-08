import { describe, expect, it } from 'vitest';
import { attachShortcuts, isTypingTarget, type ShortcutHandlers } from '../../src/popup/shortcuts';

function editorFixture(): HTMLElement {
  const root = document.createElement('div');
  const form = document.createElement('form');
  form.className = 'scm-editor';
  const nameInput = document.createElement('input');
  nameInput.name = 'name';
  const valueArea = document.createElement('textarea');
  valueArea.name = 'value';
  const select = document.createElement('select');
  form.append(nameInput, valueArea, select);
  root.append(form);
  document.body.append(root);
  return root;
}

function handlers(): ShortcutHandlers & {
  calls: { focus: number; close: number; submit: number };
  modalOpen: boolean;
} {
  const calls = { focus: 0, close: 0, submit: 0 };
  let modalOpen = false;
  return {
    calls,
    get modalOpen() {
      return modalOpen;
    },
    set modalOpen(value: boolean) {
      modalOpen = value;
    },
    focusSearch: () => {
      calls.focus += 1;
    },
    isModalOpen: () => modalOpen,
    closeTopLayer: () => {
      calls.close += 1;
    },
    submitEditor: () => {
      calls.submit += 1;
    },
  };
}

function key(target: Element, key: string, options: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ctrlKey: options.ctrl === true,
    metaKey: options.meta === true,
    shiftKey: options.shift === true,
  });
  target.dispatchEvent(event);
  return event;
}

describe('isTypingTarget', () => {
  it('identifies inputs, textareas, and selects as typing targets', () => {
    expect(isTypingTarget(document.createElement('input'))).toBe(true);
    expect(isTypingTarget(document.createElement('textarea'))).toBe(true);
    expect(isTypingTarget(document.createElement('select'))).toBe(true);
    expect(isTypingTarget(document.createElement('button'))).toBe(false);
    expect(isTypingTarget(document.body)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    // contentEditable is unimplemented in JSDOM (isContentEditable is always
    // false), so the editable branch is exercised only in real browsers.
  });
});

describe('attachShortcuts', () => {
  it('focuses search on plain "/" and prevents default', () => {
    const h = handlers();
    const detach = attachShortcuts(document, h);
    const event = key(document.body, '/');
    expect(h.calls.focus).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    detach();
  });

  it('ignores "/" while typing, with modifiers, or inside a modal', () => {
    const h = handlers();
    const detach = attachShortcuts(document, h);
    const input = document.createElement('input');
    document.body.append(input);
    key(input, '/');
    key(input, '/', { meta: true });
    key(document.body, '/', { meta: true });
    key(document.body, '/', { shift: true });
    expect(h.calls.focus).toBe(0);
    h.modalOpen = true;
    key(document.body, '/');
    expect(h.calls.focus).toBe(0);
    detach();
  });

  it('closes the top layer on Escape and defers to open modals', () => {
    const h = handlers();
    const detach = attachShortcuts(document, h);
    key(document.body, 'Escape');
    expect(h.calls.close).toBe(1);
    h.modalOpen = true;
    key(document.body, 'Escape');
    expect(h.calls.close).toBe(1); // the modal owns Esc while open
    detach();
  });

  it('submits the open editor with Enter from a single-line input', () => {
    const h = handlers();
    const fixture = editorFixture();
    const detach = attachShortcuts(document, h);
    const nameInput = fixture.querySelector('input[name="name"]') as HTMLInputElement;
    const event = key(nameInput, 'Enter');
    expect(h.calls.submit).toBe(1);
    expect(event.defaultPrevented).toBe(true);
    detach();
  });

  it('does not submit from a textarea with plain Enter (newline), but does with Ctrl/Cmd+Enter', () => {
    const h = handlers();
    const fixture = editorFixture();
    const detach = attachShortcuts(document, h);
    const valueArea = fixture.querySelector('textarea') as HTMLTextAreaElement;
    const plain = key(valueArea, 'Enter');
    expect(h.calls.submit).toBe(0);
    expect(plain.defaultPrevented).toBe(false);
    key(valueArea, 'Enter', { ctrl: true });
    expect(h.calls.submit).toBe(1);
    key(valueArea, 'Enter', { meta: true });
    expect(h.calls.submit).toBe(2);
    detach();
  });

  it('does not submit from a select with plain Enter, but does with modifiers', () => {
    const h = handlers();
    const fixture = editorFixture();
    const detach = attachShortcuts(document, h);
    const select = fixture.querySelector('select') as HTMLSelectElement;
    key(select, 'Enter');
    expect(h.calls.submit).toBe(0);
    key(select, 'Enter', { meta: true });
    expect(h.calls.submit).toBe(1);
    detach();
  });

  it('ignores Enter outside the editor form and while a modal is open', () => {
    const h = handlers();
    const detach = attachShortcuts(document, h);
    const outside = document.createElement('input');
    document.body.append(outside);
    key(outside, 'Enter');
    expect(h.calls.submit).toBe(0);
    const fixture = editorFixture();
    const nameInput = fixture.querySelector('input[name="name"]') as HTMLInputElement;
    h.modalOpen = true;
    key(nameInput, 'Enter');
    expect(h.calls.submit).toBe(0);
    detach();
  });

  it('detaches cleanly', () => {
    const h = handlers();
    const detach = attachShortcuts(document, h);
    detach();
    key(document.body, '/');
    key(document.body, 'Escape');
    expect(h.calls.focus).toBe(0);
    expect(h.calls.close).toBe(0);
  });
});
