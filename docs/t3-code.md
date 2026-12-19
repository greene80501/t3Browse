# Using t3Browse with T3 Code

> **Note:** t3Browse is an **unofficial** community MCP server and Chrome extension built to pair with [T3 Code](https://github.com/pingdotgg/t3code). It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

T3 Code ships with an awesome built-in preview browser (`preview_*`) for localhost dev servers, element picking, and screen recordings. **t3Browse** complements it by giving every agent running inside T3 Code direct, silent, token-efficient access to your **real Google Chrome** — live logins, passkeys, SSO, already-open tabs, and all.

---

## Built-in Preview vs. Claude in Chrome vs. t3Browse

| Capability | T3 Code Built-in Preview (`preview_*`) | Claude in Chrome | **t3Browse** |
| :--- | :--- | :--- | :--- |
| **Best for** | Localhost dev servers, composer element picking, screen recordings | Quick Claude-only Chrome tasks | Real Chrome logins, open tabs, multi-provider & token-efficient automation |
| **Live Chrome cookies / SSO / 2FA** | One-time copy only (unavailable for Chrome on Windows due to app-bound encryption) | Yes | **Yes** (Windows, macOS, Linux) |
| **Works with every T3 Code provider** | Yes | Claude direct `/login` only (no Codex, Antigravity, OpenCode, API keys, Bedrock/Vertex) | **Yes** — Claude Code, Codex, Grok Build, OpenCode, Antigravity, Kiro & ACP |
| **Reuse your open Chrome tabs in place** | No (separate browser) | Partial | **Yes** — `tabs use` never moves, regroups, or closes your tabs |
| **Chrome debugging banner** | N/A | Shows bar during debugger ops | Only after approval in the t3Browse popup |
| **Token efficiency** | Full snapshots / screenshots | Standard | **95–98% fewer tokens** (`outline` → `section` → `diff`, 456–1,337 schema tokens) |
| **Human-only safety kill switch & site blocklist** | Take control button | Claude permission prompts | **Global Pause + Protected Sites** (banking/password-manager presets, unreachable by agents) |

They work best **together**: keep T3 Code's built-in preview for your local dev server and UI annotations, and use `t3browse` whenever an agent needs your real Chrome.

---

## Option A: One-command setup (recommended)

From your cloned `t3Browse` directory:

```bash
npm install
npm run build
node dist/bin.mjs setup --t3 --skill
```

*(On Windows PowerShell with restricted `.ps1` execution policy, use `npm.cmd install` and `npm.cmd run build`.)*

What this does automatically:
1. Generates a local 256-bit auth token (`~/.t3browse/token`) and bakes it into `dist/extension/runtime-config.js`.
2. Installs the `t3browse` CLI shim to `~/.local/bin`.
3. Writes `mcpServers.t3browse` directly into **`~/.t3/userdata/settings.json`** (respecting `T3CODE_HOME` if set) using T3 Code's canonical stdio transport format (`atomic write`, preserving all existing settings).
4. Installs the optional **`t3browse` Agent Skill** (`skills/t3browse/SKILL.md`) so agents know when to reach for `t3browse` vs. built-in `preview_*`.

T3 Code watches `~/.t3/userdata/settings.json` and picks up the change immediately — every **new** agent session inside T3 Code gets `t3browse` automatically.

Then load the Chrome extension once:
1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select `<path-to-t3Browse>/dist/extension`.
4. Verify everything with `t3browse doctor`.

---

## Option B: Configure via T3 Code UI (`Settings → Tools`)

If you prefer T3 Code's graphical UI:

1. Build `t3Browse` (`npm install && npm run build`).
2. In T3 Code, open **Settings → Tools → Add MCP server**.
3. Use:
   - **Name:** `t3browse`
   - **Command:** `node` (or the absolute path to your `node` binary)
   - **Args:** `["/absolute/path/to/t3Browse/dist/mcp.mjs"]`
     - Optional minimal footprint (2 tools, ~456 tokens): add `"--tools", "ultra"`
     - Optional granular readers (13 tools, ~2.3k tokens): add `"--tools", "granular"`

Or paste into `~/.t3/userdata/settings.json` under `"mcpServers"`:

```json
{
  "mcpServers": {
    "t3browse": {
      "enabled": true,
      "transport": {
        "type": "stdio",
        "command": "node",
        "args": ["/absolute/path/to/t3Browse/dist/mcp.mjs"],
        "env": []
      }
    }
  }
}
```

Or simply ask any running T3 Code agent:
> *"Add `t3browse` as an MCP server using `node /absolute/path/to/t3Browse/dist/mcp.mjs`."*

T3 Code agents use `t3_mcp_server_update` to register it cleanly.

---

## Teaching T3 Code agents when to use `t3browse`

By default, T3 Code instructs agents to reach for `preview_*` when browser work is requested. Installing the bundled **`t3browse` skill** resolves that cleanly:

```bash
t3browse skill install
```

Check or remove installed skills anytime:

```bash
t3browse skill status
t3browse skill uninstall
```

The skill teaches agents:
- Use `t3browse` for real Chrome (signed-in sites, open tabs, cross-provider tasks, scraping) and `preview_*` for T3 Code's side-panel dev preview and recordings.
- Call `tabs` directly on turn 1 (skipping `manage status`).
- Use `visit` to reuse a temporary background tab. Close extra tabs after their last read.
- Use `keep` before `finish` to preserve the exact result. Explicit task close includes kept tabs.
- Use the extension popup for [temporary debugger approval](../README.md#debugger-approval).
- Respect global Pause and Protected Sites without trying to bypass them.

You can hide the skill per environment or per project in T3 Code via `disabledSkills` in **Settings → Tools** if needed.

---

## Per-project overrides in T3 Code

Want `t3browse` enabled everywhere *except* a specific project, or enabled *only* in one project? T3 Code supports `projectSettingsOverrides` in **Settings → Tools** (select the project in the dropdown) or directly in `~/.t3/userdata/settings.json`:

```json
{
  "projectSettingsOverrides": {
    "<project-id>": {
      "mcpServers": {
        "t3browse": { "enabled": false }
      }
    }
  }
}
```

---

## Avoiding duplicate MCP entries

T3 Code injects servers from `~/.t3/userdata/settings.json` on top of whatever each provider loads from its own config file (`~/.claude.json`, `~/.codex/config.toml`, etc.).

- **If you primarily use agents inside T3 Code:** run `t3browse setup --t3` so `t3browse` lives in one place (`~/.t3/userdata/settings.json`) and every T3 Code provider inherits it cleanly.
- **If you also use Claude Code / Codex / OpenCode in a standalone terminal:** running `t3browse setup` configures both T3 Code and your detected standalone CLIs. Every MCP client connects to the **same** resident `t3Browse` localhost daemon (`127.0.0.1:19222`), so there is only ever one Chrome extension bridge.

---

## Multi-provider handoffs & worktrees

Because `t3Browse` runs as a single resident localhost daemon connected to your Chrome window:
- **Mid-thread model/provider switches** (e.g. Claude Code handing off to Codex or Antigravity in the same T3 Code thread) share the exact same live Chrome window and cookies with zero cold-start penalty.
- Separate MCP clients isolate task tabs even when their group titles match. Choose distinct task names for parallel assignments in the same client.
- **T3 Code remote environments:** `t3Browse` drives Chrome on the machine where the agent executes. On a headless Linux remote server without Chrome, keep using T3 Code's headless `preview_*` browser and enable `t3browse` on your local desktop environment.

---

## Troubleshooting

Run `t3browse doctor` first — it checks Node.js, build artifacts, token parity, daemon status, Chrome extension connection, CLI shim `PATH`, T3 Code `settings.json` (including whether `t3browse` is disabled or points to a stale path), and skill status.

- **Custom `T3CODE_HOME`:** `t3browse setup` and `t3browse doctor` automatically honor `T3CODE_HOME` if set.
- **T3 Code doesn't show `t3browse` yet:** Start a new agent session/thread (T3 Code applies MCP server changes when the next session starts) and check **Settings → Tools** to verify `t3browse` is enabled.
- **Extension shows "Standby" in Chrome:** The daemon stays resident and wakes automatically on the first `tabs` tool call. If you just rebuilt `t3Browse`, click **Reload** once on `t3Browse` in `chrome://extensions`.
- **Windows PowerShell script policy:** Run `npm.cmd` instead of `npm`, or invoke `t3browse.cmd` from `%USERPROFILE%\.local\bin`.
