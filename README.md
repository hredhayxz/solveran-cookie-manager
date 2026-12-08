# Solveran Cookie Manager

A lightweight, ultra-fast, privacy-first **Manifest V3** browser extension for importing, exporting, editing, and managing browser cookies. **100% offline** — zero network requests, zero telemetry, zero external scripts.

## Feature Checklist

- [x] Manifest V3 skeleton with minimal permissions (`cookies`, `activeTab`, `tabs`, `storage`) and strict CSP
- [x] Vite + TypeScript (strict) + Tailwind CSS v4 with Material Design 3 semantic tokens (light & dark)
- [x] Vitest + JSDOM harness with a full in-memory `chrome.*` API mock
- [x] Zero-flash theme boot (theme class applied to `<html>` before first paint)
- [ ] Cookie engine: URL/domain resolution, `__Host-`/`__Secure-`/`SameSite` enforcement, undo snapshots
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
│   ├── styles/popup.css        # Design tokens (light/dark) + Tailwind v4 mapping
│   └── popup/main.ts           # Popup entry point
├── scripts/generate-icons.mjs  # Dependency-free PNG icon generator
└── tests/
    ├── setup.ts                # Global JSDOM setup (chrome mock + matchMedia stub)
    ├── mocks/
    │   ├── chrome.ts           # In-memory chrome.cookies/storage/tabs/runtime mock
    │   └── media.ts            # matchMedia / prefers-color-scheme stub
    └── unit/                   # Toolchain + mock semantics test suites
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

Run with `npm test`. The suite covers:

- Manifest structure, permissions, CSP, and icon integrity
- Zero-flash theme boot behavior (persisted/system/corrupt values)
- Design-token completeness for both themes
- Chrome API mock semantics: cookie prefix rules, domain/path/secure/expiry matching, storage merge + change notifications, tab queries

## Privacy

Solveran Cookie Manager performs **every** operation locally. It makes no network requests, collects no analytics, and stores nothing outside `chrome.storage.local` / your browser's own cookie jar.

## License

MIT
