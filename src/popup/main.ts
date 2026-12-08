import '@/styles/popup.css';
import {
  deleteAllForDomain,
  deleteCookie,
  listCookiesForTab,
  saveCookie,
  UndoBuffer,
  UNDO_TTL_MS,
} from '@/services/cookieService';
import { getActiveTabContext } from '@/services/tabContext';
import type { CookieDraft, ScmCookie, ServiceResult } from '@/services/types';
import {
  BRAND_ICON_SVG,
  EMPTY_COOKIES_SVG,
  RESTRICTED_PAGE_SVG,
  THEME_DARK_SVG,
  THEME_LIGHT_SVG,
  THEME_SYSTEM_SVG,
  el,
  svgNode,
} from './dom';
import { renderCookieList } from './list';
import { clearEditorDraft } from './editor';
import { cookieKey, filterCookies, Store } from './store';
import { ThemeManager, type ThemeMode } from './theme';
import type { EditorCallbacks } from './editor';

/**
 * Popup boot: wires the static skeleton (popup.html) to the engine. The
 * popup re-renders from the Store on every change; all dynamic content goes
 * through textContent so cookie values can never inject markup. Clear-All
 * undo runs through the engine's UndoBuffer (5-second single-slot TTL); a
 * no-op wipe never clobbers an armed undo slot.
 */

const MODE_ORDER: readonly ThemeMode[] = ['system', 'light', 'dark'];
const MODE_LABEL: Record<ThemeMode, string> = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};
const MODE_ICON: Record<ThemeMode, string> = {
  system: THEME_SYSTEM_SVG,
  light: THEME_LIGHT_SVG,
  dark: THEME_DARK_SVG,
};

interface PopupElements {
  app: HTMLElement;
  domainChip: HTMLElement;
  countPill: HTMLElement;
  searchInput: HTMLInputElement;
  themeSwitcher: HTMLElement;
  mainContent: HTMLElement;
  cookieList: HTMLElement;
  emptyState: HTMLElement;
  actionbar: HTMLElement;
  snackbar: HTMLElement;
}

function grabElements(): PopupElements {
  const missing = (node: Element | null): node is null => node === null;
  const app = document.querySelector<HTMLElement>('#app');
  const domainChip = document.querySelector<HTMLElement>('#domain-chip');
  const countPill = document.querySelector<HTMLElement>('#count-pill');
  const searchInput = document.querySelector<HTMLInputElement>('#search-input');
  const themeSwitcher = document.querySelector<HTMLElement>('#theme-switcher');
  const mainContent = document.querySelector<HTMLElement>('#main-content');
  const cookieList = document.querySelector<HTMLElement>('#cookie-list');
  const emptyState = document.querySelector<HTMLElement>('#empty-state');
  const actionbar = document.querySelector<HTMLElement>('#actionbar');
  const snackbar = document.querySelector<HTMLElement>('#snackbar');
  if (
    missing(app) ||
    missing(domainChip) ||
    missing(countPill) ||
    missing(searchInput) ||
    missing(themeSwitcher) ||
    missing(mainContent) ||
    missing(cookieList) ||
    missing(emptyState) ||
    missing(actionbar) ||
    missing(snackbar)
  ) {
    throw new Error('Popup skeleton is missing required elements — check popup.html');
  }
  return { app, domainChip, countPill, searchInput, themeSwitcher, mainContent, cookieList, emptyState, actionbar, snackbar };
}

interface PopupController {
  dom: PopupElements;
  store: Store;
  undoBuffer: UndoBuffer;
}

let snackbarTimer = 0;
let armedUndo: (() => Promise<void>) | null = null;

function hideSnackbar(controller: PopupController): void {
  window.clearTimeout(snackbarTimer);
  armedUndo = null;
  controller.dom.snackbar.classList.remove('scm-snackbar-visible');
}

function renderSnackbar(
  controller: PopupController,
  message: string,
  undoHandler: (() => Promise<void>) | null,
): void {
  const { dom } = controller;
  window.clearTimeout(snackbarTimer);
  dom.snackbar.textContent = '';
  dom.snackbar.append(el('span', { class: 'scm-snackbar-text', children: [message] }));
  if (undoHandler !== null) {
    const undoBtn = el('button', {
      class: 'scm-snackbar-action',
      attrs: { type: 'button' },
      children: ['Undo'],
    });
    undoBtn.addEventListener('click', () => {
      const handler = armedUndo;
      armedUndo = null;
      hideSnackbar(controller);
      if (handler) void handler();
    });
    dom.snackbar.append(undoBtn);
  }
  armedUndo = undoHandler;
  dom.snackbar.classList.add('scm-snackbar-visible');
  snackbarTimer = window.setTimeout(() => {
    armedUndo = null;
    dom.snackbar.classList.remove('scm-snackbar-visible');
  }, UNDO_TTL_MS);
}

/** Plain message. Keeps the Undo button when an undo slot is still armed. */
function showSnackbar(controller: PopupController, message: string): void {
  renderSnackbar(controller, message, armedUndo);
}

/** Snackbar with an Undo action; the window closes with the snackbar. */
function showUndoSnackbar(
  controller: PopupController,
  message: string,
  performUndo: () => Promise<ServiceResult<{ restored: number }>>,
): void {
  renderSnackbar(controller, message, async () => {
    const undone = await performUndo();
    if (undone.success) {
      await refreshCookies(controller);
      showSnackbar(
        controller,
        `Restored ${undone.data.restored} cookie${undone.data.restored === 1 ? '' : 's'}`,
      );
    } else {
      // Expired or empty slot — say so instead of silently no-oping.
      showSnackbar(controller, undone.error);
    }
  });
}

async function refreshCookies(controller: PopupController): Promise<void> {
  const { store } = controller;
  const ctx = store.get().ctx;
  if (ctx === null || ctx.kind === 'restricted') {
    store.set({ cookies: [] });
    return;
  }
  const result = await listCookiesForTab(ctx);
  if (!result.success) {
    // A broken cookies API must not masquerade as an empty jar.
    store.set({ cookies: [], expandedKey: '' });
    showSnackbar(controller, result.error);
    return;
  }
  const expandedKey = store.get().expandedKey;
  const stillThere =
    expandedKey === '' || result.data.some((cookie) => cookieKey(cookie) === expandedKey);
  store.set({ cookies: result.data, expandedKey: stillThere ? expandedKey : '' });
}

function renderHeader(controller: PopupController): void {
  const { dom } = controller;
  const state = controller.store.get();
  if (state.ctx?.kind === 'ok') {
    dom.domainChip.textContent = state.ctx.domain;
    dom.domainChip.title = state.ctx.url;
    dom.domainChip.hidden = false;
  } else {
    dom.domainChip.hidden = true;
  }
  const visible = filterCookies(state.cookies, state.query).length;
  dom.countPill.textContent = `${visible}`;
  dom.countPill.setAttribute(
    'aria-label',
    `${visible} cookie${visible === 1 ? '' : 's'}${state.query ? ' matching filter' : ''}`,
  );
}

function renderEmptyState(controller: PopupController): void {
  const { dom } = controller;
  const state = controller.store.get();
  dom.emptyState.textContent = '';
  dom.emptyState.hidden = false;
  if (state.ctx === null || !state.loaded) {
    dom.emptyState.append(el('p', { children: ['Loading…'] }));
    dom.actionbar.hidden = true;
    return;
  }
  if (state.ctx.kind === 'restricted') {
    dom.emptyState.append(svgNode(RESTRICTED_PAGE_SVG));
    dom.emptyState.append(el('p', { class: 'scm-empty-title', children: ['No cookies here'] }));
    dom.emptyState.append(el('p', { class: 'scm-empty-reason', children: [state.ctx.reason] }));
    dom.actionbar.hidden = true;
    return;
  }
  if (state.creating) {
    // The creation drawer occupies the list area — don't stack the big
    // empty state above it.
    dom.emptyState.hidden = true;
    dom.actionbar.hidden = false;
    return;
  }
  if (state.cookies.length === 0) {
    dom.emptyState.append(svgNode(EMPTY_COOKIES_SVG));
    dom.emptyState.append(el('p', { class: 'scm-empty-title', children: ['No cookies yet'] }));
    dom.emptyState.append(
      el('p', {
        class: 'scm-empty-reason',
        children: ['This site has not set any cookies — or they are blocked.'],
      }),
    );
    dom.actionbar.hidden = false;
    return;
  }
  if (filterCookies(state.cookies, state.query).length === 0) {
    dom.emptyState.append(el('p', { class: 'scm-empty-title', children: ['No matches'] }));
    dom.emptyState.append(
      el('p', { class: 'scm-empty-reason', children: [`Nothing matches "${state.query}".`] }),
    );
    dom.actionbar.hidden = false;
    return;
  }
  dom.actionbar.hidden = false;
  dom.emptyState.hidden = true;
}

function renderThemeSwitcher(controller: PopupController, theme: ThemeManager, mode: ThemeMode): void {
  const { dom } = controller;
  // Preserve keyboard focus across the rebuild.
  const focusedMode = dom.themeSwitcher.contains(document.activeElement)
    ? (document.activeElement?.getAttribute('data-theme-mode') ?? null)
    : null;
  dom.themeSwitcher.textContent = '';
  for (const candidate of MODE_ORDER) {
    const btn = el('button', {
      class: `scm-theme-btn${candidate === mode ? ' scm-theme-btn-active' : ''}`,
      attrs: {
        type: 'button',
        'aria-pressed': candidate === mode ? 'true' : 'false',
        'aria-label': MODE_LABEL[candidate],
        title: MODE_LABEL[candidate],
        'data-theme-mode': candidate,
      },
      children: [svgNode(MODE_ICON[candidate])],
    });
    btn.addEventListener('click', () => {
      void theme.setMode(candidate);
    });
    dom.themeSwitcher.append(btn);
  }
  if (focusedMode !== null) {
    const target = dom.themeSwitcher.querySelector<HTMLElement>(
      `[data-theme-mode="${focusedMode}"]`,
    );
    target?.focus();
  }
}

function renderActionbar(controller: PopupController): void {
  const { dom, store } = controller;
  dom.actionbar.textContent = '';
  const addBtn = el('button', {
    class: 'scm-btn scm-btn-primary',
    attrs: { type: 'button', id: 'add-cookie-btn' },
    children: ['+ Add Cookie'],
  });
  addBtn.addEventListener('click', () => {
    store.set({ creating: !store.get().creating, expandedKey: '' });
  });
  const clearBtn = el('button', {
    class: 'scm-btn scm-btn-danger-ghost',
    attrs: { type: 'button', id: 'clear-all-btn' },
    children: ['Clear All'],
  });
  clearBtn.addEventListener('click', () => {
    void onClearAll(controller);
  });
  dom.actionbar.append(addBtn, clearBtn);
}

async function onClearAll(controller: PopupController): Promise<void> {
  const { store, undoBuffer } = controller;
  const ctx = store.get().ctx;
  if (ctx === null || ctx.kind === 'restricted') return;
  const result = await deleteAllForDomain(ctx);
  if (!result.success) {
    showSnackbar(controller, result.error);
    return;
  }
  const { removed, snapshot } = result.data;
  if (removed === 0) {
    // A no-op wipe must never clobber a still-armed undo slot.
    showSnackbar(controller, 'No cookies to clear');
    return;
  }
  undoBuffer.pushSnapshot(snapshot);
  clearEditorDraft();
  store.set({ expandedKey: '', creating: false });
  // Reflect the real jar (partial failures or mid-flight saves stay visible).
  await refreshCookies(controller);
  showUndoSnackbar(
    controller,
    `Cleared ${removed} cookie${removed === 1 ? '' : 's'}`,
    async () => {
      const undone = await undoBuffer.undo();
      if (undone.success) clearEditorDraft();
      return undone;
    },
  );
}

function editorCallbacks(controller: PopupController): EditorCallbacks {
  return {
    ctx: controller.store.get().ctx,
    onToggle(key: string): void {
      const current = controller.store.get().expandedKey;
      controller.store.set({ expandedKey: current === key ? '' : key, creating: false });
    },
    async onSave(draft: CookieDraft, _key: string | null): Promise<void> {
      const ctx = controller.store.get().ctx;
      if (ctx === null || ctx.kind === 'restricted') return;
      // Snapshot the user's expansion state so a toggle chosen during the
      // save await is never clobbered by the result.
      const before = controller.store.get();
      const keyBefore = before.expandedKey;
      const creatingBefore = before.creating;
      const result = await saveCookie(draft, ctx);
      if (result.success) {
        clearEditorDraft();
        await refreshCookies(controller);
        const after = controller.store.get();
        const savedKey = cookieKey(result.data);
        const savedExists = after.cookies.some((cookie) => cookieKey(cookie) === savedKey);
        const untouched = after.expandedKey === keyBefore && after.creating === creatingBefore;
        if (savedExists && untouched) {
          controller.store.set({ creating: false, expandedKey: savedKey });
        }
        showSnackbar(controller, 'Cookie saved');
      } else {
        showSnackbar(controller, result.error);
      }
    },
    async onDelete(cookie: ScmCookie): Promise<void> {
      const result = await deleteCookie(cookie);
      if (result.success) {
        clearEditorDraft(cookieKey(cookie));
        await refreshCookies(controller);
        controller.store.set({ expandedKey: '' });
        showSnackbar(controller, `Deleted ${cookie.name}`);
      } else {
        showSnackbar(controller, result.error);
      }
    },
    onCancel(): void {
      clearEditorDraft();
      controller.store.set({ creating: false, expandedKey: '' });
    },
  };
}

function render(controller: PopupController): void {
  const { dom, store } = controller;
  renderHeader(controller);
  renderEmptyState(controller);
  renderCookieList(dom.cookieList, store.get(), editorCallbacks(controller));
}

// One ThemeManager per popup document; a fresh boot disposes the previous
// instance so stale matchMedia listeners can never repaint.
let activeThemeManager: ThemeManager | null = null;

export async function boot(): Promise<void> {
  const dom = grabElements();
  const controller: PopupController = { dom, store: new Store(), undoBuffer: new UndoBuffer() };

  activeThemeManager?.dispose();
  const theme = new ThemeManager();
  activeThemeManager = theme;

  // Theme first (class on <html>); the switcher re-renders on every change.
  const mode = await theme.init((newMode) => {
    renderThemeSwitcher(controller, theme, newMode);
  });
  renderThemeSwitcher(controller, theme, mode);

  dom.searchInput.addEventListener('input', () => {
    controller.store.set({ query: dom.searchInput.value });
  });

  renderActionbar(controller);
  const brandSlot = document.querySelector<HTMLElement>('#brand-icon');
  if (brandSlot) {
    brandSlot.innerHTML = BRAND_ICON_SVG;
  }

  controller.store.subscribe(() => {
    render(controller);
  });

  const ctx = await getActiveTabContext();
  controller.store.set({ ctx });
  await refreshCookies(controller);
  // Flipping `loaded` re-renders; the Loading… state never flashes through.
  controller.store.set({ loaded: true });
}

// Auto-boot in the real popup; tests import boot() explicitly. The guard is
// belt-and-braces: vitest's env flag, the test mode, and the presence of the
// popup skeleton in the document. Boot failures are logged, never unhandled.
function shouldAutoBoot(): boolean {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> }).env;
    if (env?.VITEST === true || env?.MODE === 'test') return false;
  } catch {
    /* fall through to the DOM check */
  }
  return typeof document !== 'undefined' && document.querySelector('#app') !== null;
}

if (shouldAutoBoot()) {
  const start = (): void => {
    boot().catch((err: unknown) => {
      console.error('Solveran Cookie Manager: popup boot failed', err);
    });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
