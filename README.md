# t3Browse

Token-efficient real-Chrome browser control for AI coding agents (**T3 Code**, **Claude Code**, **Codex**, **Antigravity**, and **OpenCode**).

## Features

- **Uses your current Chrome** with your existing logins — zero permission prompts after one-time setup.
- **Named Chrome tab groups** for agent tasks, with automatic cleanup when finished or disconnected.
- **Use existing tabs in place** — share a link or say *"use my current tab"* without moving, regrouping, or closing your tab.
- **Token-efficient reading & execution:**
  - Progressive-disclosure `view` modes (`outline`, `text`, `markdown`, clean `html`, `tables`, `links`, `find`, `snapshot`, `diff`, `screenshot`, `console`, `network`, `pdf`).
  - One-turn `tabs open/use` with inline `view`.
  - Zero-snapshot semantic actions (`click` by `text`, `fill` by `label`), batched `act` steps, and async JS code-mode (`run`).
  - Three MCP tool profiles: `standard` (5 tools), `ultra` (2 tools), and `granular` (dedicated `read_*` tools).

## Setup

1. **Install, build, and configure your agents:**
   ```bash
   npm install
   npm run setup
   ```
   *(On Windows PowerShell, use `npm.cmd` if `.ps1` scripts are restricted.)*

2. **Load the Chrome extension (one time):**
   - Open `chrome://extensions` in Google Chrome
   - Enable **Developer mode**
   - Click **Load unpacked** and select `dist/extension`

## MCP Profiles

Run the MCP server with `--tools <profile>` (or set `T3BROWSE_TOOLS`):

- `standard` *(default)* — 5 tools: `tabs`, `view`, `act`, `run`, `manage`
- `ultra` — 2 tools: `tabs`, `run`
- `granular` — adds dedicated `read_page_outline`, `read_page_text`, `read_page_markdown`, `read_section_html`, `read_tables`, `read_links`, `find_in_page`

## Development

```bash
npm run typecheck
npm run build
npm test
npm run bench
npm run bench:tokens
```
