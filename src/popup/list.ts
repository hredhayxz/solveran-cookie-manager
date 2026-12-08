import { bareDomain } from '../services/cookieService';
import { cookieKey, filterCookies, type PopupState } from './store';
import { CHEVRON_SVG, el, svgNode } from './dom';
import { renderEditorCard, type EditorCallbacks } from './editor';
import type { ScmCookie } from '../services/types';

/**
 * The expandable cookie list. Rows are buttons (keyboard-accessible) that
 * expand into an inline editor card; expansion animates via the
 * grid-template-rows 0fr→1fr technique (150 ms Material easing, no JS
 * measuring). Every row button/panel pair is wired with
 * aria-controls/aria-labelledby so screen readers announce the region.
 */

let uidCounter = 0;

function flagBadges(cookie: ScmCookie): HTMLElement {
  const badges = el('span', { class: 'scm-badges' });
  if (cookie.httpOnly) badges.append(el('span', { class: 'scm-badge scm-badge-amber', children: ['HttpOnly'] }));
  if (cookie.secure) badges.append(el('span', { class: 'scm-badge scm-badge-blue', children: ['Secure'] }));
  if (cookie.session) badges.append(el('span', { class: 'scm-badge scm-badge-gray', children: ['Session'] }));
  if (!cookie.hostOnly) badges.append(el('span', { class: 'scm-badge scm-badge-gray', children: ['Domain'] }));
  return badges;
}

function metaLine(cookie: ScmCookie, siteDomain: string): HTMLElement {
  const meta = el('span', { class: 'scm-row-meta' });
  const displayDomain = cookie.domain === '' ? '(no site)' : bareDomain(cookie.domain);
  meta.append(el('span', { class: 'scm-row-domain', children: [displayDomain] }));
  if (!cookie.session && cookie.expirationDate !== undefined) {
    meta.append(el('span', { class: 'scm-row-expiry', children: [formatExpiry(cookie.expirationDate)] }));
  }
  // Compare canonical hosts: Chrome stores domain cookies with a leading
  // dot ('.example.com'), which is still the site's own cookie.
  if (cookie.domain !== '' && bareDomain(cookie.domain) !== siteDomain) {
    meta.append(el('span', { class: 'scm-badge scm-badge-blue', children: ['cross-domain'] }));
  }
  return meta;
}

/** Compact local-time rendering of an epoch-seconds expiry. */
export function formatExpiry(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.getTime())) return 'invalid date';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function renderRow(
  cookie: ScmCookie,
  state: PopupState,
  siteDomain: string,
  callbacks: EditorCallbacks,
): HTMLElement {
  const key = cookieKey(cookie);
  const expanded = state.expandedKey === key;
  const row = el('li', { class: `scm-item${expanded ? ' scm-item-open' : ''}` });

  const rowId = `scm-row-${++uidCounter}`;
  const panelId = `scm-panel-${uidCounter}`;
  const header = el('button', {
    class: 'scm-row',
    attrs: {
      type: 'button',
      id: rowId,
      'aria-expanded': expanded ? 'true' : 'false',
      'data-cookie-key': key,
      ...(expanded ? { 'aria-controls': panelId } : {}),
    },
    children: [
      el('span', {
        class: 'scm-row-top',
        children: [
          el('span', {
            class: 'scm-row-main',
            children: [
              el('span', {
                class: 'scm-row-name',
                attrs: { title: cookie.name === '' ? '(unnamed)' : cookie.name },
                children: [cookie.name === '' ? '(unnamed)' : cookie.name],
              }),
              el('span', {
                class: 'scm-row-value',
                children: [cookie.value === '' ? '(empty)' : cookie.value],
              }),
            ],
          }),
          el('span', { class: 'scm-chevron-wrap', children: [svgNode(CHEVRON_SVG)] }),
        ],
      }),
      el('span', {
        class: 'scm-row-footer',
        children: [flagBadges(cookie), metaLine(cookie, siteDomain)],
      }),
    ],
  });
  header.addEventListener('click', () => {
    callbacks.onToggle(key);
  });
  row.append(header);

  const body = el('div', {
    class: 'scm-accordion',
    attrs: { id: panelId, role: 'region', 'aria-labelledby': rowId },
  });
  const bodyInner = el('div', { class: 'scm-accordion-inner' });
  if (expanded) {
    bodyInner.append(renderEditorCard(cookie, callbacks));
  }
  body.append(bodyInner);
  row.append(body);

  return row;
}

/** Restores focus to the same row header (or editor) after a full rebuild. */
function refocusRow(container: HTMLElement, focusedKey: string | null, wasInEditor: boolean): void {
  if (focusedKey === null) return;
  const target = Array.from(container.querySelectorAll<HTMLButtonElement>('button.scm-row')).find(
    (button) => button.getAttribute('data-cookie-key') === focusedKey,
  );
  if (target) {
    target.focus();
    return;
  }
  if (wasInEditor) {
    const firstControl = container.querySelector<HTMLElement>(
      'form.scm-editor input, form.scm-editor textarea, form.scm-editor select, form.scm-editor button',
    );
    firstControl?.focus();
  }
}

export function renderCookieList(
  container: HTMLElement,
  state: PopupState,
  callbacks: EditorCallbacks,
): void {
  // Preserve keyboard focus across the rebuild (WCAG 2.4.3/2.4.7): remember
  // which row owned focus and whether the user was inside its editor.
  const active = document.activeElement;
  const focusedItem = active?.closest('.scm-item');
  const focusedKey = focusedItem
    ? (focusedItem.querySelector('button.scm-row')?.getAttribute('data-cookie-key') ?? null)
    : null;
  const wasInEditor = active !== null && active.closest('form.scm-editor') !== null;

  container.textContent = '';
  const siteDomain = state.ctx?.kind === 'ok' ? state.ctx.domain : '';
  const visible = filterCookies(state.cookies, state.query);

  if (state.creating) {
    const createItem = el('li', { class: 'scm-item scm-item-open' });
    createItem.append(renderEditorCard(null, callbacks));
    container.append(createItem);
  }

  for (const cookie of visible) {
    container.append(renderRow(cookie, state, siteDomain, callbacks));
  }

  refocusRow(container, focusedKey, wasInEditor);
}
