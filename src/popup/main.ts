import '@/styles/popup.css';
import {
  bareDomain,
  deleteAllForDomain,
  deleteCookie,
  listCookiesForTab,
  saveCookie,
  UndoBuffer,
  UNDO_TTL_MS,
} from '@/services/cookieService';
import {
  DOMAIN_LOCK_STORAGE_KEY,
  getLockState,
  isDomainLocked,
  toggleDomainLock,
  type DomainLockState,
} from '@/services/lockService';
import { getActiveTabContext } from '@/services/tabContext';
import type { CookieDraft, ScmCookie, ServiceResult } from '@/services/types';
import {
  BRAND_ICON_SVG,
  EMPTY_COOKIES_SVG,
  LOCK_CLOSED_SVG,
  LOCK_OPEN_SVG,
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
import {
  isModalOpen,
  openExportModal,
  openImportModal,
  type ImportConflictPolicy,
  type ImportExecuteResult,
  type ImportPlan,
} from './modals';
import { attachShortcuts } from './shortcuts';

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
  lockBtn: HTMLButtonElement;
  searchInput: HTMLInputElement;
  themeSwitcher: HTMLElement;
  mainContent: HTMLElement;
  cookieList: HTMLElement;
  emptyState: HTMLElement;
  actionbar: HTMLElement;
  snackbar: HTMLElement;
  modalHost: HTMLElement;
}

function grabElements(): PopupElements {
  const missing = (node: Element | null): node is null => node === null;
  const app = document.querySelector<HTMLElement>('#app');
  const domainChip = document.querySelector<HTMLElement>('#domain-chip');
  const countPill = document.querySelector<HTMLElement>('#count-pill');
  const lockBtn = document.querySelector<HTMLButtonElement>('#lock-btn');
  const searchInput = document.querySelector<HTMLInputElement>('#search-input');
  const themeSwitcher = document.querySelector<HTMLElement>('#theme-switcher');
  const mainContent = document.querySelector<HTMLElement>('#main-content');
  const cookieList = document.querySelector<HTMLElement>('#cookie-list');
  const emptyState = document.querySelector<HTMLElement>('#empty-state');
  const actionbar = document.querySelector<HTMLElement>('#actionbar');
  const snackbar = document.querySelector<HTMLElement>('#snackbar');
  const modalHost = document.querySelector<HTMLElement>('#modal-host');
  if (
    missing(app) ||
    missing(domainChip) ||
    missing(countPill) ||
    missing(lockBtn) ||
    missing(searchInput) ||
    missing(themeSwitcher) ||
    missing(mainContent) ||
    missing(cookieList) ||
    missing(emptyState) ||
    missing(actionbar) ||
    missing(snackbar) ||
    missing(modalHost)
  ) {
    throw new Error('Popup skeleton is missing required elements — check popup.html');
  }
  return { app, domainChip, countPill, lockBtn, searchInput, themeSwitcher, mainContent, cookieList, emptyState, actionbar, snackbar, modalHost };
}

interface PopupController {
  dom: PopupElements;
  store: Store;
  undoBuffer: UndoBuffer;
  /** Persisted lock list; null until the first read resolves. */
  lockState: DomainLockState | null;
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
  dom.domainChip.classList.toggle('scm-chip-locked', state.lockedForSite);
  const visible = filterCookies(state.cookies, state.query).length;
  dom.countPill.textContent = `${visible}`;
  dom.countPill.setAttribute(
    'aria-label',
    `${visible} cookie${visible === 1 ? '' : 's'}${state.query ? ' matching filter' : ''}`,
  );
}

// ------------------------------------------------------------- domain lock

function isSiteLocked(controller: PopupController): boolean {
  const { store, lockState } = controller;
  const ctx = store.get().ctx;
  if (ctx?.kind !== 'ok' || lockState === null) return false;
  return lockState.enabled && lockState.domains.includes(ctx.domain);
}

function renderLockButton(controller: PopupController): void {
  const { dom } = controller;
  const ctx = controller.store.get().ctx;
  const locked = isSiteLocked(controller);
  const applicable = ctx?.kind === 'ok';
  dom.lockBtn.hidden = !applicable;
  if (!applicable) return;
  const domain = ctx.domain;
  dom.lockBtn.textContent = '';
  dom.lockBtn.append(svgNode(locked ? LOCK_CLOSED_SVG : LOCK_OPEN_SVG));
  dom.lockBtn.classList.toggle('scm-lock-btn-active', locked);
  dom.lockBtn.setAttribute('aria-pressed', locked ? 'true' : 'false');
  dom.lockBtn.setAttribute(
    'aria-label',
    locked ? `Domain lock: ${domain} is protected` : `Lock ${domain} against cookie changes`,
  );
  dom.lockBtn.title = locked
    ? `${domain} is locked — click to unlock`
    : `Lock ${domain} against cookie changes`;
}

async function syncLockState(controller: PopupController): Promise<void> {
  const ctx = controller.store.get().ctx;
  controller.lockState = await getLockState();
  const lockedForSite =
    ctx?.kind === 'ok' &&
    controller.lockState.enabled &&
    controller.lockState.domains.includes(ctx.domain);
  if (controller.store.get().lockedForSite !== lockedForSite) {
    controller.store.set({ lockedForSite });
  } else {
    renderLockButton(controller);
  }
}

async function onToggleLock(controller: PopupController): Promise<void> {
  const { store } = controller;
  const ctx = store.get().ctx;
  if (ctx?.kind !== 'ok') return;
  const wasLocked = isSiteLocked(controller);
  const next = await toggleDomainLock(ctx.domain);
  controller.lockState = next;
  const locked = next.enabled && next.domains.includes(ctx.domain);
  if (locked === wasLocked) {
    // Storage write (or pre-write read) failed — never announce the opposite action.
    showSnackbar(controller, `Could not update lock for ${ctx.domain}`);
    renderLockButton(controller);
    return;
  }
  if (locked) {
    // Locking a site collapses any open editor and the create drawer.
    clearEditorDraft();
    store.set({ lockedForSite: true, expandedKey: '', creating: false });
    showSnackbar(controller, `Locked ${ctx.domain}`);
  } else {
    store.set({ lockedForSite: false });
    showSnackbar(controller, `Unlocked ${ctx.domain}`);
  }
  renderLockButton(controller);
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
  const exportBtn = el('button', {
    class: 'scm-btn scm-btn-ghost',
    attrs: { type: 'button', id: 'export-btn' },
    children: ['Export'],
  });
  exportBtn.addEventListener('click', () => {
    const ctx = store.get().ctx;
    if (ctx?.kind !== 'ok') return;
    openExportModal(controller.dom.modalHost, {
      cookies: store.get().cookies,
      siteDomain: ctx.domain,
      onClose: () => {},
    });
  });
  const importBtn = el('button', {
    class: 'scm-btn scm-btn-ghost',
    attrs: { type: 'button', id: 'import-btn' },
    children: ['Import'],
  });
  importBtn.addEventListener('click', () => {
    const ctx = store.get().ctx;
    if (ctx?.kind !== 'ok') return;
    openImportModal(controller.dom.modalHost, {
      jar: store.get().cookies,
      siteDomain: ctx.domain,
      execute: (plan, policy) => executeImport(controller, plan, policy),
      onSummary: (result) => showImportSummary(controller, result),
      onClose: () => {},
    });
  });
  const clearBtn = el('button', {
    class: 'scm-btn scm-btn-danger-ghost',
    attrs: { type: 'button', id: 'clear-all-btn' },
    children: ['Clear All'],
  });
  clearBtn.addEventListener('click', () => {
    void onClearAll(controller);
  });
  dom.actionbar.append(addBtn, exportBtn, importBtn, clearBtn);
}

// ------------------------------------------------------------- import flow

async function executeImport(
  controller: PopupController,
  plan: ImportPlan,
  policy: ImportConflictPolicy,
): Promise<ImportExecuteResult> {
  const { store } = controller;
  const ctx = store.get().ctx;
  const result: ImportExecuteResult = { imported: 0, skipped: 0, failed: 0, blocked: 0 };
  if (ctx?.kind !== 'ok') {
    result.failed = plan.ready;
    return result;
  }
  for (const target of plan.targets) {
    if (policy === 'skip' && target.duplicate) {
      result.skipped += 1;
      continue;
    }
    if (await isDomainLocked(target.effectiveDomain)) {
      result.blocked += 1;
      continue;
    }
    const saved = await saveCookie(target.draft, ctx);
    if (saved.success) {
      result.imported += 1;
    } else {
      result.failed += 1;
    }
  }
  clearEditorDraft();
  store.set({ expandedKey: '', creating: false });
  await refreshCookies(controller);
  return result;
}

function showImportSummary(controller: PopupController, result: ImportExecuteResult): void {
  const parts = [
    `Imported ${result.imported}`,
    `skipped ${result.skipped}`,
    `failed ${result.failed}`,
  ];
  if (result.blocked > 0) {
    parts.push(`blocked ${result.blocked} by lock`);
  }
  showSnackbar(controller, parts.join(', '));
}

async function onClearAll(controller: PopupController): Promise<void> {
  const { store, undoBuffer } = controller;
  const ctx = store.get().ctx;
  if (ctx === null || ctx.kind === 'restricted') return;
  if (await isDomainLocked(ctx.domain)) {
    await syncLockState(controller);
    showSnackbar(controller, `${ctx.domain} is locked — unlock to clear cookies`);
    return;
  }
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
      if (await isDomainLocked(ctx.domain)) {
        await syncLockState(controller);
        return { success: false, error: `${ctx.domain} is locked — unlock to restore cookies` };
      }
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
      // Domain lock: saving for a locked site is refused before any write.
      const targetDomain =
        draft.hostOnly || draft.domain.trim() === '' ? ctx.domain : bareDomain(draft.domain).toLowerCase();
      if (await isDomainLocked(targetDomain)) {
        await syncLockState(controller);
        showSnackbar(controller, `${targetDomain} is locked — unlock to save cookies`);
        return;
      }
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
      const ctx = controller.store.get().ctx;
      // Domain lock: deleting for a locked site is refused before any write.
      if (ctx?.kind === 'ok') {
        const targetDomain = cookie.hostOnly
          ? ctx.domain
          : bareDomain(cookie.domain).toLowerCase();
        if (await isDomainLocked(targetDomain)) {
          await syncLockState(controller);
          showSnackbar(controller, `${targetDomain} is locked — unlock to delete cookies`);
          return;
        }
      }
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
  renderLockButton(controller);
  renderCookieList(dom.cookieList, store.get(), editorCallbacks(controller));
}

// One ThemeManager, storage listener, and shortcut listener per popup
// document; a fresh boot disposes the previous instances so stale listeners
// can never repaint or fire on old controllers.
let activeThemeManager: ThemeManager | null = null;
let removeStorageListener: (() => void) | null = null;
let detachShortcuts: (() => void) | null = null;

export async function boot(): Promise<void> {
  const dom = grabElements();
  const controller: PopupController = {
    dom,
    store: new Store(),
    undoBuffer: new UndoBuffer(),
    lockState: null,
  };

  activeThemeManager?.dispose();
  removeStorageListener?.();
  removeStorageListener = null;
  detachShortcuts?.();
  detachShortcuts = null;
  const theme = new ThemeManager();
  activeThemeManager = theme;

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ): void => {
      if (areaName === 'local' && DOMAIN_LOCK_STORAGE_KEY in changes) {
        void syncLockState(controller);
      }
    };
    chrome.storage.onChanged.addListener(onStorageChanged);
    removeStorageListener = () => {
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
    };
  }

  // Theme first (class on <html>); the switcher re-renders on every change.
  const mode = await theme.init((newMode) => {
    renderThemeSwitcher(controller, theme, newMode);
  });
  renderThemeSwitcher(controller, theme, mode);

  dom.searchInput.addEventListener('input', () => {
    controller.store.set({ query: dom.searchInput.value });
  });

  dom.lockBtn.addEventListener('click', () => {
    void onToggleLock(controller);
  });

  renderActionbar(controller);
  const brandSlot = document.querySelector<HTMLElement>('#brand-icon');
  if (brandSlot) {
    brandSlot.innerHTML = BRAND_ICON_SVG;
  }

  controller.store.subscribe(() => {
    render(controller);
  });

  detachShortcuts = attachShortcuts(document, {
    focusSearch: () => dom.searchInput.focus(),
    isModalOpen,
    closeTopLayer: () => {
      // Modals handle their own Esc; the manager defers to them.
      if (isModalOpen()) return;
      if (controller.store.get().expandedKey !== '') {
        controller.store.set({ expandedKey: '' });
        return;
      }
      if (controller.store.get().creating) {
        clearEditorDraft();
        controller.store.set({ creating: false });
      }
    },
    submitEditor: () => {
      document.querySelector<HTMLFormElement>('form.scm-editor')?.requestSubmit();
    },
  });

  const ctx = await getActiveTabContext();
  controller.lockState = await getLockState();
  const lockedForSite =
    ctx.kind === 'ok' && controller.lockState.enabled && controller.lockState.domains.includes(ctx.domain);
  controller.store.set({ ctx, lockedForSite });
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
