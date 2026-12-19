<p align="center">
  <a href="https://github.com/greene80501/t3Browse">
    <img src="./src/extension/icons/icon.svg" width="80" height="80" alt="t3Browse icon" />
  </a>
</p>

<h1 align="center">t3Browse</h1>

<p align="center">Fast, token-efficient real-Chrome control for T3 Code and MCP coding agents.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="./docs/t3-code.md">T3 Code Guide</a> ·
  <a href="#measured-performance">Benchmarks</a> ·
  <a href="#mcp-tool-surface-standard-profile">MCP Tools</a> ·
  <a href="#safety-privacy--human-only-controls">Safety</a> ·
  <a href="#cli-reference">CLI</a>
</p>

> **Unofficial community project:** `t3Browse` is an independent, open-source MCP companion built to work alongside [T3 Code](https://github.com/pingdotgg/t3code) and other MCP coding agents. It is **not** affiliated with, endorsed by, or maintained by T3 Tools, Inc.

t3Browse connects coding agents to your running Chrome profile through an extension and a local daemon. Agents can use existing sign-ins and read sites in a reusable background tab. Chrome's debugger requires approval in the extension popup.

Configure it once in T3 Code (`~/.t3/userdata/settings.json`), and every provider T3 Code runs — **Claude Code**, **Codex**, **Grok Build**, **OpenCode**, **Antigravity**, **Kiro**, and **ACP agents** — gets real-Chrome control automatically.

---

## Why t3Browse with T3 Code?

T3 Code's built-in preview browser (`preview_*`) is great for localhost dev servers, picking elements into the composer, and screen recordings. **t3Browse** fills the gap when an agent needs your **real Chrome**:

| | T3 Code Built-in Preview | Claude in Chrome | **t3Browse** |
| :--- | :--- | :--- | :--- |
| **Live Chrome logins / SSO / 2FA** | One-time cookie import (blocked on Windows Chrome by app-bound encryption) | Yes | **Yes** — Windows, macOS & Linux |
| **Works across all T3 Code providers** | Yes | Direct Anthropic `/login` only | **Yes** — Claude, Codex, Grok Build, OpenCode, Antigravity, Kiro, ACP |
| **Share your existing Chrome tabs in place** | No | Partial | **Yes** — never moves, regroups, or closes your tabs |
| **Chrome debugging banner** | N/A | Shown during debugger ops | Only after temporary approval in the popup |
| **Token budget** | Full DOM / screenshots | Standard | **95–98% smaller** (`outline` → `section` → `diff`, 456–1,337 schema tok) |
| **Human-only kill switch & site blocklist** | Take control | Per-action prompts | **Global Pause + Protected Sites** (banking/password presets, unreachable by agents) |

See the **[T3 Code Integration Guide](./docs/t3-code.md)** for setup with `Settings → Tools`, per-project overrides, multi-provider handoffs, and the bundled `t3browse` skill.

---

## What you get

- **Native T3 Code setup.** `t3browse setup` auto-detects and writes directly to `~/.t3/userdata/settings.json` (honoring `T3CODE_HOME`), plus standalone Claude Code, Codex, Antigravity, OpenCode, Grok Build / Cursor, Kiro, fx, and Claude Desktop.
- **Use existing tabs in place.** Agents can read your open tabs without moving them into task groups.
- **Reuse a reading tab.** Sequential visits share one temporary background tab per task. Chrome groups simultaneous tabs by default.
- **Keep selected results.** Keep the original page and its history before cleanup. The popup lists individual tabs and lets you keep or close them.
- **Control debugger access.** Ordinary navigation and page reads use Chrome's tabs and scripting APIs. Advanced operations require a temporary approval.
- **Built-in Safety & Redaction.** Human-only Pause/Resume kill switch, Protected Sites domain blocklist with banking & password-manager presets, live last-10 Activity log in the extension popup, and automatic secret/PII redaction across snapshots, `rawHtml`, `extract`, `network` bodies, and `storage`/`cookies`.
- **Fast & Lean.** Thin 15 KB standalone MCP entrypoint (`dist/mcp.mjs`), resident daemon with build-hash auto-reload, and single-source-of-truth DOM engine (`src/shared/dom-ops.ts`).

---

## Measured performance

Benchmarked live on Google Chrome via `npm run bench:suite` ([`bench/results/latest.json`](./bench/results/latest.json)):

| Metric | Result | Notes |
| :--- | :--- | :--- |
| **`tabs.list`** | **1.2 ms** p50 | Resident localhost daemon |
| **`view outline`** | **1.3 ms** p50 · **98 tok** | **-95.8%** vs. raw HTML (2,323 tok) |
| **`view extract`** (CSS schema) | **1.4 ms** p50 · **60 tok** | **-97.4%** vs. raw HTML |
| **`view snapshot`** (2,000 rows / 14k nodes) | **6.3 ms** p50 · **371 tok** | **-98.5%** vs. raw HTML (25,009 tok) |
| **`view diff`** (2,000 rows, 1 mutation) | **12 tok** | **-96.8%** vs. full snapshot |
| **`act fill + click`** | **6.4 ms** p50 | Smart DOM settle, zero fixed sleep |
| **Network JSON digest** (120-item API) | **120 tok** | **-97.0%** vs. raw JSON (4,045 tok), secrets redacted |
| **Quiet Mode coverage** | **13 / 13 (100%)** | **0 CDP calls** across everyday reads & DOM actions |
| **MCP schema footprint** | **456 – 1,337 tok** | `ultra` (2 tools) / `standard` (5 tools) |

---

## Install

Requirements: **Node.js 20+** (22+ recommended) and **Google Chrome**.

### 1. Clone, build, and wire up T3 Code (and any other agents)

```bash
git clone https://github.com/greene80501/t3Browse.git
cd t3Browse
npm install
npm run setup
```

*(On Windows PowerShell with restricted `.ps1` execution policy, use `npm.cmd install` and `npm.cmd run setup`.)*

`setup` generates a 256-bit localhost auth token, builds `dist/`, installs the `t3browse` CLI shim to `~/.local/bin`, and automatically configures **T3 Code** (`~/.t3/userdata/settings.json`) and any detected standalone agents.

Useful setup flags:

```bash
t3browse setup --t3 --skill            # Configure T3 Code only + install the t3browse Agent Skill
t3browse setup --tools standard        # default: 5 tools (~1.3k schema tokens)
t3browse setup --tools ultra           # minimal: 2 tools — tabs + run (~456 tokens)
t3browse setup --tools granular        # 13 tools — adds dedicated read_* tools (~2.3k tokens)
t3browse skill install                 # Install optional skill teaching agents t3browse vs preview_*
```

> **T3 Code picks up `~/.t3/userdata/settings.json` immediately.** Start a new thread/session and manage it anytime in **Settings → Tools**. You can also open this repo directly in T3 Code — [`t3.json`](./t3.json) pre-configures Build, Test, Typecheck, Doctor, and Benchmark actions.

### 2. Load the Chrome extension (one time)

1. Open Google Chrome and go to `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select `dist/extension`
4. Verify everything is green:

```bash
t3browse doctor
```

---

## MCP Tool Surface (`standard` profile)

| Tool | Purpose |
| :--- | :--- |
| **`tabs`** | Use `visit` for sequential reads, `open` for separate tabs and `use` for existing user tabs. Manage them with `list`, `group`, `keep`, `finish`, `release` and `close`. |
| **`view`** | Progressive-disclosure reader & inspector: `outline`, `text`, `markdown`, clean `html` (or redacted `rawHtml`), `tables`, `links`, `find`, `extract` (CSS selector map `{ field: "css[@attr]" }` / `{ rows: { selector, fields } }`), `snapshot`, `diff`, `screenshot` (with optional Set-of-Marks `annotate: true`), `console`, `network` (smart JSON digest + secret redaction), `downloads`, and `pdf`. Lossless pagination via `offset` / `maxChars`. |
| **`act`** | Batched browser actions with auto-wait and automatic compact `diff` return: `click`, `dblclick`, `hover`, `fill`, `type`, `press`, `select`, `check`, `scroll` (window or inner scroll container), `goto`, `back`, `forward`, `reload`, `wait` (text, selector, `responseUrl`/`status`, or `download`), `drag`, `upload`, `dialog`. Targets by `[eN]` ref, CSS selector, `label`, `text`, `role`, or `x`/`y`. |
| **`run`** | Async JavaScript code-mode sandbox (`page` + `tabs` helpers) for multi-step workflows, parallel tab scraping, `page.extract()`, `page.storage()`, `page.route()`/`page.unroute()`, and `page.downloads()` in a single agent turn. |
| **`manage`** | `resize`, `emulate` (mobile, dark/light color scheme, UA, geolocation, timezone), `reset_emulation`, `capture_start` / `capture_stop` (console & network), redacted `storage` (`read` / `set` / `clear` for `localStorage`, `sessionStorage`, `cookies`), CDP request `route` (`add` mock/block, `list`, `clear`), and `status`. |

---

## Tab lifetime

Use one task name per assignment. Separate MCP client sessions can use identical task names. A group title alone never establishes ownership. Choose a unique name for concurrent tasks that share one client.

| User request | Agent action |
| --- | --- |
| Read known URLs once | In `run`, use `return tabs.readMany({urls,task,view:"links"})`. It returns titles and links in order and closes its own background tab. Use `title` for titles alone or `outline` for sections. |
| Read several pages in sequence | Call `tabs({action:"visit",task,url,view:"outline"})` for each URL. |
| Compare pages at the same time | Use `open` for extra tabs. Close each extra when its work ends. For parallel reads in `run`, `tabs.read({task,url})` closes its own temporary tab after extraction. |
| Keep the current result | Call `tabs({action:"keep",tabId})` immediately. Use `keepOpen:true` when opening a known result. |
| Keep the group | Call `tabs({action:"keep",task})`. |
| Finish with selected results | Call `tabs({action:"finish",task,keepTabIds:[id]})`. Omit the array to clean up all temporary tabs. Verify the returned IDs. |
| Close a result even if previously kept | Call `tabs({action:"close",tabId})`. An explicit `close` with only a task name includes all kept tabs in that task. |
| Stop using a personal tab | Call `tabs({action:"release",tabId})`. The tab stays open. |

Use `tabs({action:"list",task})` to check only this task's remaining IDs and groups. Use inline `view:"links"` on `visit`, `open` or `use` to get the title and links in one call. Use `visit` for follow-up work on a page. The `readMany` helper accepts HTTP and HTTPS URLs. It leaves the selected tab alone and stops on the first error.

Set `grouping` to `auto` (default), `always` or `never` when creating a tab. Selecting or pinning a temporary background tab protects it against automatic cleanup. The extension checks for changed form fields before it reuses a reading tab. Keep important work explicitly.

Agents should finish each task even on errors. A connected MCP process can outlive a conversation. The daemon uses a five-minute idle limit and a three-second grace period after client disconnect by default. It checks ownership again on reconnect. After three failed automatic removals, the popup shows the remaining tab for manual retry. A browser restart or extension reload can clear Chrome session storage. t3Browse leaves unrecognized tabs alone. Use the popup to close kept results after the original client exits.

## Debugger approval

Chrome shows a warning when the debugger attaches. The extension blocks attachment by default. A blocked operation appears in the popup with its tab ID, origin and operation type. If you approve it, retry that operation within 60 seconds. Approval covers that operation type on the specified tab and origin. Check any completed steps before retrying a batch.

Ordinary page reads and visible viewport screenshots can run without the debugger. Background or full-page screenshots, trusted input, file uploads, JavaScript evaluation and capture may require approval. The extension detaches after a single operation. Capture, emulation, routing and pending dialogs can hold the permission for at most 60 seconds. Dismissing Chrome's warning revokes permission. Console and network reads only return recorded data. Start recording explicitly with `capture_start`.

After updating, build the project and reload the installed t3Browse extension at `chrome://extensions`. Start a new MCP client session to pick up the latest tool schema.

---

## Safety, Privacy & Human-Only Controls

- **Global Pause / Resume** — pause all agent automation immediately from the Chrome toolbar popup or CLI (`t3browse pause` / `t3browse resume`). All attached debuggers detach instantly.
- **Protected Sites** — block agents from opening, reading, or attaching to sensitive domains (exact host + all subdomains). Redirects onto protected domains auto-detach immediately. Includes one-click **Presets** (`1password.com`, `bitwarden.com`, `chase.com`, `bankofamerica.com`, `wellsfargo.com`, `paypal.com`, `venmo.com`, `coinbase.com`, `robinhood.com`).
- **Strictly Human-Only Boundary** — Pause/Resume and Protected Domain controls exist **only** in the Chrome extension popup and localhost human CLI endpoints (`/safety/*`). They are **never** exposed to MCP agents or the `run` sandbox.
- **Localhost Origin & Token Auth** — the daemon listens strictly on `127.0.0.1`, requires a 256-bit Bearer token, and rejects browser `Origin` headers.
- **Secret Redaction** — password inputs, payment fields, CSRF meta tags, sensitive JSON/storage/cookie keys, and secret token patterns are automatically masked (`••••` / `[REDACTED]`) before returning to an agent.
- **Activity Audit Log** — click the footer ticker in the t3Browse Chrome popup to inspect the rolling last-10 agent actions with latencies and timestamps.

---

## CLI Reference

```bash
# Setup, skill, health, and daemon management
t3browse setup [--t3 | --agents t3code,claude,codex,antigravity,opencode,cursor,kiro,fx|all|detected] [--tools standard|ultra|granular] [--skill] [--uninstall]
t3browse skill [status | install | uninstall] [--targets agents,claude,codex,opencode|all|detected]
t3browse doctor
t3browse status
t3browse daemon [--stop | --restart]
t3browse --version

# Human-only safety controls
t3browse pause
t3browse resume
t3browse protect [list | add <domain> | remove <domain> | preset]

# Direct browser control from terminal
t3browse tabs list [--query <q>]
t3browse tabs visit <url> --task "<name>" --view outline
t3browse tabs open <url> --task "<name>" [--view outline|snapshot|text|markdown] [--focus]
t3browse tabs use [url] [--active] [--title <t>] [--view outline|snapshot|text|markdown]
t3browse tabs keep [--tab <id> | --task "<name>"]
t3browse tabs close [--tab <id> | --task "<name>"]
t3browse tabs finish [--task "<name>"] [--keep-tabs 12,34]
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
npm test                    # Unit + E2E protocol, installer, security, Quiet Mode & primitive tests
npm run bench:suite         # Comprehensive 6-pillar live Chrome benchmark suite
npm run bench:tokens        # MCP schema & page reading token efficiency benchmark
npm run bench:quiet         # Live Chrome Quiet Mode (0 CDP), cross-origin iframe, storage, route & download verification
```

*(After rebuilding extension code, click **Reload** once on **t3Browse** in `chrome://extensions`; the daemon itself auto-reloads automatically via `dist/build-hash.txt`.)*

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines and PR verification steps.

---

## License

MIT License — see [LICENSE](./LICENSE).

## Unofficial Project & Trademarks

`t3Browse` is an **unofficial** community project maintained by Wyatt Greene (`greene80501`) and is not affiliated with, sponsored by, or endorsed by T3 Tools, Inc. **T3 Code**, **T3 Connect**, **T3 Tools**, and the **T3** logo/wordmark are trademarks of T3 Tools, Inc. The official T3 Code project lives at [github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code) and [t3.codes](https://t3.codes).
