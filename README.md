# t3Browse

Token-efficient, real-Chrome browser control for AI coding agents (**T3 Code**, **Claude Code**, **Codex**, **Antigravity**, and **OpenCode**).

t3Browse connects directly to your existing Google Chrome window via a lightweight MV3 extension and localhost Node/TypeScript daemon—preserving your logins and cookies, organizing agent work in named Chrome tab groups, never hijacking or closing your own tabs, and running everyday reading and DOM actions silently in **Hybrid Quiet Mode** with **zero debugging banner**.

---

## Key Capabilities

- **Uses your current Chrome** — no extra browser window, no headless profile, no re-logging in, zero per-action permission prompts after one-time setup.
- **Hybrid Quiet Mode (Zero Debugging Bar)** — reads (`outline`, `text`, `markdown`, `html`, `tables`, `links`, `find`, `extract`, `snapshot`, `diff`), active viewport screenshots, navigation, scrolling, and standard DOM actions—including **cross-origin iframes**—run via `chrome.scripting.executeScript` + `chrome.tabs` without attaching `chrome.debugger`.
- **On-Demand CDP with 5s Auto-Detach** — operations that strictly need Chrome DevTools Protocol (`network`/`console` capture, `route` mocking/blocking, `pdf`, full-page/clipped/annotated screenshots, device emulation, `<canvas>`/`contentEditable` trusted events, file upload, JS dialogs) attach on demand and automatically detach after **5 seconds** of idle time once no capture/emulation/route hold is active.
- **Named Task Tab Groups & Zero Tab Leaks** — agent-created tabs live inside color-coded Chrome tab groups (one per task) and close automatically on `finish`, idle TTL, or MCP client exit. Your own tabs can be shared in place (`tabs use`) without moving, regrouping, or closing them.
- **Single-Source-of-Truth DOM Engine** — one compiled DOM operations module (`src/shared/dom-ops.ts`) powers both Quiet Mode (`chrome.scripting`) and CDP/OOPiF fallback identically.
- **Built-in Safety & Redaction** — human-only Pause/Resume kill switch, Protected Sites allow/blocklist with banking & password-manager presets, live last-10 Activity audit log in the extension popup, and automatic secret/PII redaction across snapshots, `rawHtml`, `extract`, `network` bodies, and `storage`/`cookies`.

---

## Quickstart

### 1. Install, build, and wire up your agents

```bash
npm install
npm run setup
```

*(On Windows PowerShell with restricted `.ps1` execution policy, use `npm.cmd install` and `npm.cmd run setup`.)*

`setup` generates a 256-bit localhost auth token, builds `dist/`, installs the `t3browse` CLI shim, and configures every detected MCP agent (`Claude Code`, `Codex`, `Antigravity`, `OpenCode`) plus prints the JSON entry for T3 Code or custom MCP clients.

Pick your preferred MCP tool footprint during setup:

```bash
t3browse setup --tools standard   # default: 5 tools (~1.4k schema tokens)
t3browse setup --tools ultra      # minimal: 2 tools — tabs + run (~515 tokens)
t3browse setup --tools granular   # 12 tools — adds dedicated read_* tools (~2.2k tokens)
```

### 2. Load the Chrome extension (one time)

1. Open Google Chrome and navigate to `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `dist/extension`
4. Verify your installation anytime with:

```bash
t3browse doctor
```

---

## MCP Tool Surface (`standard` profile)

| Tool | Purpose |
| :--- | :--- |
| **`tabs`** | `list`, `open` (into a named Chrome tab group), `use` (share an existing user tab in place by URL/title/`active`), `close`, `release`, `finish`, `group_update`. Supports inline `view` on `open`/`use` for 1-turn page load + read. |
| **`view`** | Progressive-disclosure reader & inspector: `outline`, `text`, `markdown`, clean `html` (or redacted `rawHtml`), `tables`, `links`, `find`, `extract` (CSS selector map `{ field: "css[@attr]" }` / `{ rows: { selector, fields } }`), `snapshot`, `diff`, `screenshot` (with optional Set-of-Marks `annotate: true`), `console`, `network` (smart JSON digest + secret redaction + `[id=...]` drill-down), `downloads`, and `pdf`. Lossless pagination via `offset` / `maxChars`. |
| **`act`** | Batched browser actions with auto-wait and automatic compact `diff` return: `click`, `dblclick`, `hover`, `fill`, `type`, `press`, `select`, `check`, `scroll` (window or inner scroll container), `navigate`, `back`, `forward`, `reload`, `wait` (text, selector, `responseUrl`/`responseStatus`, or `download`), `drag`, `upload`, `dialog`. Targets by `[eN]` ref, CSS selector, `label`, `text`, `role`, or `x`/`y`. |
| **`run`** | Async JavaScript code-mode sandbox (`page` + `tabs` helpers) for multi-step workflows, parallel tab scraping, `page.extract()`, `page.storage()`, `page.route()`/`page.unroute()`, and `page.downloads()` in a single agent turn. |
| **`manage`** | `resize`, `emulate` (mobile, dark/light color scheme, UA, geolocation, timezone), `reset_emulation`, `capture_start` / `capture_stop` (console & network), redacted `storage` (`read` / `set` / `clear` for `localStorage`, `sessionStorage`, `cookies`), CDP request `route` (`add` mock/block, `list`, `clear`), and `status`. |

---

## Hybrid Quiet Mode vs. On-Demand CDP

| Operation | Execution Path | Chrome Debugging Bar |
| :--- | :--- | :--- |
| `outline`, `text`, `markdown`, `html`, `tables`, `links`, `find`, `extract`, `snapshot`, `diff` | `chrome.scripting.executeScript` (main frame + cross-origin iframes) | **None** |
| Standard `click`, `hover`, `fill`, `select`, `check`, `press`, `scroll`, `drag` (including cross-origin iframes) | `chrome.scripting.executeScript` | **None** |
| Active viewport `screenshot`, `navigate`, `back`, `forward`, `reload`, `storage` (web storage) | `chrome.tabs` + `chrome.scripting` | **None** |
| `<canvas>` / `contentEditable` trusted clicks, `trusted: true`, `upload`, `dialog`, `pdf`, full-page / clipped / annotated screenshots, `cookies` | On-demand `chrome.debugger` (auto-detaches after **5s** idle) | Brief (~5s), then clears |
| `network` / `console` capture, `emulate`, `route` (CDP `Fetch`), `waitForResponse` | `chrome.debugger` while active (`waitForResponse` cleans up immediately in `finally`) | Active only while enabled |

---

## Safety, Privacy & Human-Only Controls

- **Global Pause / Resume** — pause all agent automation immediately from the Chrome toolbar popup or CLI (`t3browse pause` / `t3browse resume`). All attached debuggers detach instantly.
- **Protected Sites** — block agents from opening, reading, or attaching to sensitive domains (exact host + all subdomains). Redirects onto protected domains auto-detach immediately. Includes one-click **Presets** (`1password.com`, `bitwarden.com`, `chase.com`, `bankofamerica.com`, `wellsfargo.com`, `paypal.com`, `venmo.com`, `coinbase.com`, `robinhood.com`).
- **Strictly Human-Only Boundary** — Pause/Resume and Protected Domain controls exist **only** in the Chrome extension popup and localhost human CLI endpoints (`/safety/*`). They are **never** exposed to MCP agents or the `run` sandbox.
- **Secret Redaction** — password inputs, payment fields, CSRF meta tags, sensitive JSON/storage/cookie keys, and secret token value patterns are automatically masked (`••••` / `[REDACTED]`) before returning to an agent.
- **Activity Audit Log** — click the footer ticker in the t3Browse Chrome popup to inspect the rolling last-10 agent actions with latencies and timestamps.

---

## CLI Reference

```bash
# Setup, health, and daemon management
t3browse setup [--agents claude,codex,antigravity,opencode|all|detected] [--tools standard|ultra|granular] [--uninstall]
t3browse doctor
t3browse status
t3browse daemon [--stop | --restart]

# Human-only safety controls
t3browse pause
t3browse resume
t3browse protect [list | add <domain> | remove <domain> | preset]

# Direct browser control from terminal
t3browse tabs list [--query <q>]
t3browse tabs open <url> --task "<name>" [--view outline|snapshot|text|markdown] [--focus]
t3browse tabs use [url] [--active] [--title <t>] [--view outline|snapshot|text|markdown]
t3browse tabs finish [--task "<name>"]
t3browse view [--tab <id>] [--mode outline|text|markdown|html|tables|links|find|extract|snapshot|diff|screenshot|console|network|downloads|pdf] [--offset N] [--annotate]
t3browse act <action> [target] [value] [--tab <id>] [--label <lbl>] [--response-url <pat>] [--download]
t3browse run "<code>" [--tab <id>]
t3browse manage <resize|emulate|reset_emulation|capture_start|capture_stop|storage|route|status> [flags]
```

---

## Development & Verification

```bash
npm run typecheck           # TypeScript strict check
npm run build               # Compiles single-source DOM bundle, daemon/MCP/CLI, and Chrome extension
npm test                    # 37 unit + end-to-end protocol, security, Quiet Mode & primitive tests
npm run bench               # Live Chrome multi-scenario benchmark suite
npm run bench:tokens        # MCP schema & page reading token efficiency benchmark
npm run bench:reliability   # Live Chrome auto-wait, inner scroll, and OOPiF verification
npm run bench:processing    # Live Chrome pagination, extract, network digest & Set-of-Marks verification
npm run bench:quiet         # Live Chrome Quiet Mode (0 CDP), quiet cross-origin iframe, storage, route & download verification
```

*(After rebuilding extension code, click **Reload** once on **t3Browse** in `chrome://extensions`; the daemon itself auto-reloads automatically via build-hash comparison.)*
