/**
 * Keyboard shortcuts for the popup (milestone-5 spec):
 *  - `/`            focus the search box (not while typing, not in a modal)
 *  - `Esc`          close the topmost layer (modal → editor → create drawer)
 *  - `Enter`        submit the open editor from a single-line field
 *  - `Cmd/Ctrl+Enter` submit the open editor from anywhere in it (including
 *                     the value textarea, where plain Enter inserts newlines)
 *
 * Modals own their Esc/Tab handling; the manager defers to them.
 */

export interface ShortcutHandlers {
  focusSearch(): void;
  /** Whether a modal layer is open — the manager stays inert except for Esc. */
  isModalOpen(): boolean;
  /** Closes the topmost layer; a no-op while a modal handles its own Esc. */
  closeTopLayer(): void;
  /** Submits the open editor form (requestSubmit — validation still runs). */
  submitEditor(): void;
}

/** True when the keystroke target consumes character input. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable === true
  );
}

export function attachShortcuts(root: Document, handlers: ShortcutHandlers): () => void {
  function onKeydown(event: KeyboardEvent): void {
    const meta = event.ctrlKey || event.metaKey;

    if (event.key === '/' && !meta && !event.altKey && !event.shiftKey) {
      if (handlers.isModalOpen() || isTypingTarget(event.target)) return;
      event.preventDefault();
      handlers.focusSearch();
      return;
    }

    if (event.key === 'Escape') {
      // Modals handle their own Esc (registered later, capture-phase too) —
      // defer to them and do not close underlying layers in the same press.
      if (handlers.isModalOpen()) return;
      event.preventDefault();
      handlers.closeTopLayer();
      return;
    }

    if (event.key === 'Enter') {
      if (handlers.isModalOpen()) return;
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const form = target.closest('form.scm-editor') as HTMLFormElement | null;
      if (form === null) return;
      if (target instanceof HTMLTextAreaElement && !meta) return; // newline in the value
      if (target instanceof HTMLSelectElement && !meta) return; // select keyboard navigation
      if ((target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement) && !meta) {
        return; // let buttons/links (e.g. Cancel, Copy, Pretty) handle Enter natively
      }
      event.preventDefault();
      handlers.submitEditor();
    }
  }

  root.addEventListener('keydown', onKeydown);
  return () => root.removeEventListener('keydown', onKeydown);
}
