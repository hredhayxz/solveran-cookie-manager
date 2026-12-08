/**
 * QA audit for the popup UI theme layer + accessibility/contrast surface
 * (src/popup/theme.ts, the boot flow in src/popup/main.ts over popup.html,
 * and the design tokens in src/styles/popup.css).
 *
 * Coverage:
 *  - theme degradation attacks: chrome.storage.local.get/set rejections,
 *    throwing localStorage accessors, rapid mode churn, two coexisting
 *    ThemeManagers and matchMedia listener accounting, dataset.themeMode
 *    invariants, system-preference sync while pinned vs following.
 *  - accessibility audit over the rendered popup.html fixture (boot() with
 *    seeded cookies): row header semantics, editor labels, switch
 *    focusability, theme switcher group, live regions.
 *  - WCAG contrast audit: popup.css is parsed inside the test, the --scm-*
 *    token pairs for both themes are extracted, and contrast ratios are
 *    computed per WCAG 2.x relative luminance. Badges are tiny (10px) text,
 *    so the 4.5:1 AA threshold applies to every audited pair.
 *
 * Conventions (mirrors the other qa-*.test.ts files): passing tests pin
 * CURRENT behavior, with a `// DEFECT:` comment naming the defect and its
 * file:line where the pin documents one; `it.fails` canaries mark
 * demonstrated source bugs (green while the defect exists, red once fixed —
 * flip them to plain `it` after the source is repaired).
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { boot } from '../../src/popup/main';
import { clearEditorDraft } from '../../src/popup/editor';
import {
  isThemeMode,
  THEME_STORAGE_KEY,
  ThemeManager,
  type ThemeMode,
} from '../../src/popup/theme';
import { installChromeMock } from '../mocks/chrome';
import { installMatchMediaStub, setSystemDark } from '../mocks/media';

const rootEl = document.documentElement;
const VALID_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

// ------------------------------------------------------------ CSS parsing

const POPUP_CSS = readFileSync(join(process.cwd(), 'src/styles/popup.css'), 'utf8');

/** Extracts the body of the first `{...}` block that follows `selector`. */
function extractBlock(css: string, selector: string): string | null {
  const idx = css.indexOf(selector);
  if (idx < 0) return null;
  const open = css.indexOf('{', idx);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    const ch = css.charAt(i);
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return null;
}

function extractRule(css: string, selector: string): string | null {
  return extractBlock(css, `${selector} {`);
}

/** --scm-* declarations inside a block; hex colors only (the audit inputs). */
function parseScmVars(block: string): Map<string, string> {
  const vars = new Map<string, string>();
  const re = /--scm-([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) vars.set(m[1]!, m[2]!);
  return vars;
}

const LIGHT_VARS = parseScmVars(extractBlock(POPUP_CSS, ':root,') ?? '');
const DARK_VARS = parseScmVars(extractBlock(POPUP_CSS, '.theme-dark {') ?? '');

/** Bodies of every `body { … }` rule in the stylesheet. */
function bodyRules(css: string): string[] {
  const rules: string[] = [];
  const re = /(^|[,\s])body\s*\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) rules.push(m[2]!);
  return rules;
}

// ------------------------------------------------------- WCAG contrast math

/** WCAG 2.x sRGB linearization (1.4.3 relative luminance definition). */
function srgbLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.2126 * srgbLinear(r) + 0.7152 * srgbLinear(g) + 0.0722 * srgbLinear(b);
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

interface ContrastPair {
  fg: string;
  bg: string;
  usage: string;
}

/**
 * Text pairs actually shipped in popup.css. Badges (`.scm-badge-*`) render
 * 10px/600 text and `.scm-validation-*` 11px text — both are "normal size"
 * under WCAG 1.4.3 (the 3:1 large-text exception needs ≥18pt/14pt-bold), so
 * EVERY pair here is held to 4.5:1.
 */
const TEXT_PAIRS: readonly ContrastPair[] = [
  { fg: 'on-surface', bg: 'surface', usage: 'body/row/name text' },
  { fg: 'on-surface-variant', bg: 'surface', usage: 'row value + meta text' },
  { fg: 'on-surface-variant', bg: 'surface-container', usage: 'field labels, empty-state reason' },
  {
    fg: 'on-surface-variant',
    bg: 'surface-container-highest',
    usage: 'gray badges (Session/Domain), domain chip, search + preview text',
  },
  { fg: 'primary', bg: 'surface', usage: 'tool-button text, active theme icon' },
  { fg: 'on-primary', bg: 'primary', usage: 'primary button text' },
  {
    fg: 'on-primary-container',
    bg: 'primary-container',
    usage: 'blue badges (Secure/cross-domain), count pill, autofix chips',
  },
  { fg: 'warning', bg: 'warning-container', usage: 'HttpOnly badge + validation warning text' },
  { fg: 'danger', bg: 'danger-container', usage: 'validation error text' },
  { fg: 'danger', bg: 'surface', usage: 'Clear All ghost-button text' },
  { fg: 'on-danger', bg: 'danger', usage: 'Delete button text' },
  { fg: 'success', bg: 'surface-container', usage: '"Valid cookie" status text' },
  { fg: 'inverse-on-surface', bg: 'inverse-surface', usage: 'snackbar text' },
  { fg: 'inverse-primary', bg: 'inverse-surface', usage: 'snackbar Undo action' },
];

const WCAG_AA_NORMAL_TEXT = 4.5;

// ------------------------------------------------------------------ setup

beforeEach(() => {
  installMatchMediaStub(false);
  window.localStorage.clear();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

// ------------------------------------------------------- theme degradation

describe('ThemeManager degradation: chrome.storage failures', () => {
  it('chrome.storage.local.get rejecting during init degrades to the localStorage mirror without throwing', async () => {
    installChromeMock({ storageLocal: { [THEME_STORAGE_KEY]: 'dark' } });
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValue(new Error('storage host unavailable'));

    const theme = new ThemeManager();
    const mode = await theme.init();

    expect(mode).toBe('light');
    expect(theme.getMode()).toBe('light');
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.classList.contains('theme-dark')).toBe(false);
    expect(rootEl.dataset.themeMode).toBe('light');
  });

  it('init survives chrome.storage.local.get AND localStorage.getItem both throwing (system fallback)', async () => {
    installChromeMock();
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValue(new Error('storage host unavailable'));
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('localStorage is blocked', 'SecurityError');
    });

    const theme = new ThemeManager();
    await expect(theme.init()).resolves.toBe('system');
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');
    expect(theme.getMode()).toBe('system');
  });

  it('chrome.storage.local.set rejecting during setMode keeps the applied theme and leaves chrome.storage untouched', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init();
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('QUOTA_BYTES exceeded'));

    await expect(theme.setMode('dark')).resolves.toBeUndefined();
    expect(theme.getMode()).toBe('dark');
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBeUndefined();
  });

  it('localStorage.setItem throwing does not crash init/setMode — chrome.storage stays the source of truth', async () => {
    installChromeMock({ storageLocal: { [THEME_STORAGE_KEY]: 'dark' } });
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('localStorage is blocked', 'SecurityError');
    });

    const theme = new ThemeManager();
    await expect(theme.init()).resolves.toBe('dark');
    expect(rootEl.classList.contains('theme-dark')).toBe(true);

    await expect(theme.setMode('light')).resolves.toBeUndefined();
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBe('light');
  });
});

describe('ThemeManager degradation: mode churn and instance stacking', () => {
  it('rapid awaited setMode cycling system→light→dark→system lands the final mode in class, dataset, and both storages', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init();

    await theme.setMode('light');
    expect(rootEl.dataset.themeMode).toBe('light');
    await theme.setMode('dark');
    expect(rootEl.dataset.themeMode).toBe('dark');
    await theme.setMode('system');

    expect(theme.getMode()).toBe('system');
    expect(rootEl.classList.contains('theme-dark')).toBe(false);
    expect(rootEl.classList.contains('theme-light')).toBe(true); // OS pref is light in the stub
    const classes = rootEl.className.split(/\s+/).filter((c) => c.startsWith('theme-'));
    expect(classes).toEqual(['theme-light']); // exactly one theme class survives the churn
    expect(rootEl.dataset.themeMode).toBe('system');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBe('system');
  });

  it('un-awaited setMode churn applies synchronously in call order and persists exactly the final mode', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init();

    void theme.setMode('light');
    void theme.setMode('dark');
    const final = theme.setMode('system');
    // apply() is synchronous, so the DOM already reflects the LAST call even
    // before the persistence promises resolve.
    expect(rootEl.dataset.themeMode).toBe('system');
    expect(rootEl.classList.contains('theme-dark')).toBe(false);
    await final;

    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBe('system');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
  });

  it('two instances in system mode both live-sync an OS flip (each fires its own subscriber exactly once per flip)', async () => {
    installChromeMock();
    const seenA: ThemeMode[] = [];
    const seenB: ThemeMode[] = [];
    const a = new ThemeManager();
    const b = new ThemeManager();
    await a.init((m) => seenA.push(m));
    await b.init((m) => seenB.push(m));

    setSystemDark(true);
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(seenA).toEqual(['system', 'system']);
    expect(seenB).toEqual(['system', 'system']);

    setSystemDark(false);
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(seenA).toEqual(['system', 'system', 'system']);
    expect(seenB).toEqual(['system', 'system', 'system']);
  });

  it('re-running init() on one instance does NOT accumulate matchMedia change listeners', async () => {
    installChromeMock();
    const seen: ThemeMode[] = [];
    const theme = new ThemeManager();
    await theme.init((m) => seen.push(m));
    await theme.init((m) => seen.push(m));
    await theme.init((m) => seen.push(m));

    setSystemDark(true);
    // Three init applies + exactly ONE flip notification: watchSystemPreference
    // (theme.ts:84-86) removes the previous listener before re-subscribing, so
    // a leaked listener (which would fire 3× here) cannot hide.
    expect(seen).toEqual(['system', 'system', 'system', 'system']);
  });

  it('a coexisting system-mode instance repaints the shared root over a pinned one (last writer wins)', async () => {
    installChromeMock();
    const a = new ThemeManager();
    const b = new ThemeManager();
    await a.init();
    await b.init();
    await a.setMode('dark');
    expect(rootEl.classList.contains('theme-dark')).toBe(true);

    // The OS flips while `a` is pinned dark: a's listener is a no-op, but b
    // (still system) re-applies and repaints <html> light. Two managers fight
    // over one root — unreachable in the product (one manager per popup
    // document; there is no destroy()), but pinned so any future
    // shared-document reuse thinks twice.
    setSystemDark(false);
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(a.getMode()).toBe('dark');

    // b's re-apply mirrored ITS mode to localStorage while chrome.storage keeps
    // a's persisted 'dark' — the next init() reads chrome.storage first, so the
    // divergence self-heals.
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBe('dark');
  });
});

describe('dataset.themeMode invariants and system-preference sync', () => {
  it('dataset.themeMode is always one of the three modes, even for corrupt stored values', async () => {
    const corrupt = ['neon', 'DARK', 'dark ', '', '42', '{"mode":"dark"}', 'null'];
    for (const value of corrupt) {
      installChromeMock({ storageLocal: { [THEME_STORAGE_KEY]: value } });
      window.localStorage.clear();
      rootEl.className = '';
      delete rootEl.dataset.themeMode;

      const theme = new ThemeManager();
      const mode = await theme.init();
      expect(VALID_MODES).toContain(mode);
      expect(rootEl.dataset.themeMode).toBe(mode);
      expect(isThemeMode(rootEl.dataset.themeMode)).toBe(true);
      expect(
        rootEl.classList.contains('theme-dark') || rootEl.classList.contains('theme-light'),
      ).toBe(true);
    }
  });

  it('isThemeMode rejects case variants, whitespace, and non-strings', () => {
    expect(isThemeMode('system')).toBe(true);
    expect(isThemeMode('light')).toBe(true);
    expect(isThemeMode('dark')).toBe(true);
    expect(isThemeMode('DARK')).toBe(false);
    expect(isThemeMode('dark ')).toBe(false);
    expect(isThemeMode('')).toBe(false);
    expect(isThemeMode(null)).toBe(false);
    expect(isThemeMode(undefined)).toBe(false);
    expect(isThemeMode(42)).toBe(false);
    expect(isThemeMode({ mode: 'dark' })).toBe(false);
  });

  it('setSystemDark while mode is light leaves class, dataset, subscriber, and storage untouched', async () => {
    installChromeMock();
    const seen: ThemeMode[] = [];
    const theme = new ThemeManager();
    await theme.init((m) => seen.push(m));
    await theme.setMode('light');
    seen.length = 0;

    setSystemDark(true);
    expect(theme.getMode()).toBe('light');
    expect(rootEl.classList.contains('theme-light')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(seen).toEqual([]); // no re-apply → no subscriber spam while pinned
  });

  it('setSystemDark while mode is system live-syncs <html> both ways and never writes chrome.storage', async () => {
    installChromeMock();
    const theme = new ThemeManager();
    await theme.init();
    expect(rootEl.classList.contains('theme-light')).toBe(true);

    setSystemDark(true);
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('system');

    setSystemDark(false);
    expect(rootEl.classList.contains('theme-light')).toBe(true);

    const stored = await chrome.storage.local.get(THEME_STORAGE_KEY);
    expect(stored[THEME_STORAGE_KEY]).toBeUndefined();
  });
});

describe('boot-level theme degrade', () => {
  it('boot() survives a rejecting chrome.storage.local.get and renders the switcher from the localStorage fallback', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValue(new Error('storage host unavailable'));
    loadPopupFixture();

    await expect(boot()).resolves.toBeUndefined();
    expect(rootEl.classList.contains('theme-dark')).toBe(true);
    expect(rootEl.dataset.themeMode).toBe('dark');
    const darkBtn = document.querySelector<HTMLButtonElement>('.scm-theme-btn[data-theme-mode="dark"]');
    expect(darkBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('button.scm-row')).not.toBeNull();
  });
});

// -------------------------------------------------------- a11y audit (DOM)

const A11Y_COOKIES = [
  { domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/', httpOnly: true },
  {
    domain: '.example.com',
    name: 'prefs',
    value: 'dark-theme-pref',
    path: '/',
    expirationDate: 1_900_000_000,
  },
];

/** Controls with no wrapping label and no label[for] pointing at them. */
function unlabeledControls(form: HTMLFormElement): string[] {
  const problems: string[] = [];
  const labels = Array.from(form.querySelectorAll('label'));
  const forTargets = new Set(
    labels.map((l) => l.getAttribute('for')).filter((id): id is string => id !== null),
  );
  const controls = form.querySelectorAll('input:not([type="hidden"]), textarea, select');
  for (const control of Array.from(controls)) {
    const wrapped = control.closest('label') !== null;
    const id = control.getAttribute('id');
    const referenced = id !== null && forTargets.has(id);
    if (!wrapped && !referenced) {
      problems.push(`${control.tagName.toLowerCase()}[${control.getAttribute('name') ?? '-'}]`);
    }
  }
  return problems;
}

const LABELABLE_SELECTOR =
  'button, input:not([type="hidden"]), meter, output, progress, select, textarea';

/**
 * WHATWG HTML §4.10.4 label content model: "Phrasing content, but with no
 * descendant labelable elements unless it is the element's labeled control,
 * and no descendant label elements." Without `for`, a label's labeled control
 * is its FIRST labelable descendant — any further labelable descendant, and
 * any nested <label>, is a violation (and pollutes the accessible name).
 */
function labelContentModelViolations(scope: ParentNode): string[] {
  const violations: string[] = [];
  for (const label of Array.from(scope.querySelectorAll('label'))) {
    const where = `label.${label.className.split(' ')[0] ?? 'unknown'}`;
    if (label.querySelector('label')) {
      violations.push(`${where}: nested <label>`);
    }
    const descendants = Array.from(label.querySelectorAll(LABELABLE_SELECTOR));
    if (descendants.length > 1) {
      violations.push(
        `${where}: ${descendants.length} labelable descendants (${descendants
          .map((d) => d.tagName.toLowerCase())
          .join(', ')}) — only the first is its labeled control`,
      );
    }
  }
  return violations;
}

describe('accessibility audit over the rendered popup', () => {
  beforeEach(() => {
    installChromeMock({ activeTabUrl: 'https://example.com/', cookies: A11Y_COOKIES });
    loadPopupFixture();
  });

  it('every cookie row header is a <button type=button> with boolean aria-expanded that tracks expansion', async () => {
    await boot();
    const rows = document.querySelectorAll<HTMLButtonElement>('li.scm-item > button.scm-row');
    expect(rows.length).toBe(2);
    for (const row of rows) {
      expect(row.tagName).toBe('BUTTON');
      expect(row.getAttribute('type')).toBe('button');
      expect(row.getAttribute('aria-expanded')).toBe('false');
    }

    rows[0]!.click();
    const expanded = document.querySelector<HTMLButtonElement>('button.scm-row[aria-expanded="true"]');
    expect(expanded).not.toBeNull();
    expect(expanded!.getAttribute('data-cookie-key')).toBe('0|.example.com|/|prefs');

    expanded!.click(); // the list fully re-renders — re-query the live node
    expect(document.querySelector('button.scm-row[aria-expanded="true"]')).toBeNull();
    expect(document.querySelectorAll('button.scm-row[aria-expanded="false"]').length).toBe(2);
  });

  it('the expanded editor announces itself (aria-label) and every control has a label', async () => {
    await boot();
    document.querySelector<HTMLButtonElement>('button.scm-row')!.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;
    expect(form.getAttribute('aria-label')).toBe('Edit cookie prefs');
    expect(unlabeledControls(form)).toEqual([]);

    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    const createForm = document.querySelector('form.scm-editor') as HTMLFormElement;
    expect(createForm.getAttribute('aria-label')).toBe('New cookie');
    expect(unlabeledControls(createForm)).toEqual([]);
  });

  it('switch inputs are real, enabled checkboxes owned by a <label> with no inline hiding', async () => {
    await boot();
    document.querySelector<HTMLButtonElement>('button.scm-row')!.click();
    const switches = Array.from(document.querySelectorAll<HTMLInputElement>('input.scm-switch-input'));
    expect(switches.length).toBe(4); // Session, Host only, HttpOnly, Secure
    for (const sw of switches) {
      expect(sw.type).toBe('checkbox');
      expect(sw.disabled).toBe(false);
      expect(sw.closest('label')).not.toBeNull();
      expect(sw.hasAttribute('hidden')).toBe(false);
      expect(sw.getAttribute('style') ?? '').not.toMatch(/display:\s*none/);
    }
  });

  it('the visually-hidden switch styling keeps inputs focusable (1px absolute, never display:none) with a focus-visible ring', () => {
    // jsdom has no layout (offsetParent is always null), so this is asserted
    // against the shipped CSS itself: the 1px-absolute technique keeps the
    // input in the tab order, and the ring is drawn on the sibling track.
    const rule = extractRule(POPUP_CSS, '.scm-switch-input');
    expect(rule).not.toBeNull();
    expect(rule!).toMatch(/position:\s*absolute/);
    expect(rule!).toMatch(/width:\s*1px/);
    expect(rule!).toMatch(/height:\s*1px/);
    expect(rule!.toLowerCase()).not.toContain('display');
    expect(rule!.toLowerCase()).not.toContain('visibility');

    const focusRule = POPUP_CSS.match(
      /\.scm-switch-input:focus-visible\s*\+\s*\.scm-switch-track\s*\{([^}]*)\}/,
    );
    expect(focusRule).not.toBeNull();
    expect(focusRule![1]!).toMatch(/outline:\s*2px solid var\(--scm-primary\)/);

    const globalFocus = POPUP_CSS.match(/:focus-visible\s*\{([^}]*)\}/);
    expect(globalFocus).not.toBeNull();
    expect(globalFocus![1]!).toMatch(/outline:\s*2px solid var\(--scm-primary\)/);
  });

  it('the theme switcher is role=group with aria-label and three labeled, pressed buttons', async () => {
    await boot();
    const group = document.querySelector('#theme-switcher');
    expect(group?.getAttribute('role')).toBe('group');
    expect(group?.getAttribute('aria-label')).toBe('Theme');

    const buttons = Array.from(group?.querySelectorAll('button') ?? []);
    expect(buttons.map((b) => b.getAttribute('data-theme-mode'))).toEqual(['system', 'light', 'dark']);
    for (const b of buttons) {
      expect(b.getAttribute('aria-label')).toMatch(/^Theme: (system|light|dark)$/);
      expect(b.getAttribute('title')).toMatch(/^Theme: /);
      expect(['true', 'false']).toContain(b.getAttribute('aria-pressed'));
    }
    const pressed = buttons.filter((b) => b.getAttribute('aria-pressed') === 'true');
    expect(pressed).toHaveLength(1);
    expect(pressed[0]?.getAttribute('data-theme-mode')).toBe('system'); // stub OS pref is light

    buttons
      .find((b) => b.getAttribute('data-theme-mode') === 'dark')!
      .click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const refreshed = Array.from(document.querySelectorAll<HTMLButtonElement>('#theme-switcher button'));
    expect(
      refreshed
        .filter((b) => b.getAttribute('aria-pressed') === 'true')
        .map((b) => b.getAttribute('data-theme-mode')),
    ).toEqual(['dark']);
    expect(
      refreshed.filter((b) => b.getAttribute('aria-pressed') === 'false'),
    ).toHaveLength(2);
  });

  it('search input, count pill, live regions, and landmarks expose their labels', async () => {
    await boot();
    const search = document.querySelector<HTMLInputElement>('#search-input');
    expect(search?.getAttribute('aria-label')).toBe('Search cookies by name, value, or domain');

    const pill = document.querySelector('#count-pill');
    expect(pill?.getAttribute('aria-label')).toBe('2 cookies');

    const bar = document.querySelector('#snackbar');
    expect(bar?.getAttribute('role')).toBe('status');
    expect(bar?.getAttribute('aria-live')).toBe('polite');

    expect(document.querySelector('main#main-content')?.getAttribute('aria-label')).toBe('Cookie list');
    expect(document.querySelector('header.scm-header')?.getAttribute('aria-label')).toBe(
      'Solveran Cookie Manager',
    );
  });

  it(
    'every editor field label wraps ONLY its labeled control (WHATWG §4.10.4)',
    async () => {
      // HTML spec, The label element — content model: "…with no descendant
      // labelable elements unless it is the element's labeled control, and no
      // descendant label elements." editor.ts used to violate this with the
      // value tools inside the "Value" label and the Session switch inside
      // the "Expiration" label; the fieldRow restructure fixed both.
      installChromeMock({
        activeTabUrl: 'https://example.com/',
        cookies: [{ domain: 'example.com', name: 'sid', value: 'v', path: '/' }],
      });
      loadPopupFixture();
      await boot();
      document.querySelector<HTMLButtonElement>('button.scm-row')!.click();
      const editForm = document.querySelector('form.scm-editor') as HTMLFormElement;
      expect(labelContentModelViolations(editForm)).toEqual([]);

      clearEditorDraft();
      (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
      const createForm = document.querySelector('form.scm-editor') as HTMLFormElement;
      expect(labelContentModelViolations(createForm)).toEqual([]);
    },
  );

  it('caption labels use label[for] and tools/switches live outside them (fixed WHATWG violations)', async () => {
    await boot();
    document.querySelector<HTMLButtonElement>('button.scm-row')!.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;

    // Zero content-model violations after the fieldRow restructure.
    expect(labelContentModelViolations(form)).toEqual([]);

    // The Value caption label uses label[for] and contains no tools.
    const valueCaption = Array.from(form.querySelectorAll('label')).find((l) => l.textContent === 'Value');
    expect(valueCaption).toBeDefined();
    expect(valueCaption?.getAttribute('for')).toBeTruthy();
    expect(valueCaption?.textContent).not.toContain('JSON');
    const textarea = form.querySelector('textarea') as HTMLTextAreaElement;
    expect(valueCaption?.getAttribute('for')).toBe(textarea.id);
    // Tools and preview are siblings of the caption label, not inside it.
    const valueField = textarea.closest('.scm-field') as HTMLElement;
    expect(valueField.querySelector('.scm-value-tools')).not.toBeNull();
    expect(valueCaption?.contains(valueField.querySelector('.scm-value-tools') as Node)).toBe(false);

    // The Expiration caption label uses label[for]; the Session switch is a
    // sibling, not a nested label.
    const expiryCaption = Array.from(form.querySelectorAll('label')).find(
      (l) => l.textContent === 'Expiration',
    );
    expect(expiryCaption?.getAttribute('for')).toBe(
      form.querySelector('input[type="datetime-local"]')?.id,
    );
    expect(expiryCaption?.querySelector('label')).toBeNull();
    const expiryField = (form.querySelector('input[type="datetime-local"]') as HTMLElement).closest('.scm-field') as HTMLElement;
    expect(expiryField.querySelector('.scm-switch')).not.toBeNull();
  });
});

// --------------------------------------------------------- contrast audit

describe('WCAG contrast audit (tokens parsed from src/styles/popup.css)', () => {
  it('extracts the full token set for both themes with 1:1 parity', () => {
    expect(LIGHT_VARS.size).toBeGreaterThanOrEqual(20);
    expect(DARK_VARS.size).toBe(LIGHT_VARS.size);
    expect([...LIGHT_VARS.keys()].sort()).toEqual([...DARK_VARS.keys()].sort());
    expect(LIGHT_VARS.get('surface')).toBe('#ffffff');
    expect(DARK_VARS.get('surface')).toBe('#1e1f20');
  });

  it('every audited text pair meets WCAG AA 4.5:1 in both themes', () => {
    for (const [themeName, vars] of [
      ['light', LIGHT_VARS],
      ['dark', DARK_VARS],
    ] as const) {
      for (const pair of TEXT_PAIRS) {
        const fg = vars.get(pair.fg);
        const bg = vars.get(pair.bg);
        expect(fg, `missing --scm-${pair.fg} in the ${themeName} block`).toBeDefined();
        expect(bg, `missing --scm-${pair.bg} in the ${themeName} block`).toBeDefined();
        const ratio = contrastRatio(fg!, bg!);
        const label = `${themeName} ${pair.fg} on ${pair.bg} (${pair.usage}) = ${ratio.toFixed(2)}:1`;
        // The light warning pair was fixed from #b06000 (4.34:1) to
        // #a35a00 (4.88:1) — every audited pair now clears AA uniformly.
        expect(ratio, label).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
      }
    }
  });

  it('the tiny (10px/600) badge pairs are held to 4.5:1 in both themes', () => {
    for (const [, vars] of [
      ['light', LIGHT_VARS],
      ['dark', DARK_VARS],
    ] as const) {
      // badge-blue (Secure / cross-domain / count pill / autofix chips)
      expect(contrastRatio(vars.get('on-primary-container')!, vars.get('primary-container')!))
        .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
      // badge-gray (Session / Domain)
      expect(
        contrastRatio(vars.get('on-surface-variant')!, vars.get('surface-container-highest')!),
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
      // badge-amber (HttpOnly) — fixed token passes AA in both themes.
      expect(contrastRatio(vars.get('warning')!, vars.get('warning-container')!))
        .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    }
  });

  it(
    'light --scm-warning on --scm-warning-container meets WCAG AA 4.5:1 (HttpOnly badge + validation warning)',
    () => {
      const ratio = contrastRatio(LIGHT_VARS.get('warning')!, LIGHT_VARS.get('warning-container')!);
      // 4.34:1 today. Suggested token: --scm-warning: #a35a00 → 4.88:1 on
      // #fef7e0 (same amber hue family; the dark-theme token #fdd663 already
      // passes at 8.94:1 and needs no change).
      expect(ratio).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    },
  );

  it('the dark warning pair passes AA with margin (8.94:1) — no dark-theme change needed', () => {
    const ratio = contrastRatio(DARK_VARS.get('warning')!, DARK_VARS.get('warning-container')!);
    expect(ratio).toBeGreaterThanOrEqual(8);
  });

  it('the snackbar inverse pairs pass AA in both themes', () => {
    expect(contrastRatio(LIGHT_VARS.get('inverse-on-surface')!, LIGHT_VARS.get('inverse-surface')!))
      .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    expect(contrastRatio(LIGHT_VARS.get('inverse-primary')!, LIGHT_VARS.get('inverse-surface')!))
      .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    expect(contrastRatio(DARK_VARS.get('inverse-on-surface')!, DARK_VARS.get('inverse-surface')!))
      .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    expect(contrastRatio(DARK_VARS.get('inverse-primary')!, DARK_VARS.get('inverse-surface')!))
      .toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  });
});

describe('popup.css layout constants', () => {
  it('body is the Google-standard 420px-wide popup, capped at 540px (as is #app)', () => {
    const sizedBody = bodyRules(POPUP_CSS).find((body) => /width:\s*420px/.test(body));
    expect(sizedBody).toBeDefined();
    expect(sizedBody!).toMatch(/max-height:\s*540px/);

    const appBlock = extractBlock(POPUP_CSS, '#app');
    expect(appBlock).not.toBeNull();
    expect(appBlock!).toMatch(/max-height:\s*540px/);
  });
});
