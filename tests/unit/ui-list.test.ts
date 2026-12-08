import { describe, expect, it } from 'vitest';
import { renderCookieList } from '../../src/popup/list';
import { formatExpiry } from '../../src/popup/list';
import { cookieKey, initialState, Store, type PopupState } from '../../src/popup/store';
import { resolveTabUrl } from '../../src/services/tabContext';
import type { ScmCookie } from '../../src/services/types';

function cookie(overrides: Partial<ScmCookie> = {}): ScmCookie {
  return {
    name: 'sid',
    value: 'abc123',
    domain: 'example.com',
    path: '/',
    expirationDate: undefined,
    hostOnly: true,
    httpOnly: false,
    secure: true,
    session: true,
    sameSite: 'lax',
    storeId: '0',
    ...overrides,
  };
}

function containerWith(state: PopupState, callbacks?: Parameters<typeof renderCookieList>[2]): {
  container: HTMLElement;
  state: PopupState;
} {
  const container = document.createElement('ul');
  renderCookieList(container, state, callbacks ?? {
    ctx: state.ctx,
    onToggle: () => {},
    onSave: () => {},
    onDelete: () => {},
    onCancel: () => {},
  });
  return { container, state };
}

describe('formatExpiry', () => {
  it('formats epoch seconds as local YYYY-MM-DD HH:mm (minute precision)', () => {
    // Local rendering truncates to the minute, so the parse-back must land
    // within the same minute rather than on the exact second.
    const formatted = formatExpiry(1_700_000_000);
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    const parsed = new Date(formatted.replace(' ', 'T'));
    expect(Math.abs(Math.floor(parsed.getTime() / 1000) - 1_700_000_000)).toBeLessThan(60);
  });

  it('degrades gracefully on garbage input', () => {
    expect(formatExpiry(Number.NaN)).toBe('invalid date');
  });
});

describe('renderCookieList', () => {
  const OK_CTX = resolveTabUrl('https://example.com/');

  it('renders one row per cookie with name, value, and flag badges', () => {
    const state: PopupState = {
      ...initialState(),
      ctx: OK_CTX,
      cookies: [cookie({ httpOnly: true, secure: true, session: false, hostOnly: false, domain: '.example.com', expirationDate: 1_900_000_000 })],
    };
    const { container } = containerWith(state);
    const rows = Array.from(container.querySelectorAll('.scm-row'));
    expect(rows).toHaveLength(1);
    expect(container.querySelector('.scm-row-name')?.textContent).toBe('sid');
    expect(container.querySelector('.scm-row-value')?.textContent).toBe('abc123');
    const badges = Array.from(container.querySelectorAll('.scm-badge')).map((b) => b.textContent);
    expect(badges).toContain('HttpOnly');
    expect(badges).toContain('Secure');
    expect(badges).toContain('Domain');
    expect(container.querySelector('.scm-row-expiry')?.textContent).toMatch(/^\d{4}-\d{2}-\d{2}/);
  });

  it('renders nothing for an empty list', () => {
    const { container } = containerWith({ ...initialState(), ctx: OK_CTX, cookies: [] });
    expect(container.querySelectorAll('.scm-row')).toHaveLength(0);
  });

  it('marks cross-domain cookies with a badge', () => {
    const state: PopupState = {
      ...initialState(),
      ctx: OK_CTX,
      cookies: [cookie({ domain: 'cdn.example.net' })],
    };
    const { container } = containerWith(state);
    const badges = Array.from(container.querySelectorAll('.scm-badge')).map((b) => b.textContent);
    expect(badges).toContain('cross-domain');
  });

  it('renders the create editor when creating=true', () => {
    const state: PopupState = { ...initialState(), ctx: OK_CTX, creating: true };
    const { container } = containerWith(state);
    expect(container.querySelector('form.scm-editor')).not.toBeNull();
    const nameInput = container.querySelector<HTMLInputElement>('input[name="name"]');
    expect(nameInput?.disabled).toBe(false); // editable on creation
  });

  it('expands the matching row into an editor with aria-expanded state', () => {
    const cookies = [cookie(), cookie({ name: 'second' })];
    const expandedKey = cookieKey(cookies[0]!);
    const state: PopupState = { ...initialState(), ctx: OK_CTX, cookies, expandedKey };
    const { container } = containerWith(state);
    const headers = Array.from(container.querySelectorAll('button.scm-row'));
    expect(headers[0]?.getAttribute('aria-expanded')).toBe('true');
    expect(headers[1]?.getAttribute('aria-expanded')).toBe('false');
    const openItems = container.querySelectorAll('.scm-item-open');
    expect(openItems).toHaveLength(1);
    expect(openItems[0]?.querySelector('form.scm-editor')).not.toBeNull();
    // Editing an existing cookie: name is read-only.
    const nameInput = openItems[0]?.querySelector<HTMLInputElement>('input[name="name"]');
    expect(nameInput?.disabled).toBe(true);
    expect(nameInput?.value).toBe('sid');
  });

  it('respects the search filter via filterCookies', () => {
    const cookies = [cookie(), cookie({ name: 'prefs', value: 'dark' })];
    const state: PopupState = { ...initialState(), ctx: OK_CTX, cookies, query: 'prefs' };
    const { container } = containerWith(state);
    const names = Array.from(container.querySelectorAll('.scm-row-name')).map((n) => n.textContent);
    expect(names).toEqual(['prefs']);
  });

  it('wires row header clicks through onToggle with the cookie key', () => {
    const cookies = [cookie()];
    const toggled: string[] = [];
    const state: PopupState = { ...initialState(), ctx: OK_CTX, cookies };
    containerWith(state, {
      ctx: OK_CTX,
      onToggle: (key) => toggled.push(key),
      onSave: () => {},
      onDelete: () => {},
      onCancel: () => {},
    });
    const container = document.querySelector('ul') as HTMLElement;
    // Re-render into a fresh container we hold a reference to.
    const fresh = document.createElement('ul');
    renderCookieList(fresh, state, {
      ctx: OK_CTX,
      onToggle: (key) => toggled.push(key),
      onSave: () => {},
      onDelete: () => {},
      onCancel: () => {},
    });
    (fresh.querySelector('button.scm-row') as HTMLButtonElement).click();
    expect(toggled).toEqual([cookieKey(cookies[0]!)]);
    void container;
  });

  it('round-trips through a real Store subscription', () => {
    const store = new Store();
    const container = document.createElement('ul');
    store.subscribe((state) => {
      renderCookieList(container, state, {
        ctx: state.ctx,
        onToggle: () => {},
        onSave: () => {},
        onDelete: () => {},
        onCancel: () => {},
      });
    });
    store.set({ ctx: OK_CTX });
    store.set({ cookies: [cookie(), cookie({ name: 'beta', value: 'zzz' })] });
    expect(container.querySelectorAll('.scm-row')).toHaveLength(2);
    store.set({ query: 'beta' });
    expect(container.querySelectorAll('.scm-row')).toHaveLength(1);
    store.set({ query: '' });
    expect(container.querySelectorAll('.scm-row')).toHaveLength(2);
  });
});
