/**
 * QA attack suite for the popup render pipeline (src/popup/{main,list,editor,dom}.ts):
 * XSS through the full boot() flow and rendering robustness against hostile shapes.
 *
 * Conventions (mirrors the other qa-*.test.ts files):
 *  - Passing tests pin CURRENT behavior; a comment naming the defect (with
 *    file:line into the source) marks pins that document a bug.
 *  - `it.fails` canaries mark demonstrated source bugs: they fail today (and
 *    keep the suite green) and must be flipped to plain `it` once the source
 *    is fixed.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { renderEditorCard, type EditorCallbacks } from '../../src/popup/editor';
import { cookieKey } from '../../src/popup/store';
import { exportJsonCookies, importCookies } from '../../src/services/importExportService';
import { resolveTabUrl } from '../../src/services/tabContext';
import { installChromeMock } from '../mocks/chrome';
import type { ScmCookie } from '../../src/services/types';

// ---------------------------------------------------------------- payloads

const XSS_IMG_NAME = '<img src=x onerror=window.__pwned=1>';
const XSS_SCRIPT_NAME = '<script>window.__pwned=1</script>';
const XSS_TEXTAREA_BREAKOUT_VALUE = '</textarea><img src=x>';
const XSS_SVG_VALUE = '<svg onload=window.__pwned=1>';
// Backticks + a ${...} interpolation-shaped payload (literal text in JS source).
const XSS_TEMPLATE_NAME = '`x${constructor}`';
const XSS_ATTR_DOUBLE = '"><img src=x onerror=window.__pwned=1>';
const XSS_ATTR_SINGLE = "'><img src=x onerror=window.__pwned=1>";

const NOW_MS = 1_700_000_000_000;

// ----------------------------------------------------------------- helpers

const globals = globalThis as unknown as Record<string, unknown>;

function pwned(): unknown {
  return globals['__pwned'];
}

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

/** Elements that must never exist as the result of rendering cookie data. */
function hostileElements(): Element[] {
  const app = document.querySelector('#app');
  if (!app) return [];
  return Array.from(
    app.querySelectorAll('img, script, iframe, object, embed, svg[onload], [onerror], [onload]'),
  );
}

function rows(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('button.scm-row'));
}

function rowByKey(key: string): HTMLButtonElement | null {
  return rows().find((r) => r.getAttribute('data-cookie-key') === key) ?? null;
}

function keyOf(name: string, domain = 'example.com', path = '/'): string {
  return cookieKey({ storeId: '0', domain, path, name });
}

function rowText(row: HTMLElement, selector: string): string {
  return row.querySelector(selector)?.textContent ?? '';
}

function scmCookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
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

const OK_CTX = resolveTabUrl('https://example.com/');

function editorCallbacks(overrides: Partial<EditorCallbacks> = {}): EditorCallbacks {
  return {
    ctx: OK_CTX,
    onToggle: () => {},
    onSave: () => {},
    onDelete: () => {},
    onCancel: () => {},
    ...overrides,
  };
}

/** The first tool button is the JSON preview toggle; the second is Decode. */
function jsonToolButton(root: HTMLElement): HTMLButtonElement {
  return root.querySelectorAll('button.scm-tool-btn')[0] as HTMLButtonElement;
}

function decodeToolButton(root: HTMLElement): HTMLButtonElement {
  return root.querySelectorAll('button.scm-tool-btn')[1] as HTMLButtonElement;
}

beforeEach(() => {
  delete globals['__pwned'];
});

// ------------------------------------------------- XSS through full boot()

describe('XSS payloads through the full boot() render pipeline', () => {
  it('renders an <img onerror> payload NAME as inert text (no element injection anywhere)', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: XSS_IMG_NAME, value: 'v1' }],
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    const row = rowByKey(keyOf(XSS_IMG_NAME));
    expect(row).not.toBeNull();
    // The payload is the row's TEXT CONTENT — it was never parsed into markup.
    expect(rowText(row!, '.scm-row-name')).toBe(XSS_IMG_NAME);
    // The hostile name also flows into the row identity attribute; setAttribute keeps it inert.
    expect(row!.getAttribute('data-cookie-key')).toBe(keyOf(XSS_IMG_NAME));
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('1');
  });

  it('renders a <script> payload NAME as inert text — the script never runs', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: XSS_SCRIPT_NAME, value: 'v2' }],
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    const row = rowByKey(keyOf(XSS_SCRIPT_NAME));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe(XSS_SCRIPT_NAME);
  });

  it('renders "</textarea><img src=x>" and "<svg onload=...>" VALUES as inert text', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'breakout', value: XSS_TEXTAREA_BREAKOUT_VALUE },
        { domain: 'example.com', name: 'svgload', value: XSS_SVG_VALUE },
      ],
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    expect(rowText(rowByKey(keyOf('breakout'))!, '.scm-row-value')).toBe(XSS_TEXTAREA_BREAKOUT_VALUE);
    expect(rowText(rowByKey(keyOf('svgload'))!, '.scm-row-value')).toBe(XSS_SVG_VALUE);
  });

  it('keeps backtick/${constructor} and quote attribute-breakout payloads inert across the whole document', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: XSS_TEMPLATE_NAME, value: 'v3' },
        { domain: 'example.com', name: 'q"attr', value: XSS_ATTR_DOUBLE },
        { domain: 'example.com', name: "s'attr", value: XSS_ATTR_SINGLE },
      ],
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    expect(rowText(rowByKey(keyOf(XSS_TEMPLATE_NAME))!, '.scm-row-name')).toBe(XSS_TEMPLATE_NAME);
    expect(rowText(rowByKey(keyOf('q"attr'))!, '.scm-row-value')).toBe(XSS_ATTR_DOUBLE);
    expect(rowText(rowByKey(keyOf("s'attr"))!, '.scm-row-value')).toBe(XSS_ATTR_SINGLE);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('3');
  });

  it('combined assault: every payload seeded at once leaves zero injected elements', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: XSS_IMG_NAME, value: XSS_TEXTAREA_BREAKOUT_VALUE },
        { domain: 'example.com', name: XSS_SCRIPT_NAME, value: XSS_SVG_VALUE },
        { domain: 'example.com', name: XSS_TEMPLATE_NAME, value: XSS_ATTR_DOUBLE },
        { domain: 'example.com', name: '\u202Eevil\u200Fname', value: XSS_ATTR_SINGLE },
        { domain: 'example.com', name: '🍪cookie', value: '</pre><img src=x onerror=window.__pwned=1>' },
      ],
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    expect(rows()).toHaveLength(5);
    expect(rowText(rowByKey(keyOf(XSS_IMG_NAME))!, '.scm-row-name')).toBe(XSS_IMG_NAME);
    expect(rowText(rowByKey(keyOf(XSS_SCRIPT_NAME))!, '.scm-row-value')).toBe(XSS_SVG_VALUE);
    expect(rowText(rowByKey(keyOf(XSS_TEMPLATE_NAME))!, '.scm-row-value')).toBe(XSS_ATTR_DOUBLE);
    expect(rowText(rowByKey(keyOf('\u202Eevil\u200Fname'))!, '.scm-row-value')).toBe(XSS_ATTR_SINGLE);
    expect(rowText(rowByKey(keyOf('🍪cookie'))!, '.scm-row-value')).toBe(
      '</pre><img src=x onerror=window.__pwned=1>',
    );
  });
});

// -------------------------------------------- XSS through the editor card

describe('XSS payloads through the editor card', () => {
  it('boot pipeline: opening the hostile row keeps the textarea value, aria-label, and JSON preview miss inert', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: XSS_SCRIPT_NAME, value: XSS_TEXTAREA_BREAKOUT_VALUE }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf(XSS_SCRIPT_NAME))!;
    row.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;
    expect(form).not.toBeNull();
    expect(document.querySelectorAll('form.scm-editor')).toHaveLength(1);

    // The raw payload reaches the textarea as a VALUE, not as parsed markup.
    const valueArea = form.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    expect(valueArea.value).toBe(XSS_TEXTAREA_BREAKOUT_VALUE);
    const nameInput = form.querySelector('input[name="name"]') as HTMLInputElement;
    expect(nameInput.value).toBe(XSS_SCRIPT_NAME);
    expect(nameInput.disabled).toBe(true); // read-only on edit
    expect(form.getAttribute('aria-label')).toBe(`Edit cookie ${XSS_SCRIPT_NAME}`);
    expect(form.querySelector('img, script')).toBeNull();

    // JSON preview miss path: the fallback message itself is text content.
    jsonToolButton(form).click();
    const preview = form.querySelector('pre.scm-preview') as HTMLElement;
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toBe('(value is not a JSON object or array)');
    expect(preview.querySelector('img, script')).toBeNull();
    expect(pwned()).toBeUndefined();
  });

  it('boot pipeline: JSON preview of a JSON value carrying markup renders the markup as text', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        {
          domain: 'example.com',
          name: 'jsony',
          value: '{"session":"<img src=x onerror=window.__pwned=1>"}',
        },
      ],
    });
    loadPopupFixture();
    await boot();

    rowByKey(keyOf('jsony'))!.click();
    const form = document.querySelector('form.scm-editor') as HTMLFormElement;
    jsonToolButton(form).click();
    const preview = form.querySelector('pre.scm-preview') as HTMLElement;
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toContain('<img src=x onerror=window.__pwned=1>');
    expect(preview.querySelector('img, script')).toBeNull();
    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
  });

  it('renderEditorCard: decode preview renders percent-encoded markup as text; malformed encoding shows the miss message', () => {
    const encoded = '%3Cimg%20src%3Dx%20onerror%3Dwindow.__pwned%3D1%3E';
    const root = renderEditorCard(scmCookie({ name: 'enc', value: encoded }), editorCallbacks());
    decodeToolButton(root).click();
    const preview = root.querySelector('pre.scm-preview') as HTMLElement;
    expect(preview.hidden).toBe(false);
    expect(preview.textContent).toBe('<img src=x onerror=window.__pwned=1>');
    expect(root.querySelector('img, script')).toBeNull();

    const bad = renderEditorCard(scmCookie({ name: 'bad', value: '%' }), editorCallbacks());
    decodeToolButton(bad).click();
    expect((bad.querySelector('pre.scm-preview') as HTMLElement).textContent).toBe(
      '(malformed percent-encoding)',
    );
    expect(bad.querySelector('img, script')).toBeNull();
  });

  it('renderEditorCard: a hostile NAME lives in the read-only input and the aria-label attribute verbatim', () => {
    const root = renderEditorCard(
      scmCookie({ name: XSS_IMG_NAME, value: XSS_TEXTAREA_BREAKOUT_VALUE }),
      editorCallbacks(),
    );
    const nameInput = root.querySelector('input[name="name"]') as HTMLInputElement;
    expect(nameInput.value).toBe(XSS_IMG_NAME);
    expect(root.getAttribute('aria-label')).toBe(`Edit cookie ${XSS_IMG_NAME}`);
    expect(root.querySelectorAll('img, script, svg[onload], [onerror], [onload]')).toHaveLength(0);
    expect(pwned()).toBeUndefined();
  });

  // DEFECT (source): src/popup/editor.ts:210 — refreshPreview() reads
  // previewOut.textContent to decide the 'scm-preview-miss' class BEFORE
  // writing the new preview text into it, so the class (styled italic at
  // src/styles/popup.css:427) always lags one render behind: a miss on first
  // open is unstyled, and a subsequent SUCCESSFUL preview wrongly inherits
  // the miss styling.
  it(
    'the JSON preview miss styling (scm-preview-miss) applies on first open', () => {
      const root = renderEditorCard(scmCookie({ name: 'plain', value: 'not-json' }), editorCallbacks());
      jsonToolButton(root).click();
      const preview = root.querySelector('pre.scm-preview') as HTMLElement;
      expect(preview.textContent).toBe('(value is not a JSON object or array)');
      expect(preview.classList.contains('scm-preview-miss')).toBe(true); // fails today: class absent
    },
  );

  it('the miss class tracks the FRESH preview text: a successful decode after a miss drops the styling', () => {
    const root = renderEditorCard(scmCookie({ name: 'plain', value: 'not-json' }), editorCallbacks());
    jsonToolButton(root).click(); // miss text written AND styled (fixed)
    const preview = root.querySelector('pre.scm-preview') as HTMLElement;
    expect(preview.classList.contains('scm-preview-miss')).toBe(true);
    decodeToolButton(root).click(); // successful decode — styling clears with the fresh text
    expect(preview.textContent).toBe('not-json');
    expect(preview.classList.contains('scm-preview-miss')).toBe(false);
  });
});

// ------------------------------------- export → import → re-render pipeline

describe('export → import → re-render round trip with hostile payloads', () => {
  // Names must pass the engine's import validation (no whitespace, "=" or
  // ";") so the batch actually re-imports; the values carry the raw payloads.
  // The "=" name variant is covered by the rejection pin below.
  const hostileBatch = [
    scmCookie({ name: '<script>window.__pwned(1)</script>', value: XSS_TEXTAREA_BREAKOUT_VALUE }),
    scmCookie({ name: XSS_TEMPLATE_NAME, value: XSS_SVG_VALUE }),
    scmCookie({ name: 'q"attr', value: XSS_ATTR_DOUBLE }),
    scmCookie({ name: '\u202Espoofed\u200Fname', value: '<b>bold</b>' }),
    scmCookie({ name: '🍪cookie', value: '🎉=🚀' }),
  ];

  function importHostileBatch() {
    const text = exportJsonCookies(hostileBatch);
    const batch = importCookies(text, { nowMs: NOW_MS });
    return { text, batch };
  }

  it('exportJsonCookies → importCookies round-trips hostile payloads byte-for-byte', () => {
    const { batch } = importHostileBatch();
    expect(batch.format).toBe('json');
    expect(batch.errors).toEqual([]);
    expect(batch.cookies).toHaveLength(hostileBatch.length);
    // String equality implies UTF-8 byte equality: nothing was transformed,
    // truncated, or decoded along the way.
    expect(batch.cookies.map((c) => `${c.name}\u0000${c.value}`).sort()).toEqual(
      hostileBatch.map((c) => `${c.name}\u0000${c.value}`).sort(),
    );
  });

  it('the exported JSON text keeps quote-bearing values as JSON string escapes', () => {
    const { text } = importHostileBatch();
    // The quote-bearing value must survive as a JSON string escape, not break
    // out of its own string literal (which would corrupt the batch shape).
    expect(text).toContain('\\"');
    for (const line of text.split('\n')) {
      if (line.includes('"value"')) {
        // Each member line must itself be well-formed JSON (`{ "value": "…" }`).
        expect(() => JSON.parse(`{${line.replace(/,$/, '')}}`)).not.toThrow();
      }
    }
  });

  it('pins current behavior: a jar cookie whose NAME contains "=" cannot re-import — the engine reports it as a per-item error, never silent loss', () => {
    // XSS_IMG_NAME ('<img src=x onerror=window.__pwned=1>') exists in the jar
    // (the listing/render path does no name validation), but the validated
    // import path correctly refuses it per RFC 6265 token rules.
    const text = exportJsonCookies([scmCookie({ name: XSS_IMG_NAME, value: 'v' })]);
    const batch = importCookies(text, { nowMs: NOW_MS });
    expect(batch.format).toBe('json');
    expect(batch.cookies).toHaveLength(0);
    expect(batch.errors).toEqual([
      { index: 0, message: 'Cookie name must not contain whitespace, "=", or ";".' },
    ]);
  });

  it('re-rendering the imported hostile batch through boot() keeps every payload inert', async () => {
    const { batch } = importHostileBatch();
    expect(batch.errors).toEqual([]);

    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: batch.cookies.map((c) => ({
        domain: c.domain,
        name: c.name,
        value: c.value,
        path: c.path,
        hostOnly: c.hostOnly,
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite,
      })),
    });
    loadPopupFixture();
    await boot();

    expect(pwned()).toBeUndefined();
    expect(hostileElements()).toEqual([]);
    expect(rows()).toHaveLength(batch.cookies.length);
    for (const cookie of batch.cookies) {
      const row = rowByKey(
        cookieKey({ storeId: cookie.storeId, domain: cookie.domain, path: cookie.path, name: cookie.name }),
      );
      expect(row).not.toBeNull();
      expect(rowText(row!, '.scm-row-name')).toBe(cookie.name);
      expect(rowText(row!, '.scm-row-value')).toBe(cookie.value);
    }
  });
});

// ------------------------- trusted static SVGs: element vs literal text

describe('trusted static SVGs render as elements, not literal markup text', () => {
  async function bootWithSid(): Promise<void> {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc' }],
    });
    loadPopupFixture();
    await boot();
  }

  it('the row chevron renders as a real SVG element (parsed via svgNode, class intact for the rotation animation)', async () => {
    await bootWithSid();
    const wrap = document.querySelector('.scm-chevron-wrap') as HTMLElement;
    expect(wrap).not.toBeNull();
    const svg = wrap.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.classList.contains('scm-chevron')).toBe(true);
    // No raw markup ever leaks as text.
    expect(wrap.textContent).not.toContain('<svg');
  });

  it('theme switcher icons render as real SVG elements inside each button', async () => {
    await bootWithSid();
    const buttons = Array.from(document.querySelectorAll('button.scm-theme-btn'));
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.textContent).not.toContain('<svg');
    }
  });
});

// ------------------------------------------------- rendering robustness

describe('rendering robustness', () => {
  it('renders a 100KB value completely and quickly; the editor keeps it intact', async () => {
    const big = 'A'.repeat(100_000);
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'big', value: big }],
    });
    loadPopupFixture();
    const started = performance.now();
    await boot();
    const elapsedMs = performance.now() - started;

    const row = rowByKey(keyOf('big'))!;
    expect(row).not.toBeNull();
    // textContent preserves the full payload (the CSS ellipsis is visual only).
    expect(rowText(row, '.scm-row-value')).toBe(big);
    expect(rowText(row, '.scm-row-value')).toHaveLength(100_000);
    expect(elapsedMs).toBeLessThan(1000);

    row.click();
    const valueArea = document.querySelector('textarea[name="value"]') as HTMLTextAreaElement;
    expect(valueArea.value).toBe(big);
    expect(valueArea.value).toHaveLength(100_000);
  }, 10_000);

  it('renders a 300-character name in the row, the identity attribute, and the editor', async () => {
    const long = 'k'.repeat(300);
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: long, value: 'v' }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf(long));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe(long);
    expect(row!.getAttribute('data-cookie-key')).toBe(keyOf(long));
    row!.click();
    const nameInput = document.querySelector('input[name="name"]') as HTMLInputElement;
    expect(nameInput.value).toBe(long);
    expect(nameInput.value).toHaveLength(300);
  });

  it('preserves newlines and tabs inside a hostile name as text content', async () => {
    const name = '\n\t<img\tsrc=x onerror=window.__pwned=1>\n';
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name, value: 'v' }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf(name));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe(name);
    expect(hostileElements()).toEqual([]);
    expect(pwned()).toBeUndefined();
  });

  it('renders emoji names and values verbatim', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: '🍪sid', value: '🎉=🚀🍪' }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf('🍪sid'));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe('🍪sid');
    expect(rowText(row!, '.scm-row-value')).toBe('🎉=🚀🍪');
  });

  it('renders RTL/bidi control characters as text and surfaces the engine warning as text', async () => {
    const name = '\u202Egnp.exe\u200Fspoof';
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name, value: 'v' }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf(name));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe(name);

    row!.click();
    const nameInput = document.querySelector('input[name="name"]') as HTMLInputElement;
    expect(nameInput.value).toBe(name);
    const warnings = Array.from(document.querySelectorAll('.scm-validation-warning')).map(
      (w) => w.textContent,
    );
    expect(warnings).toContain('Name contains zero-width or bidirectional format characters.');
    // The warning text is inert content, never markup.
    expect(document.querySelectorAll('#app img, #app script')).toHaveLength(0);
  });

  it('renders an unrepresentable expiration epoch as "invalid date" text instead of crashing', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'huge', value: 'v', expirationDate: 1e21 }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf('huge'));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-expiry')).toBe('invalid date');
    expect(rows()).toHaveLength(1);
  });

  it('renders placeholder text for an empty name and an empty value', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: '', value: '' }],
    });
    loadPopupFixture();
    await boot();

    const row = rowByKey(keyOf(''));
    expect(row).not.toBeNull();
    expect(rowText(row!, '.scm-row-name')).toBe('(unnamed)');
    expect(rowText(row!, '.scm-row-value')).toBe('(empty)');
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('1');

    // The editor still opens and reports the engine error as plain text.
    row!.click();
    const errors = Array.from(document.querySelectorAll('.scm-validation-error')).map(
      (e) => e.textContent,
    );
    expect(errors).toContain('Cookie name is required.');
  });

  it('renders a 200-cookie list with every row present (perf sanity)', async () => {
    const cookies = Array.from({ length: 200 }, (_, i) => ({
      domain: 'example.com',
      name: `c${String(i).padStart(3, '0')}`,
      value: `v${i}`,
    }));
    installChromeMock({ activeTabUrl: 'https://example.com/', cookies });
    loadPopupFixture();
    const started = performance.now();
    await boot();
    const elapsedMs = performance.now() - started;

    expect(rows()).toHaveLength(200);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('200');
    expect(rowText(rows()[0]!, '.scm-row-name')).toBe('c000');
    expect(rowText(rows()[199]!, '.scm-row-name')).toBe('c199');
    expect(rowText(rows()[100]!, '.scm-row-value')).toBe('v100');
    expect(elapsedMs).toBeLessThan(2000);
  }, 10_000);

  it('50 rapid expand/collapse toggles never duplicate the editor (0 or 1 form at all times)', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [
        { domain: 'example.com', name: 'alpha', value: '1' },
        { domain: 'example.com', name: 'beta', value: '2' },
        { domain: 'example.com', name: 'gamma', value: '3' },
      ],
    });
    loadPopupFixture();
    await boot();
    expect(rows()).toHaveLength(3);

    for (let i = 0; i < 50; i++) {
      // Every render rebuilds the rows — re-query the live header each click.
      const header = rowByKey(keyOf('beta'))!;
      header.click();
      const forms = document.querySelectorAll('form.scm-editor');
      expect([0, 1]).toContain(forms.length);
      // No duplicated editor forms or value textareas anywhere in the DOM.
      expect(document.querySelectorAll('textarea[name="value"]')).toHaveLength(forms.length);
      const liveHeader = rowByKey(keyOf('beta'))!;
      expect(liveHeader.getAttribute('aria-expanded')).toBe(i % 2 === 0 ? 'true' : 'false');
      if (forms.length === 1) {
        // The single editor lives inside the clicked row's <li>.
        expect(forms[0]!.closest('li')?.contains(liveHeader)).toBe(true);
      }
    }
    // 50 toggles (even count) → fully collapsed.
    expect(document.querySelectorAll('form.scm-editor')).toHaveLength(0);
    rowByKey(keyOf('beta'))!.click();
    expect(document.querySelectorAll('form.scm-editor')).toHaveLength(1);
  });

  it('every rendered SVG icon in the popup uses the real SVG XML namespace', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    const svgs = Array.from(document.querySelectorAll('svg'));
    expect(svgs.length).toBeGreaterThanOrEqual(5); // brand + 3 theme icons + lock + chevron
    for (const svg of svgs) {
      expect(svg.namespaceURI).toBe('http://www.w3.org/2000/svg');
      expect(svg.ownerDocument).toBe(document);
    }
  });
});
