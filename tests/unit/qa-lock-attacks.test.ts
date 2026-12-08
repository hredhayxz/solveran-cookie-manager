import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../src/popup/main';
import { clearEditorDraft } from '../../src/popup/editor';
import {
  DOMAIN_LOCK_STORAGE_KEY,
  getLockState,
  isDomainLocked,
  toggleDomainLock,
} from '../../src/services/lockService';
import { installChromeMock, type ChromeMockHandle } from '../mocks/chrome';

/**
 * QA attack suite for the milestone-5 domain lock: src/services/lockService.ts
 * and its UI enforcement in src/popup/main.ts (Clear All, editor save/delete,
 * create drawer, import pipeline, lock button chrome).
 *
 * Conventions (mirrors the other qa-*.test.ts files):
 *  - Plain green blocks pin CURRENT behavior — a regression turns them red.
 *  - Blocks marked `// DEFECT:` pin behavior that deviates from the documented
 *    contract; each pin cites the defect's file:line so the defect stays
 *    visible while the suite is green.
 *  - `it.fails` canaries demonstrate the spec-correct behavior the source must
 *    eventually implement (they fail today and keep the suite green; they turn
 *    red the moment the source is fixed, at which point the marker is removed).
 *
 * Storage failures are exercised on every lockService entry point; the whole
 * file must complete with zero unhandled rejections.
 */

function loadPopupFixture(): void {
  const html = readFileSync(join(process.cwd(), 'popup.html'), 'utf8');
  const match = /<body>([\s\S]*)<\/body>/.exec(html);
  expect(match).not.toBeNull();
  document.body.innerHTML = match![1]!;
}

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const rootEl = document.documentElement;

function rowButtons(): HTMLButtonElement[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('.scm-row'));
}

function snackbarText(): string {
  return (document.querySelector('#snackbar') as HTMLElement).textContent ?? '';
}

function click(selector: string): void {
  (document.querySelector(selector) as HTMLButtonElement).click();
}

function openRow(key: string): void {
  const row = rowButtons().find((r) => r.getAttribute('data-cookie-key') === key);
  expect(row).toBeDefined();
  if (row!.getAttribute('aria-expanded') !== 'true') {
    row!.click();
  }
}

function openEditorForm(): HTMLFormElement {
  return document.querySelector('form.scm-editor') as HTMLFormElement;
}

function submitOpenEditor(): void {
  (document.querySelector('form.scm-editor') as HTMLFormElement).requestSubmit();
}

function setFieldValue(
  form: HTMLFormElement,
  selector: string,
  value: string,
): void {
  const field = form.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event('input'));
}

/** Opens the create drawer and submits a cookie; `domain` turns it into a domain cookie. */
async function submitCreateForm(fields: {
  name: string;
  value?: string;
  domain?: string;
}): Promise<void> {
  click('#add-cookie-btn');
  const form = openEditorForm();
  if (fields.domain !== undefined) {
    const hostOnly = form.querySelector<HTMLInputElement>('input[data-flag="hostOnly"]');
    hostOnly!.checked = false;
    hostOnly!.dispatchEvent(new Event('change'));
    setFieldValue(form, 'input[name="domain"]', fields.domain);
  }
  setFieldValue(form, 'input[name="name"]', fields.name);
  if (fields.value !== undefined) setFieldValue(form, 'textarea[name="value"]', fields.value);
  submitOpenEditor();
  await flush();
}

function jarList(handle: ChromeMockHandle): string[] {
  return [...handle.state.jar.values()]
    .map((c) => `${c.storeId}|${c.domain}|${c.path}|${c.name}=${c.value}`)
    .sort();
}

function seededLockedHandle(): ChromeMockHandle {
  return installChromeMock({
    activeTabUrl: 'https://example.com/',
    storageLocal: {
      [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] },
    },
    cookies: [
      { domain: 'example.com', name: 'sid', value: 'abc', path: '/' },
      { domain: '.example.com', name: 'prefs', value: 'dark', path: '/' },
    ],
  });
}

/** Rejects every storage.local.get for the LOCK key only (theme reads stay healthy). */
function rejectLockReads(message: string): void {
  const original = chrome.storage.local.get;
  vi.spyOn(chrome.storage.local, 'get').mockImplementation(((keys: never) => {
    if (keys === DOMAIN_LOCK_STORAGE_KEY) return Promise.reject(new Error(message));
    return original(keys);
  }) as typeof chrome.storage.local.get);
}

afterEach(() => {
  clearEditorDraft();
  rootEl.className = '';
  delete rootEl.dataset.themeMode;
});

// ---------------------------------------------------------------- service

describe('lockService: storage failure hardening', () => {
  it('degrades to unlocked on every entry point when reads and writes both fail — no unhandled rejection', async () => {
    installChromeMock();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValue(new Error('read down'));
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('write down'));

    expect(await isDomainLocked('example.com')).toBe(false);
    expect(await getLockState()).toEqual({ enabled: false, domains: [] });
    // toggleDomainLock on total failure: the strict read fails before any write
    // is attempted, so the fallback unlocked state is returned without clobbering
    // storage. It never throws and never rejects.
    await expect(toggleDomainLock('example.com')).resolves.toEqual({
      enabled: false,
      domains: [],
    });
    expect(warnSpy).toHaveBeenCalled();
    const lockWarning = warnSpy.mock.calls.find((call) =>
      String(call[0]).includes('could not read the domain lock before toggling'),
    );
    expect(lockWarning).toBeDefined();
  });

  it('a failed write returns the pre-write state and persists nothing', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['zeta.dev'] },
      },
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValueOnce(new Error('quota'));

    const result = await toggleDomainLock('example.com');
    // PIN: the contract is "writes warn and return the last known state" —
    // the caller gets the PRE-WRITE snapshot, not the attempted next state.
    expect(result).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(await getLockState()).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('a transient read failure aborts the write without wiping sibling locks', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['zeta.dev'] },
      },
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(chrome.storage.local, 'get').mockRejectedValueOnce(new Error('read hiccup'));

    const result = await toggleDomainLock('example.com');
    expect(result).toEqual({ enabled: false, domains: [] });
    // Sibling locks in storage must survive untouched.
    const persisted = await getLockState();
    expect(persisted.domains).toEqual(['zeta.dev']);
    expect(await isDomainLocked('zeta.dev')).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('two concurrent toggles are serialized so neither lock is lost', async () => {
    installChromeMock();
    const [alpha, zeta] = await Promise.all([
      toggleDomainLock('alpha.dev'),
      toggleDomainLock('zeta.dev'),
    ]);
    expect(alpha).toEqual({ enabled: true, domains: ['alpha.dev'] });
    expect(zeta).toEqual({ enabled: true, domains: ['alpha.dev', 'zeta.dev'] });
    const persisted = await getLockState();
    expect(persisted).toEqual({ enabled: true, domains: ['alpha.dev', 'zeta.dev'] });
    expect(await isDomainLocked('alpha.dev')).toBe(true);
    expect(await isDomainLocked('zeta.dev')).toBe(true);
  });

  it('lock state survives a mock reinstall only through the seeded storage key', async () => {
    installChromeMock();
    await toggleDomainLock('example.com');
    // A fresh install starts from an empty store — persistence is the key,
    // not module state.
    installChromeMock();
    expect(await isDomainLocked('example.com')).toBe(false);
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] },
      },
    });
    expect(await isDomainLocked('example.com')).toBe(true);
  });
});

describe('lockService: corrupt + foreign lock-state shapes', () => {
  it.each<[string, unknown]>([
    ['garbage string', 'garbage'],
    ['null', null],
    ['undefined (key absent)', undefined],
    ['number root', 42],
    ['array root', ['example.com']],
    ['enabled:"yes"', { enabled: 'yes' }],
    ['enabled:1 with a valid domain', { enabled: 1, domains: ['example.com'] }],
    ['domains:"x"', { enabled: true, domains: 'x' }],
    ['domains:[1,2]', { enabled: true, domains: [1, 2] }],
    ['enabled:true with an empty list', { enabled: true, domains: [] }],
  ])('corrupt lock state (%s) degrades to disabled without throwing', async (_label, raw) => {
    installChromeMock({ storageLocal: { [DOMAIN_LOCK_STORAGE_KEY]: raw } });
    const state = await getLockState();
    expect(state.enabled).toBe(false);
    expect(await isDomainLocked('example.com')).toBe(false);
  });

  it('recoverable shapes normalize: dots + case fold, non-strings and blanks drop, enabled survives only with real entries', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: {
          enabled: true,
          domains: ['.EXAMPLE.COM.', 42, null, '', ['nested']],
        },
      },
    });
    expect(await getLockState()).toEqual({ enabled: true, domains: ['example.com'] });
    expect(await isDomainLocked('EXAMPLE.com')).toBe(true);
    expect(await isDomainLocked('.example.com.')).toBe(true);
    expect(await isDomainLocked('  example.com  ')).toBe(true);
    expect(await isDomainLocked('other.com')).toBe(false);
  });

  it('a whitespace-padded stored entry is trimmed on read and cleanly toggleable', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: [' example.com '] },
      },
    });
    const state = await getLockState();
    expect(state.enabled).toBe(true);
    expect(state.domains).toEqual(['example.com']);
    expect(await isDomainLocked('example.com')).toBe(true);

    // Toggling unlocks it cleanly with no zombie entries left behind.
    const unlocked = await toggleDomainLock('example.com');
    expect(unlocked).toEqual({ enabled: false, domains: [] });
  });

  it('dot-only and blank domains are read-only no-ops, never writes', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['zeta.dev'] },
      },
    });
    expect(await toggleDomainLock('.')).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(await toggleDomainLock('...')).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(await toggleDomainLock('   ')).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(await isDomainLocked('.')).toBe(false);
    expect(await isDomainLocked('')).toBe(false);
    expect(await getLockState()).toEqual({ enabled: true, domains: ['zeta.dev'] }); // untouched
  });
});

describe('lockService: domain normalization attacks', () => {
  it('case and dot variants of a locked domain all match; suffix/prefix lookups never do', async () => {
    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] },
      },
    });
    for (const variant of [
      'example.com',
      'EXAMPLE.com',
      'EXAMPLE.COM',
      '.example.com',
      'example.com.',
      'example.com..',
      '.EXAMPLE.com.',
      '  example.com  ',
    ]) {
      expect(await isDomainLocked(variant), `variant: ${JSON.stringify(variant)}`).toBe(true);
    }
    // Exact-host matching: no suffix, prefix, or partial matching.
    expect(await isDomainLocked('sub.example.com')).toBe(false);
    expect(await isDomainLocked('notexample.com')).toBe(false);
    expect(await isDomainLocked('example.company')).toBe(false);
    expect(await isDomainLocked('e')).toBe(false);
  });

  it('protects the site under BOTH IDN spellings (unicode + punycode) in both directions', async () => {
    installChromeMock();
    const locked = await toggleDomainLock('münchen.de');
    expect(locked.domains).toEqual(['xn--mnchen-3ya.de']);
    expect(await isDomainLocked('xn--mnchen-3ya.de')).toBe(true);
    expect(await isDomainLocked('münchen.de')).toBe(true);
    expect(await isDomainLocked('MÜNCHEN.de')).toBe(true);

    installChromeMock();
    await toggleDomainLock('xn--mnchen-3ya.de');
    expect(await isDomainLocked('münchen.de')).toBe(true);
    expect(await isDomainLocked('MÜNCHEN.DE')).toBe(true);

    installChromeMock({
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['MÜNCHEN.DE'] },
      },
    });
    expect(await isDomainLocked('münchen.de')).toBe(true);
    expect(await isDomainLocked('xn--mnchen-3ya.de')).toBe(true);
  });
});

// ------------------------------------------------------------------- boot

describe('popup boot: locked-site chrome', () => {
  it('boot with a seeded lock renders the full locked chrome', async () => {
    seededLockedHandle();
    loadPopupFixture();
    await boot();

    const lockBtn = document.querySelector('#lock-btn') as HTMLButtonElement;
    expect(lockBtn.hidden).toBe(false);
    expect(lockBtn.getAttribute('aria-pressed')).toBe('true');
    expect(lockBtn.classList.contains('scm-lock-btn-active')).toBe(true);
    expect(lockBtn.getAttribute('aria-label')).toBe('Domain lock: example.com is protected');
    expect(lockBtn.title).toBe('example.com is locked — click to unlock');
    // The closed-shackle icon (LOCK_CLOSED_SVG path starts "M7 8.5V6.5…").
    const iconPath = lockBtn.querySelector('svg path') as SVGPathElement;
    expect(iconPath.getAttribute('d')).toMatch(/^M7 8\.5V6\.5/);
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);
    // The jar still renders normally under lock.
    expect(rowButtons()).toHaveLength(2);
    expect((document.querySelector('#count-pill') as HTMLElement).textContent).toBe('2');
  });

  it('boot without a lock renders the open-lock chrome (aria-pressed false, active class absent)', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    const lockBtn = document.querySelector('#lock-btn') as HTMLButtonElement;
    expect(lockBtn.getAttribute('aria-pressed')).toBe('false');
    expect(lockBtn.classList.contains('scm-lock-btn-active')).toBe(false);
    expect(lockBtn.getAttribute('aria-label')).toBe('Lock example.com against cookie changes');
    expect(lockBtn.title).toBe('Lock example.com against cookie changes');
    // The open-shackle icon (LOCK_OPEN_SVG path starts "M7 8.5V6a…").
    const iconPath = lockBtn.querySelector('svg path') as SVGPathElement;
    expect(iconPath.getAttribute('d')).toMatch(/^M7 8\.5V6a/);
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);
  });

  it('corrupt lock state at boot renders an unlocked popup whose destructive ops succeed', async () => {
    const handle = installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: [1, 2] },
      },
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    // The site is writable: expanding the row and deleting succeeds.
    openRow('0|example.com|/|sid');
    (openEditorForm().querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await flush();
    expect(snackbarText()).toBe('Deleted sid');
    expect(handle.state.jar.size).toBe(0);
  });

  it('a failed lock read at boot degrades to an unlocked popup with zero unhandled rejections', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    rejectLockReads('boot read down');
    loadPopupFixture();
    await boot();
    // The popup stays functional; only the lock display degraded to unlocked.
    expect(rowButtons()).toHaveLength(1);
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);
    // The degrade path is observable (warned), not silent.
    const lockWarning = warnSpy.mock.calls.find((call) =>
      String(call[0]).includes('domain lock state unavailable'),
    );
    expect(lockWarning).toBeDefined();
  });
});

describe('popup boot: destructive-op refusals on a locked site', () => {
  it('Clear All refuses with the exact message and never touches the jar', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    const before = jarList(handle);
    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to clear cookies');
    expect(jarList(handle)).toEqual(before);
    expect(rowButtons()).toHaveLength(2);
    // A refusal destroys nothing, so no Undo affordance is spawned.
    expect(document.querySelector('.scm-snackbar-action')).toBeNull();
  });

  it('editor save refuses for a host-only draft on the locked site', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openRow('0|example.com|/|sid');
    setFieldValue(openEditorForm(), 'textarea[name="value"]', 'nope');
    submitOpenEditor();
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to save cookies');
    expect(jarList(handle)).toContain('0|example.com|/|sid=abc');
  });

  it('editor save refuses for a domain-cookie draft targeting the SAME locked domain', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openRow('0|.example.com|/|prefs');
    setFieldValue(openEditorForm(), 'textarea[name="value"]', 'nope');
    submitOpenEditor();
    await flush();
    // The gate derives the target from the cookie's own domain ('.example.com').
    expect(snackbarText()).toBe('example.com is locked — unlock to save cookies');
    expect(jarList(handle)).toContain('0|.example.com|/|prefs=dark');
    expect(handle.state.jar.size).toBe(2);
  });

  it('editor save refuses when the locked domain is addressed via dot/case variants', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    await submitCreateForm({ name: 'dotvar', value: 'v', domain: 'EXAMPLE.com.' });
    expect(snackbarText()).toBe('example.com is locked — unlock to save cookies');
    expect(handle.state.jar.size).toBe(2);
  });

  it('editor delete refuses for both the host-only and the domain-cookie row', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openRow('0|example.com|/|sid');
    (openEditorForm().querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to delete cookies');
    expect(handle.state.jar.size).toBe(2);

    openRow('0|.example.com|/|prefs');
    (openEditorForm().querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to delete cookies');
    expect(handle.state.jar.size).toBe(2);
  });

  it('create-drawer submit on a locked site refuses and keeps the drawer (and draft) alive', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    click('#add-cookie-btn');
    setFieldValue(openEditorForm(), 'input[name="name"]', 'blocked-create');
    submitOpenEditor();
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to save cookies');
    expect(handle.state.jar.size).toBe(2);
    // The drawer is not force-closed by the refusal — the draft survives.
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    expect(
      (document.querySelector('form.scm-editor input[name="name"]') as HTMLInputElement).value,
    ).toBe('blocked-create');
  });

  it('refuses saves for a locked IDN site even when typed in unicode spelling', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://münchen.de/' });
    loadPopupFixture();
    await boot();
    expect((document.querySelector('#domain-chip') as HTMLElement).textContent).toBe('xn--mnchen-3ya.de');
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Locked xn--mnchen-3ya.de');
    expect(await isDomainLocked('xn--mnchen-3ya.de')).toBe(true);

    await submitCreateForm({ name: 'idn-bypass', value: 'v', domain: 'münchen.de' });
    expect(snackbarText()).toBe('münchen.de is locked — unlock to save cookies');
    expect(jarList(handle)).not.toContain('0|.xn--mnchen-3ya.de|/|idn-bypass=v');
    expect(await isDomainLocked('xn--mnchen-3ya.de')).toBe(true);
  });
});

describe('popup boot: lock scoping policy (per-target-domain gate)', () => {
  it('POLICY PIN: a domain cookie for a DIFFERENT unlocked domain still saves while the site is locked', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    await submitCreateForm({ name: 'elsewhere', value: 'v', domain: 'other.com' });
    // The gate is per TARGET domain (main.ts onSave), not per site: 'other.com'
    // is not on the lock list, so the write proceeds even though the user is
    // operating from the locked site's popup. The cookie does not land in the
    // locked site's own view of the jar.
    expect(snackbarText()).toBe('Cookie saved');
    expect(jarList(handle)).toContain('0|.other.com|/|elsewhere=v');
    expect(rowButtons()).toHaveLength(2); // invisible from example.com
  });

  it('POLICY PIN: a parent-domain cookie is deletable while the subdomain is locked', async () => {
    const handle = installChromeMock({
      activeTabUrl: 'https://sub.example.com/',
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['sub.example.com'] },
      },
      cookies: [
        { domain: 'sub.example.com', name: 'sid', value: 'abc', path: '/' },
        { domain: '.example.com', name: 'top', value: 't', path: '/' },
      ],
    });
    loadPopupFixture();
    await boot();
    // '.example.com' is visible from the locked subdomain…
    expect(rowButtons()).toHaveLength(2);
    openRow('0|.example.com|/|top');
    (openEditorForm().querySelector('button.scm-btn-danger') as HTMLButtonElement).click();
    await flush();
    // …but the gate compares the cookie's own domain ('example.com') with the
    // lock list, so locking 'sub.example.com' does not protect the parent
    // cookie — the delete proceeds and the locked site loses a jar entry.
    expect(snackbarText()).toBe('Deleted top');
    expect(jarList(handle)).toEqual(['0|sub.example.com|/|sid=abc']);
  });
});

describe('popup boot: import under lock', () => {
  function openImportModalWith(text: string): void {
    click('#import-btn');
    const pasteArea = document.querySelector('.scm-modal-input') as HTMLTextAreaElement;
    pasteArea.value = text;
    click('[data-modal-action="detect"]');
  }

  it('blocks locked-domain targets, counts them, and leaves the jar untouched for them', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openImportModalWith(
      JSON.stringify([
        { name: 'locked-one', value: 'a', domain: 'example.com', session: true },
        { name: 'locked-two', value: 'b', domain: '.example.com', session: true },
        { name: 'free-one', value: 'c', domain: 'other.com', session: true },
      ]),
    );
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain('3 cookies ready');
    click('[data-modal-action="import"]');
    await flush();
    expect(snackbarText()).toBe('Imported 1, skipped 0, failed 0, blocked 2 by lock');
    expect(handle.state.jar.size).toBe(3); // sid + prefs + the one free target
    expect(jarList(handle)).toContain('0|.other.com|/|free-one=c');
    expect(jarList(handle)).not.toContain('locked-one');
    expect(jarList(handle)).not.toContain('locked-two');
    expect(document.querySelector('.scm-modal-scrim')).toBeNull(); // modal closed on success
    expect(rowButtons()).toHaveLength(2); // the imported cookie is invisible from the locked site
  });

  it('an import whose every target is locked reports blocked-only and writes nothing', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openImportModalWith(
      JSON.stringify([
        { name: 'h-one', value: 'a', url: 'https://example.com/' }, // host-only → assigned to the locked site
        { name: 'd-one', value: 'b', domain: 'example.com', hostOnly: true },
      ]),
    );
    click('[data-modal-action="import"]');
    await flush();
    expect(snackbarText()).toBe('Imported 0, skipped 0, failed 0, blocked 2 by lock');
    expect(handle.state.jar.size).toBe(2); // untouched
    expect(rowButtons()).toHaveLength(2);
  });

  it('skip-policy duplicates win over the lock: a duplicate on a locked domain counts as skipped', async () => {
    const handle = seededLockedHandle();
    loadPopupFixture();
    await boot();
    openImportModalWith(
      JSON.stringify([{ name: 'sid', value: 'abc', domain: 'example.com', hostOnly: true }]),
    );
    expect((document.querySelector('.scm-import-counts') as HTMLElement).textContent).toContain('1 duplicate');
    const skipRadio = document.querySelector<HTMLInputElement>(
      'input[name="import-policy"][value="skip"]',
    );
    skipRadio!.checked = true;
    skipRadio!.dispatchEvent(new Event('change'));
    click('[data-modal-action="import"]');
    await flush();
    // Precedence pin: the duplicate branch runs before the lock branch
    // (main.ts executeImport), so this never reaches the blocked bucket.
    // (The summary only mentions the lock when blocked > 0.)
    expect(snackbarText()).toBe('Imported 0, skipped 1, failed 0');
    expect(jarList(handle)).toContain('0|example.com|/|sid=abc'); // untouched
    expect(handle.state.jar.size).toBe(2);
  });
});

describe('popup boot: toggle lifecycle + persistence-failure UX', () => {
  it('lock → unlock → re-lock flips enabled off when the last domain leaves and back on', async () => {
    const handle = installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    void handle;

    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Locked example.com');
    expect(await getLockState()).toEqual({ enabled: true, domains: ['example.com'] });
    const lockBtn = document.querySelector('#lock-btn') as HTMLButtonElement;
    expect(lockBtn.getAttribute('aria-pressed')).toBe('true');
    expect(lockBtn.classList.contains('scm-lock-btn-active')).toBe(true);
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);

    click('#lock-btn');
    await flush();
    // Removing the LAST domain flips the master switch off.
    expect(snackbarText()).toBe('Unlocked example.com');
    expect(await getLockState()).toEqual({ enabled: false, domains: [] });
    expect(await isDomainLocked('example.com')).toBe(false);
    expect(lockBtn.getAttribute('aria-pressed')).toBe('false');
    expect(lockBtn.classList.contains('scm-lock-btn-active')).toBe(false);
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);

    click('#lock-btn');
    await flush();
    expect(await getLockState()).toEqual({ enabled: true, domains: ['example.com'] });
    expect(lockBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('locking a second site keeps enabled true and the list sorted; unlocking keeps the other site protected', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['zeta.dev'] },
      },
    });
    loadPopupFixture();
    await boot();
    // A different site is locked — this one is not.
    const lockBtn = document.querySelector('#lock-btn') as HTMLButtonElement;
    expect(lockBtn.getAttribute('aria-pressed')).toBe('false');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);

    click('#lock-btn');
    await flush();
    expect(await getLockState()).toEqual({ enabled: true, domains: ['example.com', 'zeta.dev'] });
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);
    // Clear All is refused under the multi-domain lock.
    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to clear cookies');

    click('#lock-btn');
    await flush();
    expect(await getLockState()).toEqual({ enabled: true, domains: ['zeta.dev'] });
    expect(await isDomainLocked('zeta.dev')).toBe(true);
    expect(lockBtn.getAttribute('aria-pressed')).toBe('false');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(false);
  });

  it('locking the site collapses an open editor and the create drawer', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();

    openRow('0|example.com|/|sid');
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Locked example.com');
    expect(document.querySelector('form.scm-editor')).toBeNull();

    // Same collapse for the create drawer.
    click('#lock-btn');
    await flush();
    click('#add-cookie-btn');
    expect(document.querySelector('form.scm-editor')).not.toBeNull();
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Locked example.com');
    expect(document.querySelector('form.scm-editor')).toBeNull();
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
  });

  it('a failed lock write announces the failure instead of the opposite action', async () => {
    installChromeMock({ activeTabUrl: 'https://example.com/' });
    loadPopupFixture();
    await boot();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('quota'));
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Could not update lock for example.com');
    expect((document.querySelector('#lock-btn') as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    expect(await getLockState()).toEqual({ enabled: false, domains: [] }); // storage untouched
  });

  it('a failed unlock write announces the failure and keeps the site locked', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      storageLocal: {
        [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] },
      },
    });
    loadPopupFixture();
    await boot();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('quota'));
    click('#lock-btn');
    await flush();
    expect(snackbarText()).toBe('Could not update lock for example.com');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);
    expect(await isDomainLocked('example.com')).toBe(true);
  });
});

describe('popup boot: stale lock display vs fresh enforcement', () => {
  it('an externally changed lock is enforced fresh and syncs the header chrome', async () => {
    installChromeMock({
      activeTabUrl: 'https://example.com/',
      cookies: [{ domain: 'example.com', name: 'sid', value: 'abc', path: '/' }],
    });
    loadPopupFixture();
    await boot();
    const lockBtn = document.querySelector('#lock-btn') as HTMLButtonElement;
    expect(lockBtn.getAttribute('aria-pressed')).toBe('false');

    // Another surface (background worker, a second popup instance) locks the site.
    await chrome.storage.local.set({
      [DOMAIN_LOCK_STORAGE_KEY]: { enabled: true, domains: ['example.com'] },
    });

    // Enforcement reads storage fresh per operation and syncs the header chrome.
    click('#clear-all-btn');
    await flush();
    expect(snackbarText()).toBe('example.com is locked — unlock to clear cookies');
    expect((document.querySelector('#domain-chip') as HTMLElement).classList.contains('scm-chip-locked')).toBe(true);
    expect(lockBtn.getAttribute('aria-pressed')).toBe('true');
  });
});
