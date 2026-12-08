# Solveran Cookie Manager

A lightweight, ultra-fast, privacy-first **Manifest V3** browser extension for importing, exporting, editing, and managing browser cookies. **100% offline** — zero network requests, zero telemetry, zero external scripts.

## Feature Checklist

- [x] Manifest V3 skeleton with minimal permissions (`cookies`, `activeTab`, `tabs`, `storage`) and strict CSP
- [x] Vite + TypeScript (strict) + Tailwind CSS v4 with Material Design 3 semantic tokens (light & dark)
- [x] Vitest + JSDOM harness with a full in-memory `chrome.*` API mock
- [x] Zero-flash theme boot (theme class applied to `<html>` before first paint)
- [x] Cookie engine: URL/domain resolution, `__Host-`/`__Secure-`/`SameSite` enforcement, undo snapshots
- [x] Import/export parsers: JSON (EditThisCookie-compatible), Netscape, cookie-header; auto-detection
- [x] Google-standard popup UI: 420px layout, light/dark/system themes, search, inline cookie editor
- [x] Import/export modals, domain lock, keyboard shortcuts, E2E regression suite
- [x] GitHub Actions CI/CD pipeline (Node 20/22 matrix, shuffle verification, tagged release packaging + SHA-256 checksums)

## Architecture

```
├── popup.html                  # Popup entry (MV3 CSP-safe: no inline scripts)
├── public/
│   ├── manifest.json           # MV3 manifest (minimal permissions, strict CSP)
│   ├── themeBoot.js            # Classic <head> script — applies theme before first paint
│   └── icons/                  # Generated brand icons (16/32/48/128 px)
├── src/
│   ├── background/main.ts      # Service worker: seeds default preferences on install
│   ├── services/               # Cookie core engine + parsers (pure logic, no DOM)
│   │   ├── types.ts            # ScmCookie, TabContext, CookieDraft, ServiceResult
│   │   ├── tabContext.ts       # URL/domain resolution + restricted-page classification
│   │   ├── cookieService.ts    # List/validate/save/delete + UndoBuffer + value previews
│   │   ├── importExportService.ts  # JSON/Netscape/header parsers + exports + auto-detection
│   │   └── lockService.ts      # Domain lock state (chrome.storage.local, graceful degradation)
│   ├── popup/                  # Popup UI (420px Material Design 3; data never via innerHTML)
│   │   ├── main.ts             # Boot: header, search, action bar, undo snackbar, lock, modals
│   │   ├── theme.ts            # 3-mode theme manager (system/light/dark, zero-flash)
│   │   ├── store.ts            # Observable popup state + search filtering
│   │   ├── list.ts             # Expandable cookie rows (accordion, flag badges)
│   │   ├── editor.ts           # Inline editor card (validation, autofix chips, previews)
│   │   ├── modals.ts           # Export/import dialogs (preview, copy, download, conflict policy)
│   │   ├── shortcuts.ts        # Keyboard shortcuts (/ search, Esc layers, Enter submit)
│   │   └── dom.ts              # DOM helpers + trusted static SVGs
│   ├── styles/popup.css        # Design tokens (light/dark) + component styles
├── scripts/generate-icons.mjs  # Dependency-free PNG icon generator
└── tests/
    ├── setup.ts                # Global JSDOM setup (chrome mock + matchMedia stub)
    ├── mocks/
    │   ├── chrome.ts           # In-memory chrome.cookies/storage/tabs/runtime mock
    │   └── media.ts            # matchMedia / prefers-color-scheme stub
    └── unit/                   # Toolchain, engine, parsers, and UI test suites
```

### Design decisions

- **Zero-flash theming.** MV3's CSP forbids inline scripts, so the theme boot ships as a packaged classic script that reads `localStorage` synchronously and applies `.theme-light`/`.theme-dark` to `<html>` before first paint. `chrome.storage.local` remains the durable source of truth; `localStorage` is its synchronous cache. The popup's `ThemeManager` keeps system mode live-synced to the OS preference via `matchMedia`.
- **Semantic design tokens.** All component colors come from `--scm-*` CSS custom properties (Chrome daylight palette / Material Dark palette), mapped onto Tailwind utilities via `@theme inline`, so light/dark switches are a single root class. Every text/background pairing targets WCAG AA in both themes.
- **Safe, re-renderable popup.** Cookie names/values reach the DOM only through `textContent` (the only `innerHTML` uses are static, trusted SVGs); the popup re-renders from one observable store, and the accordion animates via the CSS `grid-template-rows: 0fr → 1fr` technique (150 ms Material easing, no JS measuring).
- **Chrome-faithful test mocks.** The in-memory `chrome.cookies` mock reproduces domain vs. host-only matching, secure-over-HTTPS-only reads, path-boundary matching, prefix (`__Host-`/`__Secure-`) validation, default-path derivation, and expiry filtering — so service logic is tested against realistic API behavior, not hand-waved stubs.

## Development

Requires Node.js ≥ 20.

```bash
npm install
npm run build        # type-check (strict) + production build to dist/
npm run package      # build + validate + zip dist/ and SHA256SUMS.txt into release/
npm run dev          # watch-mode build — reload the extension after changes
npm test             # run the full test suite
npm run test:watch   # watch mode
npm run test:coverage
npm run icons        # regenerate brand icons
```

### Installing the extension

Build first (`npm run build`), then load the unpacked `dist/` directory:

**Chrome**
1. Open `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `dist/` directory.

**Microsoft Edge**
1. Open `edge://extensions`.
2. Enable **Developer mode** (left sidebar toggle).
3. Click **Load unpacked** and select the `dist/` directory.

**Brave**
1. Open `brave://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `dist/` directory.

For development iterations, run `npm run dev` (watch build) and click the reload icon on the extension card after changes.

## Testing

Run with `npm test` — **865 tests across 38 suites, all green** (also verified under `vitest --sequence.shuffle` for order independence). Suites:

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
- `qa-ie-json-attacks.test.ts`, `qa-ie-netscape-header-attacks.test.ts`, `qa-ie-roundtrip-crash.test.ts`, `qa-ie-reviewer-audit.test.ts` — hostile import/export inputs: prototype-pollution probes, column-shift corruption, Infinity leaks, determinism, 1000-item batches, format-detection cliffs
- `ui-theme.test.ts` — theme persistence, localStorage mirror, OS-preference live sync, corrupt-value fallback
- `ui-store.test.ts` — observable store, search filter semantics, cookie identity keys
- `ui-list.test.ts` — row rendering, flag badges, accordion expansion, create-mode editor slot
- `ui-editor.test.ts` — field binding, live engine validation, autofix chips, SameSite auto-secure, datetime round-trips, previews, save/delete/cancel callbacks
- `ui-boot.test.ts` — full popup integration over the real skeleton: load, search, edit-save, clear-all + undo snackbar (incl. 5 s TTL expiry), restricted/empty states, theme switcher
- `qa-ui-theme-a11y.test.ts` — theme edge cases (storage rejections, throwing localStorage, mode churn), DOM accessibility audit, and a WCAG contrast audit computing ratios for every text pair in both themes from the actual stylesheet tokens (4.5:1 floor)
- `qa-ui-render-xss.test.ts` — hostile content rendering: script/img/textarea payloads stay inert text, 100 KB values, control characters, determinism of trusted-SVG rendering
- `qa-ui-flow-crash.test.ts` — boot/save/delete/wipe API-failure paths, undo-slot races (no-op wipes keep the armed slot, expired windows, double clicks), draft preservation across re-renders
- `qa-ui-spec-compliance.test.ts` — Material-3 spec pins: viewport/motion/focus tokens, WCAG pairs, keyboard focus restoration, draft retention, label content model, 12px mono typography
- `importExport.detect.test.ts` — format auto-detection boundaries (JSON vs Netscape vs header vs unknown, corrupted JSON)
- `importExport.json.test.ts` — EditThisCookie-compatible parsing: per-item errors, url/domain derivation, sameSite/expiry normalization, partial batches
- `importExport.netscape.test.ts` — Netscape rows: `#HttpOnly_`, tab/space delimiters, column-count and field errors with line numbers
- `importExport.header.test.ts` — request-header pairs and attributes (Secure/HttpOnly/SameSite/Domain/Path/Expires/Max-Age)
- `importExport.import.test.ts` — end-to-end import: expired rejection, SameSite auto-upgrade, ms normalization, partial batches
- `importExport.roundtrip.test.ts` — byte-identical `export → import → export` cycles for JSON and Netscape, pair-preserving header cycles
- `qa-ie-json-attacks.test.ts` — JSON adversarial: prototype pollution, wrong-typed fields, epoch thresholds, duplicate keys, url/domain derivation edges
- `qa-ie-netscape-header-attacks.test.ts` — Netscape/header adversarial: CRLF tricks, field-count attacks, numeric overflow, attribute binding, multi-line pastes
- `qa-ie-reviewer-audit.test.ts` — reviewer audit: single ms-normalization contract, fractional-epoch export flooring, path-canonicalization guarantees
- `qa-ie-roundtrip-crash.test.ts` — export/import corruption paths: domain-unassigned cookies, control characters, 1000-cookie batches, detection cliffs
- `lock.test.ts` — domain lock service: toggle semantics, durable persistence, corrupt-storage normalization, graceful degradation on storage failures
- `ui-modals.test.ts` — export dialog (format radios, live preview, clipboard copy, Blob download with sanitized filenames), import dialog (paste/file sources, detect & preview summary, duplicate detection across domain spellings, overwrite/skip policy, error list with +K toggle, executor failure recovery), dialog a11y (focus trap, Esc, backdrop, focus restore)
- `shortcuts.test.ts` — `/` search focus guards, Esc layering (modals defer to their own handler), Enter/Cmd+Enter editor submission rules
- `e2e.flow.test.ts` — full lifecycle regression: add → edit → export (all formats) → clear → undo → import → lock → refusals → unlock, plus restricted-page inertness and shortcut wiring over the real skeleton
- `qa-lock-attacks.test.ts` — adversarial domain-lock suite: read/write storage fault injection, concurrent toggle serialization, IDN punycode/unicode parity, corrupt storage normalization, external lock-change chrome sync
- `qa-modal-attacks.test.ts` — adversarial modal suite: hidden-pane focus-trap exclusion, stacked-modal Escape/Tab ordering, autofocus on open, UTF-8 byte counts, BOM-prefixed inputs, stale-plan invalidation, store-aware duplicate detection, 1000-item and 10 MB pastes
- `qa-shortcut-e2e-attacks.test.ts` — adversarial shortcut & E2E suite: Enter on editor buttons, Clear-All Undo lock gate, TTL expiry under open modals, rapid layer alternation, restricted-page guards
- `ci-release.test.ts` — GitHub Actions CI/CD workflow verification and extension packaging/version-sync validation

## CI/CD & Releases

- **Continuous Integration** (`.github/workflows/ci.yml`): runs on every push and pull request to `main` across Node 20 and 22 — executes `npm ci`, `npm run build`, `npm test`, `npx vitest run --sequence.shuffle`, validates & zips the extension bundle, and uploads the build artifact.
- **Tagged Releases** (`.github/workflows/release.yml`): pushing a version tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) verifies that the tag matches `package.json` and `public/manifest.json`, runs the full test and shuffle suites, and publishes a GitHub Release with `solveran-cookie-manager-v<version>.zip` and `SHA256SUMS.txt`.

### Cookie engine semantics

- **Restricted pages** (`chrome://`, `about:`, `file://`, `data:`, extension pages, …) produce a graceful restricted context with a precise reason — never an exception.
- **Prefix rules**: `__Host-` requires Secure + `Path=/` + no Domain; `__Secure-` requires Secure — matched case-insensitively, exactly like Chromium. Violations are errors with machine-applicable fixes (`set secure=true`, `set path=/`, `clear domain`); the editor can apply them in one click.
- **SameSite=None** (`no_restriction`) without Secure is auto-upgraded to `secure=true` with a visible warning.
- **Expiration dates** are epoch seconds. Values above 10¹¹ are treated as milliseconds and normalized (`÷1000`) with a warning; past, zero, negative, and non-finite values are rejected. Floating-point seconds are accepted.
- **Undo**: Clear-All snapshots the wiped cookies into a single-slot buffer with a 5-second undo window; restore re-creates cookies attribute-identically via the same `SetDetails` mapping as a normal save (including their cookie store), skipping already-expired ones.
- **Size budget**: Chrome counts name + value together (RFC 6265 §6.1) — the combined total is warned at over 4096 UTF-8 bytes.
- **Domains are canonicalized**: user-typed domains are punycoded (IDN → `xn--…`), trailing dots are stripped (RFC 6265 §5.1.2), and host-only vs domain cookies are preserved on restore.
- **Value previews**: one-click JSON pretty-print and URL-decode previews; malformed percent-encoding, JSON scalars, and non-JSON values return `null` instead of throwing.

### Import/export formats

All three formats are parsed locally with format **auto-detection** (JSON that fails to parse is reported as an error, not silently ignored):

- **JSON** — EditThisCookie/CookieManager-compatible arrays (a single object also works; `[]` is valid). Items may specify a `url` (domain/path/secure are derived) or a `domain`. `expires` (milliseconds) and `expirationDate`/`expiration` (seconds) are both accepted and normalized; unknown `sameSite` spellings map to the API values or fall back to `unspecified`.
- **Netscape** — the classic `# Netscape HTTP Cookie File` format, with or without the header. Tab- or space-separated 7-column rows, `#HttpOnly_` prefixes honored, `0`/`*` expirations become session cookies. Errors are reported per line with the 1-based line number; values may contain spaces.
- **Header** — request-header strings (`k=v; k2=v2`, optional `Cookie:` prefix) with `Secure`, `HttpOnly`, `SameSite=…`, `Domain=…`, `Path=…`, `Expires=…`, and `Max-Age=…` attributes applied to the preceding pair. Exports intentionally omit attributes (a Cookie request header cannot carry them); header imports without a `Domain` produce host-only cookies that the UI assigns to the active site.

**Partial-batch semantics**: every item is validated through the engine independently — valid items import even when others fail, and each problem is reported with its original item index (and line number for Netscape). **Expired cookies are rejected** with a per-item error rather than imported. Exports are deterministic (sorted by domain, then path, then name, with site-unassigned `domain: ''` rows last) and round-trip byte-identically through JSON and Netscape.

**Epoch normalization happens exactly once**: parsers emit raw values, and the engine's `>10¹¹` heuristic performs the single millisecond→second normalization on import.

**Format caveats** (format-inherent, documented rather than hidden):

- **Netscape** cannot carry `sameSite` (re-exports converge to `unspecified`), drops leading/trailing value whitespace padding, and cannot represent tab/newline/CR in a value — the exporter percent-encodes exactly those three bytes (`%09`/`%0A`/`%0D`) and the importer does **not** decode them. Fractional epoch seconds are floored on export.
- **Header** import/export trims value whitespace; a `;` inside a value splits pairs (the engine warns on such values at save time); `sameSite` is not representable (re-exports use `unspecified`). `=`-form attribute spellings (`Path=`, `Domain=`, …) bind to the **preceding** pair — a cookie literally named `domain` only parses as the first segment.
- **Site-unassigned cookies** (header imports without a `Domain`, `domain: ''`) must get their domain assigned before export is useful: their rows re-import as per-item errors ("Domain is required."), never silent loss — and they sort last so they cannot poison format detection for the rest of a file.
- **Error indices** in import batches are 0-based item indices; Netscape errors additionally carry the 1-based `line` number.

### Domain lock

The padlock button in the header protects the current site from accidental modification. Locked sites are stored in `chrome.storage.local` (`scm.domainLock`) as a list of bare hostnames; while a site is locked, **Clear All, cookie deletion, and cookie saves for that site are refused** with a precise snackbar message, and the domain chip shows a locked treatment. Locking a site collapses any open editor and the create drawer. The lock is exact-host (locking `example.com` does not protect `sub.example.com`), and all lock reads degrade gracefully to "unlocked" if storage fails — a broken storage API never produces an unhandled rejection.

### Import / export UX

- **Export modal** — JSON / Netscape / Header String radio group with a live read-only preview over the current site's cookies, one-click **Copy** (clipboard), and **Download** (`cookies-<site>.json` / `.txt` / `-headers.txt`).
- **Import modal** — paste or file source (`application/json`, `text/plain`), a **Detect & preview** step that reports the detected format, ready/duplicate/error counts and the first five per-item errors (with a `+K more` toggle) *before* anything is applied, and an **Overwrite / Skip** conflict policy against the current jar. Header imports without a domain are assigned to the active site; cookies targeting locked domains are refused individually and reported as `blocked N by lock` in the summary snackbar (`Imported X, skipped Y, failed Z, blocked W by lock`).

### Keyboard shortcuts

- **`/`** — focus the search box (ignored while typing or in a modal).
- **`Esc`** — close the topmost layer: modal → open editor panel → create drawer.
- **`Enter`** — submit the open editor from a single-line field; **`Ctrl/Cmd+Enter`** — submit from anywhere in the form (plain Enter inside the value textarea inserts newlines).

## Privacy

Solveran Cookie Manager performs **every** operation locally. It makes no network requests, collects no analytics, and stores nothing outside `chrome.storage.local` / your browser's own cookie jar.

## License

MIT
