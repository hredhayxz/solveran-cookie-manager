# How to Install & Use Solveran Cookie Manager

A lightweight, ultra-fast, privacy-first **Manifest V3** browser extension for inspecting, editing, importing, and exporting browser cookies. **100% offline** — zero network requests, zero telemetry, zero external scripts.

## Download

1. Download **`solveran-cookie-manager-v0.0.1.zip`** from the [Releases](https://github.com/hredhayxz/solveran-cookie-manager/releases/latest) page.
2. Unzip it to a permanent folder on your computer.

> **One build for all browsers:** Google Chrome, Brave, Microsoft Edge, Opera, Vivaldi, Arc, and other Chromium browsers all use the exact same `solveran-cookie-manager-v0.0.1.zip` package. Mozilla Firefox can also load the same unzipped folder as a temporary add-on.

---

## How to Install

Click the copy icon on the right side of each box to copy the browser URL.

### Google Chrome
1. Copy and paste this URL into your address bar:
```text
chrome://extensions
```
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Brave
1. Copy and paste this URL into your address bar:
```text
brave://extensions
```
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Microsoft Edge
1. Copy and paste this URL into your address bar:
```text
edge://extensions
```
2. Turn ON **Developer mode** (left sidebar toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Opera
1. Copy and paste this URL into your address bar:
```text
opera://extensions
```
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Vivaldi
1. Copy and paste this URL into your address bar:
```text
vivaldi://extensions
```
2. Turn ON **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Arc / Other Chromium Browsers
1. Copy and paste this URL into your address bar:
```text
arc://extensions
```
2. Turn ON **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.

### Mozilla Firefox
1. Copy and paste this URL into your address bar:
```text
about:debugging#/runtime/this-firefox
```
2. Click **Load Temporary Add-on...**
3. Select the **`manifest.json`** file inside the unzipped folder.

> Chromium browsers keep unpacked extensions installed permanently. In Firefox, temporary add-ons remain active until Firefox is restarted.

---

## How to Use

1. Pin **Solveran Cookie Manager** from your browser's Extensions (puzzle piece) menu.
2. Open any website tab and click the blue cookie icon.
3. From the popup you can:
   - **Search & Filter** — Type in the search box or press `/` to filter by name, value, or domain.
   - **Edit Cookies** — Click any cookie row to edit its value, domain, path, expiration, `SameSite`, `HttpOnly`, `Secure`, and `HostOnly` flags. Use **JSON**, **Decode**, or **Copy** right inside the value editor.
   - **Add Cookie** — Click **+ Add Cookie** to create a new cookie for the current site.
   - **Export** — Click **Export** to copy or download cookies as **JSON**, **Netscape**, or **Header String**.
   - **Import** — Click **Import** to paste text or upload a `.json` / `.txt` file with automatic format detection and **Overwrite / Skip** options.
   - **Domain Lock** — Click the padlock icon in the header to lock a site against accidental edits, imports, or **Clear All**.
   - **Clear All + Undo** — Safely clear cookies for the active site; click **Undo** within 5 seconds to restore them.
   - **Theme Switcher** — Switch between **System**, **Light**, and **Dark** modes.

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `/` | Focus the search box |
| `Esc` | Close the topmost modal, editor, or drawer |
| `Enter` | Save from a single-line field |
| `Ctrl+Enter` / `Cmd+Enter` | Save from any field (including multiline values) |
