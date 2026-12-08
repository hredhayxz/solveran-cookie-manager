# Solveran Cookie Manager

A lightweight, ultra-fast, privacy-first **Manifest V3** browser extension for importing, exporting, editing, and managing browser cookies. **100% offline** — zero network requests, zero telemetry, zero external scripts.

## Feature Checklist

- [x] Manifest V3 skeleton with minimal permissions (`cookies`, `activeTab`, `tabs`, `storage`) and strict CSP
- [x] Vite + TypeScript (strict) + Tailwind CSS v4 with Material Design 3 semantic tokens (light & dark)
- [x] Vitest + JSDOM harness with a full in-memory `chrome.*` API mock
- [x] Zero-flash theme boot (theme class applied to `<html>` before first paint)
- [x] Cookie engine: URL/domain resolution, `__Host-`/`__Secure-`/`SameSite` enforcement, undo snapshots
- [ ] Import/export parsers: JSON (EditThisCookie-compatible), Netscape, cookie-header; auto-detection
- [ ] Google-standard popup UI: 420px layout, light/dark/system themes, search, inline cookie editor
- [ ] Import/export modals, domain lock, keyboard shortcuts, E2E regression suite

## Architecture

```
├── popup.html                  # Popup entry (MV3 CSP-safe: no inline scripts)
├── public/
│   ├── manifest.json           # MV3 manifest (minimal permissions, strict CSP)
│   ├── themeBoot.js            # Classic <head> script — applies theme before first paint
│   └── icons/                  # Generated brand icons (16/32/48/128 px)
├── src/
│   ├── background/main.ts      # Service worker: seeds default preferences on install
│   ├── services/               # Cookie core engine (pure logic, no DOM)
│   │   ├── types.ts            # ScmCookie, TabContext, CookieDraft, ServiceResult
│   │   ├── tabContext.ts       # URL/domain resolution + restricted-page classification
│   │   └── cookieService.ts    # List/validate/save/delete + UndoBuffer + value previews
│   ├── styles/popup.css        # Design tokens (light/dark) + Tailwind v4 mapping
│   └── popup/main.ts           # Popup entry point
├── scripts/generate-icons.mjs  # Dependency-free PNG icon generator
└── tests/
    ├── setup.ts                # Global JSDOM setup (chrome mock + matchMedia stub)
    ├── mocks/
    │   ├── chrome.ts           # In-memory chrome.cookies/storage/tabs/runtime mock
    │   └── media.ts            # matchMedia / prefers-color-scheme stub
    └── unit/                   # Toolchain, mock semantics, and engine test suites
```

### Design decisions

- **Zero-flash theming.** MV3's CSP forbids inline scripts, so the theme boot ships as a packaged classic script that reads `localStorage` synchronously and applies `.theme-light`/`.theme-dark` to `<html>` before first paint. `chrome.storage.local` remains the durable source of truth; `localStorage` is its synchronous cache.
- **Semantic design tokens.** All component colors come from `--scm-*` CSS custom properties (Chrome daylight palette / Material Dark palette), mapped onto Tailwind utilities via `@theme inline`, so light/dark switches are a single root class.
- **Chrome-faithful test mocks.** The in-memory `chrome.cookies` mock reproduces domain vs. host-only matching, secure-over-HTTPS-only reads, path-boundary matching, prefix (`__Host-`/`__Secure-`) validation, default-path derivation, and expiry filtering — so service logic is tested against realistic API behavior, not hand-waved stubs.

## Development

Requires Node.js ≥ 20.

```bash
npm install
npm run build        # type-check (strict) + production build to dist/
npm run dev          # watch-mode build — reload the extension after changes
npm test             # run the full test suite
npm run test:watch   # watch mode
npm run test:coverage
npm run icons        # regenerate brand icons
```

### Loading the extension (development)

1. Run `npm run build`.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `dist/` directory.

## Testing

Run with `npm test` — **341 tests across 11 suites, all green** (also verified under `vitest --sequence.shuffle` for order independence). Suites:

- `toolchain.test.ts` — manifest structure, permissions, CSP, icon pixel integrity (alpha/RGB decoded from the actual PNGs), zero-flash theme boot, design tokens
- `build-config.test.ts` — multi-entry Vite configuration (node realm)
- `chrome-mock.test.ts` — Chromium-faithful mock semantics: prefix rules, domain/path/secure/expiry matching, storage merge + change notifications, tab queries, lifecycle restore
- `tabContext.test.ts` — URL classification boundaries (browser pages, `file:`, `data:`, IDN/punycode, loopback hosts, unparseable input)
- `cookieService.crud.test.ts` — save/list/delete round-trips, host-only vs domain cookies, localhost port sharing, secure-over-HTTP invisibility, API-failure paths
- `cookieService.validation.test.ts` — the full name/value/prefix/SameSite/expiration matrix incl. the combined 4096-byte name+value budget, ms↔s normalization, epoch edge cases
- `cookieService.undo.test.ts` — snapshot → wipe → restore identity, 5 s undo window, single-slot replacement, expired-cookie skipping, partial-failure counting
- `qa-validation-matrix.test.ts` — hostile validation inputs: invisible/zero-width characters, case-variant prefixes, sub-second epoch boundaries, UTF-8 byte boundaries, pathological JSON previews
- `qa-domain-protocol.test.ts` — domain/protocol attacks: IPv6 literals, userinfo URLs, IDN convergence (unicode ↔ punycode), trailing-dot canonicalization, multi-window ambiguity
- `qa-undo-crash.test.ts` — undo/crash attacks: cross-store restore, partial API failures, TTL boundaries, 300-cookie scale, verification-read fault injection
- `qa-engine-audit.test.ts` — adversarial audit pins for every hardened behavior (path canonicalization, store-scoped deletes, IDN saves, stale-read prevention)

### Cookie engine semantics

- **Restricted pages** (`chrome://`, `about:`, `file://`, `data:`, extension pages, …) produce a graceful restricted context with a precise reason — never an exception.
- **Prefix rules**: `__Host-` requires Secure + `Path=/` + no Domain; `__Secure-` requires Secure — matched case-insensitively, exactly like Chromium. Violations are errors with machine-applicable fixes (`set secure=true`, `set path=/`, `clear domain`); the editor can apply them in one click.
- **SameSite=None** (`no_restriction`) without Secure is auto-upgraded to `secure=true` with a visible warning.
- **Expiration dates** are epoch seconds. Values above 10¹¹ are treated as milliseconds and normalized (`÷1000`) with a warning; past, zero, negative, and non-finite values are rejected. Floating-point seconds are accepted.
- **Undo**: Clear-All snapshots the wiped cookies into a single-slot buffer with a 5-second undo window; restore re-creates cookies attribute-identically via the same `SetDetails` mapping as a normal save (including their cookie store), skipping already-expired ones.
- **Size budget**: Chrome counts name + value together (RFC 6265 §6.1) — the combined total is warned at over 4096 UTF-8 bytes.
- **Domains are canonicalized**: user-typed domains are punycoded (IDN → `xn--…`), trailing dots are stripped (RFC 6265 §5.1.2), and host-only vs domain cookies are preserved on restore.
- **Value previews**: one-click JSON pretty-print and URL-decode previews; malformed percent-encoding, JSON scalars, and non-JSON values return `null` instead of throwing.

## Privacy

Solveran Cookie Manager performs **every** operation locally. It makes no network requests, collects no analytics, and stores nothing outside `chrome.storage.local` / your browser's own cookie jar.

## License

MIT
