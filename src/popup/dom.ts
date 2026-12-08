/**
 * Small DOM helpers for the popup. All dynamic content goes through
 * textContent (never innerHTML) so cookie names/values can never inject
 * markup. The only markup strings in this module are the static, trusted
 * SVGs below, which reach the DOM exclusively through svgNode().
 */

export interface ElementOptions {
  /** CSS classes to add (space-separated). */
  class?: string;
  /** Attributes/properties to set (aria-*, id, type, href, …). */
  attrs?: Record<string, string | boolean | number>;
  /** Child elements/text appended in order. */
  children?: Array<Node | string>;
}

/** Real IDL booleans get property assignment; everything else is an attribute. */
const IDL_BOOLEAN_ATTRS = new Set(['hidden', 'disabled', 'checked', 'open', 'selected']);

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  for (const [key, value] of Object.entries(options.attrs ?? {})) {
    if (typeof value === 'boolean') {
      if (IDL_BOOLEAN_ATTRS.has(key)) {
        (node as unknown as Record<string, unknown>)[key] = value;
      } else {
        // aria-*/data-* and friends serialize as explicit strings so their
        // state semantics are never lost to empty-attribute quirks.
        node.setAttribute(key, value ? 'true' : 'false');
      }
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of options.children ?? []) {
    // String children are ALWAYS text content — hostile cookie names/values
    // must render inert, and trusted SVGs go through svgNode() explicitly.
    node.append(child);
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Parses a trusted static SVG string into a real SVG element in the SVG
 * namespace (XML parsing without xmlns puts <svg> in the null namespace,
 * which renders blank in real Chromium).
 */
export function svgNode(svg: string): Element {
  const withNs = svg.includes('xmlns=')
    ? svg
    : svg.replace('<svg', `<svg xmlns="${SVG_NS}"`);
  const parsed = new DOMParser().parseFromString(withNs, 'image/svg+xml').documentElement;
  return document.importNode(parsed, true);
}

/** ---------- Static, trusted inline SVGs ---------- */

export const BRAND_ICON_SVG = `
<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
  <rect x="1" y="1" width="22" height="22" rx="5" fill="var(--scm-primary)"/>
  <circle cx="12" cy="12" r="7" fill="var(--scm-on-primary)"/>
  <circle cx="9.5" cy="10" r="1.2" fill="var(--scm-primary)"/>
  <circle cx="14" cy="12.5" r="1.2" fill="var(--scm-primary)"/>
  <circle cx="11" cy="15" r="1.2" fill="var(--scm-primary)"/>
</svg>`;

const EMPTY_ART_STYLE = 'fill="none" stroke="var(--scm-on-surface-variant)" stroke-width="1.5"';

export const EMPTY_COOKIES_SVG = `
<svg viewBox="0 0 96 64" width="96" height="64" aria-hidden="true" focusable="false">
  <rect x="12" y="10" width="72" height="44" rx="8" ${EMPTY_ART_STYLE} opacity="0.55"/>
  <circle cx="38" cy="30" r="12" ${EMPTY_ART_STYLE}/>
  <circle cx="34" cy="27" r="1.6" fill="var(--scm-on-surface-variant)"/>
  <circle cx="42" cy="32" r="1.6" fill="var(--scm-on-surface-variant)"/>
  <circle cx="37" cy="35" r="1.6" fill="var(--scm-on-surface-variant)"/>
  <path d="M56 26h16M56 31h12M56 36h16" stroke="var(--scm-on-surface-variant)" stroke-width="1.5" stroke-linecap="round" opacity="0.7"/>
</svg>`;

export const RESTRICTED_PAGE_SVG = `
<svg viewBox="0 0 96 64" width="96" height="64" aria-hidden="true" focusable="false">
  <circle cx="48" cy="28" r="16" ${EMPTY_ART_STYLE}/>
  <path d="M36 40 60 16" stroke="var(--scm-danger)" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M24 52h48" stroke="var(--scm-on-surface-variant)" stroke-width="1.5" stroke-linecap="round" opacity="0.5"/>
</svg>`;

export const THEME_SYSTEM_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
  <rect x="2.5" y="4" width="15" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <path d="M7 17h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
  <path d="M6 11.5 8.5 8l2 2.5L13 7.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const THEME_LIGHT_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
  <circle cx="10" cy="10" r="4" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.4 1.4M14.3 14.3l1.4 1.4M15.7 4.3l-1.4 1.4M5.7 14.3l-1.4 1.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;

export const THEME_DARK_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
  <path d="M15.5 12.5A7 7 0 1 1 8 3.2a5.5 5.5 0 0 0 7.5 9.3Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
</svg>`;

export const CHEVRON_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false" class="scm-chevron">
  <path d="M6 8l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const LOCK_CLOSED_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
  <rect x="4.5" y="8.5" width="11" height="8" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <path d="M7 8.5V6.5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <circle cx="10" cy="12.5" r="1.3" fill="currentColor"/>
</svg>`;

export const LOCK_OPEN_SVG = `
<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
  <rect x="4.5" y="8.5" width="11" height="8" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <path d="M7 8.5V6a3 3 0 0 1 5.6-1.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;
