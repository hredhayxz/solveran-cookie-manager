import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { installChromeMock } from '../mocks/chrome';

/**
 * QA review suite: Material-3 / Chrome-UX product-spec compliance for the
 * popup UI milestone (read-only review — no source changes).
 *
 * Conventions in this file:
 *  - Green `it('DEFECT: …')` blocks pin CURRENT behavior that deviates from
 *    the product spec, each with a `// DEFECT:` comment citing the source
 *    location. They document deviations without breaking the suite.
 *  - `it.fails(...)` blocks demonstrate the spec-correct behavior the source
 *    does not deliver (expected failures — the suite stays green).
 *  - Plain green blocks pin spec-COMPLIANT behavior so regressions in
 *    compliant areas are caught too.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

function cssText(): string {
  return readFileSync(join(process.cwd(), 'src/styles/popup.css'), 'utf8');
}

function rowButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-row'));
}

function expandedForm(): HTMLFormElement {
  return document.querySelector('form.scm-editor') as HTMLFormElement;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ------------------------------------------------------------- contrast math

function lin(c: number): number {
  c /= 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function lum(hex: string): number {
  const n = hex.replace('#', '');
  return (
    0.2126 * lin(parseInt(n.slice(0, 2), 16)) +
    0.7152 * lin(parseInt(n.slice(2, 4), 16)) +
    0.0722 * lin(parseInt(n.slice(4, 6), 16))
  );
}
function contrast(fg: string, bg: string): number {
  const a = lum(fg);
  const b = lum(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
/** Every hex value assigned to `name:` in the stylesheet, in file order
 *  (first = light block, last = dark block). */
function cssVarValues(css: string, name: string): string[] {
  const re = new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})`, 'g');
  return [...css.matchAll(re)].map((m) => m[1]!.toLowerCase());
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('viewport & motion tokens (spec §1, §4)', () => {
  it('pins the 420px fixed width and 540px max height popup viewport', () => {
    const css = cssText();
    expect(css).toMatch(/body\s*\{[^}]*width:\s*420px/);
    expect(css).toMatch(/body\s*\{[^}]*max-height:\s*540px/);
    expect(css).toMatch(/#app\s*\{[^}]*max-height:\s*540px/);
  });

  it('pins the 150ms cubic-bezier(0.2, 0, 0, 1) motion tokens', () => {
    const css = cssText();
    // Accordion (popup.css:341-347), chevron (:314-317), switch track/thumb
    // (:454-473), snackbar (:589-612).
    expect(css).toMatch(/grid-template-rows 150ms cubic-bezier\(0\.2, 0, 0, 1\)/);
    expect(css).toMatch(/transition: transform 150ms cubic-bezier\(0\.2, 0, 0, 1\)/);
    expect(css).toMatch(/opacity 150ms cubic-bezier\(0\.2, 0, 0, 1\)/);
  });

  it('pins the 2px focus-visible ring token (spec §4)', () => {
    expect(cssText()).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--scm-primary\)/);
  });

  // Fixed: the unlayered `outline: none` rules are gone — the @layer base
  // :focus-visible ring (2px primary) applies to search and editor inputs.
  it('text inputs do not suppress the :focus-visible ring', () => {
    const css = cssText();
    expect(css).not.toMatch(/\.scm-search:focus\s*\{[^}]*outline:\s*none/);
    expect(css).not.toMatch(/\.scm-input:focus\s*\{[^}]*outline:\s*none/);
  });
});

describe('theme palette tokens (spec §2)', () => {
  it('defines the spec palette hexes exactly, light and dark', () => {
    const css = cssText();
    expect(cssVarValues(css, '--scm-surface')).toEqual(['#ffffff', '#1e1f20']);
    expect(cssVarValues(css, '--scm-surface-container')).toEqual(['#f8f9fa', '#28292a']);
    expect(cssVarValues(css, '--scm-on-surface')).toEqual(['#1f1f1f', '#e3e3e3']);
    expect(cssVarValues(css, '--scm-primary')).toEqual(['#0b57d0', '#a8c7fa']);
    expect(cssVarValues(css, '--scm-border')).toEqual(['#dadce0', '#444746']);
  });

  it('pins the light/dark warning token pair as actually used by badges + validation', () => {
    const css = cssText();
    // .scm-badge-amber (popup.css:331-334) and .scm-validation-warning
    // (popup.css:502-508) both render --scm-warning text on
    // --scm-warning-container.
    expect(css).toMatch(/\.scm-badge-amber\s*\{[^}]*color:\s*var\(--scm-warning\)/);
    expect(css).toMatch(/\.scm-validation-warning\s*\{[^}]*color:\s*var\(--scm-warning\)/);
    // Dark pair passes AA comfortably.
    const darkWarning = cssVarValues(css, '--scm-warning').at(-1)!;
    const darkContainer = cssVarValues(css, '--scm-warning-container').at(-1)!;
    expect(contrast(darkWarning, darkContainer)).toBeGreaterThanOrEqual(4.5);
  });

  // Fixed: the light warning token was darkened from #b06000 (4.34:1) to
  // #a35a00 (4.88:1 on its container) so HttpOnly badges and validation
  // warnings clear the AA minimum in both themes.
  it('light theme warning-on-warning-container text meets WCAG AA (>= 4.5:1)', () => {
    const css = cssText();
    const warning = cssVarValues(css, '--scm-warning')[0]!;
    const container = cssVarValues(css, '--scm-warning-container')[0]!;
    expect(warning).toBe('#a35a00');
    expect(container).toBe('#fef7e0');
    expect(contrast(warning, container)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('typography tokens (spec §3: 12px mono for names/values/domains/timestamps)', () => {
  // Fixed: row value/meta/preview render at 12px and the meta line carries
  // the mono token (which the row domain and expiry inherit).
  it('row value/domain/expiry/preview use 12px monospace per spec §3', () => {
    const css = cssText();
    expect(css).toMatch(/\.scm-row-value\s*\{[^}]*font-size:\s*12px/);
    expect(css).toMatch(/\.scm-row-meta\s*\{[^}]*font-size:\s*12px/);
    expect(css).toMatch(/\.scm-row-meta\s*\{[^}]*font-family:\s*var\(--font-mono\)/);
    expect(css).toMatch(/\.scm-preview\s*\{[^}]*font-size:\s*12px/);
  });
});

describe('keyboard focus survives full re-renders (spec §4)', () => {
  it('keeps focus on the row header after expanding/collapsing', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc' }],
    });
    loadPopupFixture();
    await boot();
    const row = rowButtons()[0]!;
    const key = row.getAttribute('data-cookie-key')!;
    row.focus();
    expect(document.activeElement).toBe(row);
    row.click();
    // list.ts:88-106 rebuilds every <li> (container.textContent = ''), so the
    // focused button is destroyed. A compliant UI moves focus to its successor.
    const rerendered = rowButtons().find((r) => r.getAttribute('data-cookie-key') === key)!;
    expect(document.activeElement).toBe(rerendered);
  });

  // Fixed: renderCookieList captures the focused row's identity before the
  // rebuild and re-focuses its successor (WCAG 2.4.3/2.4.7).
  it('focus moves to the rebuilt row button, never <body>', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc' }],
    });
    loadPopupFixture();
    await boot();
    const row = rowButtons()[0]!;
    row.focus();
    row.click();
    expect(rowButtons()).toHaveLength(1);
    const rerendered = rowButtons()[0]!;
    expect(rerendered).not.toBe(row);
    expect(document.activeElement).toBe(rerendered);
  });

  it('keeps focus on the theme switcher after switching modes', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    const dark = document.querySelector<HTMLButtonElement>('.scm-theme-btn[data-theme-mode="dark"]')!;
    dark.focus();
    expect(document.activeElement).toBe(dark);
    dark.click();
    // main.ts:217-237 rebuilds the switcher (textContent = '') on every mode
    // change, destroying the focused button.
    const rerendered = document.querySelector<HTMLButtonElement>('.scm-theme-btn[data-theme-mode="dark"]')!;
    expect(document.activeElement).toBe(rerendered);
  });

  // Fixed: renderThemeSwitcher restores focus to the same data-theme-mode.
  it('focus stays on the same theme button across the switcher rebuild', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    const dark = document.querySelector<HTMLButtonElement>('.scm-theme-btn[data-theme-mode="dark"]')!;
    dark.focus();
    dark.click();
    await flush();
    const rerendered = document.querySelector<HTMLButtonElement>('.scm-theme-btn[data-theme-mode="dark"]')!;
    expect(rerendered).not.toBe(dark);
    expect(document.activeElement).toBe(rerendered);
  });
});

describe('editor drafts survive re-renders (spec §5)', () => {
  function seeded(): void {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/' },
        { domain: '.example.com', name: 'prefs', value: 'dark', path: '/' },
      ],
    });
    loadPopupFixture();
  }

  it('creation drawer keeps the typed value when the search filter re-renders', async () => {
    seeded();
    await boot();
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    const form = expandedForm();
    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.value = 'half typed payload';
    valueArea.dispatchEvent(new Event('input'));
    expect(valueArea.value).toBe('half typed payload');
    // Typing in the search box (main.ts:336-338) sets store.query → full
    // render → renderCookieList (list.ts:97-101) rebuilds the drawer from a
    // blank form. A compliant drawer keeps the in-progress draft.
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'sid';
    search.dispatchEvent(new Event('input'));
    const form2 = expandedForm();
    expect((form2.querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'half typed payload',
    );
  });

  // Fixed: editor drafts persist in a module-level cache keyed by row
  // identity and are rehydrated on rebuild; cancel/save/clear invalidate.
  it('the creation draft survives a search re-render', async () => {
    seeded();
    await boot();
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    const valueArea = expandedForm().querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.value = 'half typed payload';
    valueArea.dispatchEvent(new Event('input'));
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'sid';
    search.dispatchEvent(new Event('input'));
    expect((expandedForm().querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe(
      'half typed payload',
    );
    // Cancel discards the draft.
    (expandedForm().querySelector('button.scm-btn-ghost') as HTMLButtonElement).click();
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    expect((expandedForm().querySelector('textarea[name="value"]') as HTMLTextAreaElement).value).toBe('');
  });

  it('an unsaved expanded-row edit survives a search re-render', async () => {
    seeded();
    await boot();
    rowButtons()
      .find((r) => r.getAttribute('data-cookie-key') === '0|example.com|/|sid')!
      .click();
    const valueArea = expandedForm().querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.value = 'unsaved edit';
    valueArea.dispatchEvent(new Event('input'));
    const search = document.querySelector('#search-input') as HTMLInputElement;
    search.value = 'sid';
    search.dispatchEvent(new Event('input'));
    const rebuilt = expandedForm().querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    expect(rebuilt.value).toBe('unsaved edit');
  });
});

describe('editor field wiring (spec §5)', () => {
  function singleHostOnlyCookie(): void {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/' }],
    });
    loadPopupFixture();
  }

  function flagInput(form: HTMLFormElement, labelPrefix: string): HTMLInputElement {
    const row = form.querySelector('.scm-flags-row') as HTMLElement;
    for (const input of Array.from(row.querySelectorAll<HTMLInputElement>('input'))) {
      const label = input.closest('label')?.textContent ?? '';
      if (label.startsWith(labelPrefix)) return input;
    }
    throw new Error(`switch "${labelPrefix}" not found`);
  }

  it('keeps Name read-only on edit and editable on creation (spec §5)', async () => {
    singleHostOnlyCookie();
    await boot();
    rowButtons()[0]!.click();
    expect((expandedForm().querySelector('input[name="name"]') as HTMLInputElement).disabled).toBe(
      true,
    );
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    expect((expandedForm().querySelector('input[name="name"]') as HTMLInputElement).disabled).toBe(
      false,
    );
  });

  it('renders exactly the four SameSite values and auto-enforces Secure for None', async () => {
    singleHostOnlyCookie();
    await boot();
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    const select = expandedForm().querySelector('select[name="sameSite"]') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual([
      'no_restriction',
      'lax',
      'strict',
      'unspecified',
    ]);
    select.value = 'no_restriction';
    select.dispatchEvent(new Event('change'));
    expect(flagInput(expandedForm(), 'Secure').checked).toBe(true);
  });

  // DEFECT: editor.ts:22 documents "Host-only cookies hide the domain
  // input", but the input is never disabled at render time — only the Host
  // only switch's onChange (editor.ts:335-339) and the autofix path
  // (editor.ts:401) touch `disabled`. Both on EDIT of a host-only cookie and
  // in the creation drawer (blankForm defaults hostOnly: true) the field is
  // left editable.
  it('the Domain input is disabled while the Host only switch is ON (edit and create)', async () => {
    singleHostOnlyCookie();
    await boot();
    rowButtons()[0]!.click();
    const form = expandedForm();
    expect(flagInput(form, 'Host only').checked).toBe(true);
    expect((form.querySelector('input[name="domain"]') as HTMLInputElement).disabled).toBe(true);
    // Unchecking re-enables it; checking again disables it.
    flagInput(form, 'Host only').click();
    expect((form.querySelector('input[name="domain"]') as HTMLInputElement).disabled).toBe(false);
    flagInput(form, 'Host only').click();
    expect((form.querySelector('input[name="domain"]') as HTMLInputElement).disabled).toBe(true);
    // The creation drawer (host-only by default) starts disabled too.
    (document.querySelector('#add-cookie-btn') as HTMLButtonElement).click();
    const createForm = expandedForm();
    expect(flagInput(createForm, 'Host only').checked).toBe(true);
    expect((createForm.querySelector('input[name="domain"]') as HTMLInputElement).disabled).toBe(
      true,
    );
  });
});

describe('value tools (spec §5: JSON pretty-print / URL-decode previews)', () => {
  it('preview miss-styling tracks the fresh preview text', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', secure: true, path: '/' }],
    });
    loadPopupFixture();
    await boot();
    rowButtons()[0]!.click();
    const form = expandedForm();
    const jsonBtn = form.querySelector('.scm-tool-btn') as HTMLButtonElement;
    jsonBtn.click();
    const preview = form.querySelector('pre.scm-preview') as HTMLElement;
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toBe('(value is not a JSON object or array)');
    // The miss message is styled as a miss on first open (fresh-text check).
    expect(preview.classList.contains('scm-preview-miss')).toBe(true);
    // Typing a VALID JSON value while the preview is open restyles it.
    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    valueArea.value = '{"a":1}';
    valueArea.dispatchEvent(new Event('input'));
    expect(preview.textContent).toContain('"a": 1');
    expect(preview.classList.contains('scm-preview-miss')).toBe(false);
  });
});
