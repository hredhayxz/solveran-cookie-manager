<p align="center">
  <img src="public/icons/icon128.png" alt="Solveran Cookie Manager icon" width="80" height="80" />
</p>

<h1 align="center">Solveran Cookie Manager</h1>

<p align="center">
  <strong>A lightweight, ultra-fast, privacy-first Manifest V3 browser extension for inspecting, editing, importing, and exporting cookies.</strong><br />
  100% offline &mdash; zero network requests, zero telemetry, zero external scripts.
</p>

<p align="center">
  <a href="https://github.com/hredhayxz/solveran-cookie-manager/actions/workflows/ci.yml">
    <img src="https://github.com/hredhayxz/solveran-cookie-manager/actions/workflows/ci.yml/badge.svg" alt="CI Status" />
  </a>
  <a href="https://github.com/hredhayxz/solveran-cookie-manager/releases">
    <img src="https://img.shields.io/github/v/release/hredhayxz/solveran-cookie-manager?display_name=tag&color=0B57D0" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Manifest-V3-0B57D0" alt="Manifest V3" />
  <img src="https://img.shields.io/badge/Tests-865%20passing-188038" alt="865 Tests Passing" />
  <img src="https://img.shields.io/badge/Telemetry-Zero-188038" alt="Zero Telemetry" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-5F6368" alt="MIT License" />
  </a>
</p>

---

## Highlights

- **100% Local & Privacy-First** — Every operation runs strictly inside your browser with a strict Manifest V3 CSP (`script-src 'self'; object-src 'self'`). No analytics, no remote calls, and no data ever leaves your device.
- **Material Design 3 UI (Light, Dark & System)** — Crisp `420px` Chrome-native popup built on an 8dp spatial grid, WCAG AA contrast tokens, smooth `150ms` accordion transitions, and synchronous zero-flash theme boot.
- **Inline Cookie Editor with Smart Validation** — Inspect and edit `Name`, `Value` (with one-click **JSON pretty-print**, **URL-decode**, and **Copy**), `Domain`, `Path`, `Expiration` / Session toggle, `SameSite`, `HostOnly`, `HttpOnly`, and `Secure`. Automatically enforces `__Host-`, `__Secure-`, and `SameSite=None` rules with one-click autofix chips.
- **Multi-Format Import & Export** — Seamless **JSON** (EditThisCookie / CookieManager-compatible), **Netscape HTTP Cookie File** (`#HttpOnly_` supported), and **Cookie Header String** (`k=v; k2=v2`) export (Copy or Download) and import (Paste or `.json`/`.txt` upload) with format auto-detection, preview summary, per-item error reporting, and **Overwrite / Skip** conflict handling.
- **Domain Protection Lock** — Lock sensitive sites with one click in the header (`chrome.storage.local`) to block accidental `Clear All`, deletion, saves, imports, and undo restores on protected hosts (IDN / punycode aware).
- **Safe Clear All with 5-Second Undo** — Instantly wipe cookies for the active site with a 5-second **Undo** snackbar that restores wiped cookies with identical attributes and cookie store.
- **Keyboard-First Workflow** — `/` to search, `Esc` to close the topmost layer, `Enter` / `Ctrl+Enter` (`Cmd+Enter`) to save.

---

## Installation

Requires any Chromium-based browser **version 116 or newer** (Google Chrome, Brave, Microsoft Edge, Arc, Opera, Vivaldi) or **Mozilla Firefox**.

### Option 1: Install from GitHub Releases (Recommended)

1. Download the latest `solveran-cookie-manager-v0.0.1.zip` (and optionally `SHA256SUMS.txt`) from the [Releases](https://github.com/hredhayxz/solveran-cookie-manager/releases) page.
2. *(Optional)* Verify the download integrity:
   ```bash
   shasum -a 256 -c SHA256SUMS.txt
   ```
3. Unzip the archive to a permanent folder on your machine.
4. Load the extension in your browser:
   - **Google Chrome:** Open `chrome://extensions` → enable **Developer mode** (top-right) → click **Load unpacked** → select the unzipped folder.
   - **Brave:** Open `brave://extensions` → enable **Developer mode** (top-right) → click **Load unpacked** → select the unzipped folder.
   - **Microsoft Edge:** Open `edge://extensions` → enable **Developer mode** (left sidebar) → click **Load unpacked** → select the unzipped folder.
   - **Opera / Vivaldi / Arc / other Chromium browsers:** Open your extensions page (`opera://extensions`, `vivaldi://extensions`, or `arc://extensions`) → enable **Developer mode** → click **Load unpacked** → select the unzipped folder.
   - **Mozilla Firefox:** Open `about:debugging#/runtime/this-firefox` → click **Load Temporary Add-on...** → select `manifest.json` inside the unzipped folder. *(Note: Temporary add-ons remain loaded until Firefox restarts; Chromium browsers persist unpacked installs permanently.)*
5. Pin **Solveran Cookie Manager** to your browser toolbar from the Extensions (puzzle piece) menu.

### Option 2: Build from Source

Requires **Node.js ≥ 20**.

```bash
git clone https://github.com/hredhayxz/solveran-cookie-manager.git
cd solveran-cookie-manager
npm install
npm run build
```

Then follow Step 4 above and select the generated `dist/` directory.

---

## Permissions & Privacy

Solveran Cookie Manager requests only the minimum Manifest V3 permissions required to manage cookies for your active tab:

| Permission | Why It Is Needed |
| --- | --- |
| `cookies` | Read, create, update, and delete browser cookies. |
| `activeTab` & `tabs` | Identify the active tab's URL/domain so only relevant cookies are shown (and detect restricted pages like `chrome://`). |
| `storage` | Persist your theme preference (`scm.theme`) and domain lock list (`scm.domainLock`) locally in `chrome.storage.local`. |
| `<all_urls>` *(host permission)* | Required by Chromium's `chrome.cookies` API to read and modify cookies across the sites you visit. |

- **Zero network access:** The extension never sends HTTP requests, telemetry, crash reports, or third-party scripts.
- **XSS-hardened rendering:** All dynamic cookie names, values, domains, and paths are rendered strictly via `textContent` (never `innerHTML`).

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `/` | Focus the search box (ignored while typing or when a modal is open). |
| `Esc` | Close the topmost layer: modal → expanded cookie editor → create drawer. |
| `Enter` | Save the open editor from a single-line input (buttons, selects, and textareas keep native behavior). |
| `Ctrl+Enter` / `Cmd+Enter` | Save the open editor from any field, including the multiline value textarea. |

---

## Import & Export Formats

All parsing and formatting happen locally with automatic format detection (UTF-8 BOM safe):

| Format | Export Output | Import Support |
| --- | --- | --- |
| **JSON** | Deterministic pretty-printed array (EditThisCookie / CookieManager compatible) | JSON array or single object; accepts `url` or `domain`, `expirationDate`/`expiration` (s) or `expires` (ms), and `sameSite` aliases. |
| **Netscape** | Standard `# Netscape HTTP Cookie File` (7 tab-separated columns, `#HttpOnly_` preserved) | Tab- or space-separated rows with or without header; `0`/`*` become session cookies; reports 1-based line numbers on error. |
| **Header String** | Request-header `name=value; name2=value2` format | Optional `Cookie:` prefix + `Secure`, `HttpOnly`, `SameSite`, `Domain`, `Path`, `Expires`, and `Max-Age` attributes; host-only pairs assign to the active site. |

### Validation & Engine Semantics

- **Partial-batch imports:** Each item is validated independently — valid cookies import even when other rows fail, with exact item index / Netscape line-number errors and a `+K more` expander. Expired cookies are rejected rather than silently imported.
- **Prefix enforcement:** `__Host-` requires `Secure=true`, `Path=/`, and no `Domain`; `__Secure-` requires `Secure=true` (matched case-insensitively, mirroring Chromium). One-click autofix chips repair violations directly in the editor.
- **SameSite=None safety:** `no_restriction` without `Secure` is automatically upgraded to `Secure=true` with a visible warning.
- **Size & timestamp guards:** Warns when combined `name + value` exceeds Chromium's `4096`-byte UTF-8 budget (RFC 6265 §6.1). Normalizes millisecond epochs (`> 10¹¹`) to seconds once and rejects past, zero, negative, or non-finite timestamps.
- **IDN & canonicalization:** Punycodes internationalized domains (`münchen.de` ↔ `xn--mnchen-3ya.de`), strips trailing dots (RFC 6265 §5.1.2), and canonicalizes paths before saving.
- **Restricted schemes:** Pages such as `chrome://`, `edge://`, `about:blank`, `file://`, and extension pages display a clear unsupported-page state with zero unhandled errors.
- **Format caveats:** Netscape cannot encode `sameSite` (converges to `unspecified`), floors fractional timestamps, and percent-encodes tab/LF/CR (`%09`/`%0A`/`%0D`) on export. Header strings omit attributes on export and cannot represent `sameSite`.

---

## Domain Lock

Click the **padlock icon** in the header to protect the current host:

- Locked hosts are stored as canonical lowercase ASCII/punycode hostnames in `chrome.storage.local` (`scm.domainLock`).
- While locked, **Clear All**, **cookie deletion**, **cookie saves**, **imports targeting that host**, and **Clear-All Undo restores** are all refused with a clear snackbar notification.
- Lock scope is exact-host (locking `example.com` does not lock `sub.example.com`), concurrent toggles are serialized, and external storage changes stay synced via `chrome.storage.onChanged`.

---

## Development

```bash
npm install
npm run dev            # Watch-mode Vite build (reload extension after changes)
npm run build          # Strict TypeScript check (tsc --noEmit) + production build to dist/
npm run package        # Build, validate MV3 bundle, and emit release/*.zip + SHA256SUMS.txt
npm test               # Run the full Vitest suite
npm run test:watch     # Interactive watch mode
npm run test:coverage  # Coverage report
npm run icons          # Regenerate PNG icons (16/32/48/128 px)
```

### Architecture

```text
├── .github/workflows/
│   ├── ci.yml                    # Node 20/22 CI: build, test, shuffle test, bundle artifact
│   └── release.yml               # Tagged release pipeline (v*.*.*) → zip + SHA256SUMS.txt
├── popup.html                    # MV3 CSP-safe popup entry (no inline scripts)
├── public/
│   ├── manifest.json             # Manifest V3 config (minimal permissions, strict CSP)
│   ├── themeBoot.js              # Synchronous pre-paint theme boot (zero dark-mode flash)
│   └── icons/                    # Brand icons (16/32/48/128 px)
├── scripts/
│   ├── generate-icons.mjs        # Dependency-free PNG icon generator
│   └── package-extension.mjs     # MV3 bundle validator, version-sync check & zip packager
├── src/
│   ├── background/main.ts        # Service worker: seeds default local preferences on install
│   ├── services/                 # Pure TypeScript engine (zero DOM dependencies)
│   │   ├── types.ts              # ScmCookie, TabContext, CookieDraft, ServiceResult
│   │   ├── tabContext.ts         # URL/domain resolution & restricted-scheme classification
│   │   ├── cookieService.ts      # CRUD, validation, autofix, UndoBuffer, value previews
│   │   ├── importExportService.ts # JSON / Netscape / Header parsers, exporters & auto-detect
│   │   └── lockService.ts        # Serialized domain lock storage with IDN normalization
│   ├── popup/                    # Material Design 3 popup UI (420px)
│   │   ├── main.ts               # Boot, header, search, action bar, lock sync, undo snackbar
│   │   ├── theme.ts              # System / Light / Dark manager with matchMedia live sync
│   │   ├── store.ts              # Observable state store & search filtering
│   │   ├── list.ts               # Expandable cookie rows, badges & CSS grid accordion
│   │   ├── editor.ts             # Inline editor, live validation, autofix chips & previews
│   │   ├── modals.ts             # Accessible Export & Import modals (focus trap, stack Esc)
│   │   ├── shortcuts.ts          # Keyboard shortcut manager
│   │   └── dom.ts                # Safe DOM helpers & SVG XML-namespace parser
│   └── styles/popup.css          # M3 Light/Dark semantic tokens & component styles
└── tests/
    ├── setup.ts                  # JSDOM test setup (Chrome mock + matchMedia stub)
    ├── mocks/                    # Chromium-faithful chrome.cookies/storage/tabs/runtime mocks
    └── unit/                     # 38 unit, integration, adversarial QA & E2E suites
```

---

## Testing & CI/CD

Run `npm test` — **865 tests across 38 suites, 100% passing** (also verified on every PR under `npx vitest run --sequence.shuffle` across Node 20 and Node 22).

<details>
<summary>View all 38 test suites</summary>

- **Toolchain & Packaging:** `toolchain.test.ts`, `build-config.test.ts`, `chrome-mock.test.ts`, `ci-release.test.ts`
- **Core Cookie Engine:** `tabContext.test.ts`, `cookieService.crud.test.ts`, `cookieService.validation.test.ts`, `cookieService.undo.test.ts`, `lock.test.ts`
- **Import / Export Parsers:** `importExport.detect.test.ts`, `importExport.json.test.ts`, `importExport.netscape.test.ts`, `importExport.header.test.ts`, `importExport.import.test.ts`, `importExport.roundtrip.test.ts`
- **Popup UI & Shortcuts:** `ui-theme.test.ts`, `ui-store.test.ts`, `ui-list.test.ts`, `ui-editor.test.ts`, `ui-modals.test.ts`, `ui-boot.test.ts`, `shortcuts.test.ts`, `e2e.flow.test.ts`
- **Adversarial QA & Edge-Case Matrices:** `qa-validation-matrix.test.ts`, `qa-domain-protocol.test.ts`, `qa-undo-crash.test.ts`, `qa-engine-audit.test.ts`, `qa-ie-json-attacks.test.ts`, `qa-ie-netscape-header-attacks.test.ts`, `qa-ie-roundtrip-crash.test.ts`, `qa-ie-reviewer-audit.test.ts`, `qa-ui-theme-a11y.test.ts`, `qa-ui-render-xss.test.ts`, `qa-ui-flow-crash.test.ts`, `qa-ui-spec-compliance.test.ts`, `qa-lock-attacks.test.ts`, `qa-modal-attacks.test.ts`, `qa-shortcut-e2e-attacks.test.ts`

</details>

### Creating a Release

1. Update `"version"` in both `package.json` and `public/manifest.json` so they match.
2. Tag and push to trigger `.github/workflows/release.yml`:
   ```bash
   git tag v0.0.1
   git push origin v0.0.1
   ```
   GitHub Actions builds, runs the full + shuffled test suites, verifies tag/manifest/package version parity, and publishes a GitHub Release with `solveran-cookie-manager-v0.0.1.zip` and `SHA256SUMS.txt`.

---

## Contributing

Issues and pull requests are welcome! Please run `npm run build && npm test` before opening a PR.

## Author

Built by **Md Alhaz Mondal Hredhay** ([@hredhayxz](https://github.com/hredhayxz)) — [Solveran](https://solveran.com).

## License

Licensed under the [MIT License](LICENSE).
