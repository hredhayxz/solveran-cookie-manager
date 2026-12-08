import { cookieKey, filterCookies, type PopupState } from './store';
import { CHEVRON_SVG, el } from './dom';
import { renderEditorCard, type EditorCallbacks } from './editor';
import type { ScmCookie } from '../services/types';

/**
 * The expandable cookie list. Rows are buttons (keyboard-accessible) that
 * expand into an inline editor card; expansion animates via the
 * grid-template-rows 0fr→1fr technique (150 ms Material easing, no JS
 * measuring).
 */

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
  meta.append(el('span', { class: 'scm-row-domain', children: [cookie.domain === '' ? '(no site)' : cookie.domain] }));
  if (!cookie.session && cookie.expirationDate !== undefined) {
    meta.append(el('span', { class: 'scm-row-expiry', children: [formatExpiry(cookie.expirationDate)] }));
  }
  if (cookie.domain !== siteDomain && cookie.domain !== '') {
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

  const header = el('button', {
    class: 'scm-row',
    attrs: { type: 'button', 'aria-expanded': expanded ? 'true' : 'false', 'data-cookie-key': key },
    children: [
      el('span', { class: 'scm-row-main', children: [
        el('span', { class: 'scm-row-name', children: [cookie.name === '' ? '(unnamed)' : cookie.name] }),
        el('span', { class: 'scm-row-value', children: [cookie.value === '' ? '(empty)' : cookie.value] }),
      ] }),
      flagBadges(cookie),
      el('span', { class: 'scm-chevron-wrap', children: [CHEVRON_SVG] }),
    ],
  });
  header.addEventListener('click', () => {
    callbacks.onToggle(key);
  });
  row.append(header);

  const body = el('div', { class: 'scm-accordion' });
  const bodyInner = el('div', { class: 'scm-accordion-inner' });
  if (expanded) {
    bodyInner.append(renderEditorCard(cookie, callbacks));
  }
  body.append(bodyInner);
  row.append(body);

  // metaLine intentionally lives under the main line for readability.
  const meta = metaLine(cookie, siteDomain);
  header.insertBefore(meta, header.lastElementChild);

  return row;
}

export function renderCookieList(
  container: HTMLElement,
  state: PopupState,
  callbacks: EditorCallbacks,
): void {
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
}
