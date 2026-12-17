---
name: t3browse
description: Control the user's real Google Chrome (signed-in sessions, existing open tabs, named task tab groups, Hybrid Quiet Mode with zero debugging bar) via the `t3browse` MCP server. Use when a task needs live Chrome logins/cookies/SSO, the user's already-open Chrome tabs, cross-provider browser automation in T3 Code, or token-efficient page reading and scraping.
---

# t3Browse — Real Chrome for T3 Code & MCP Agents

`t3browse` connects directly to the user's running Google Chrome window over a local daemon + MV3 extension. It preserves live logins and cookies, keeps agent-created tabs in named Chrome tab groups, leaves user tabs untouched in place, and runs everyday reading and DOM actions silently in Hybrid Quiet Mode with no debugging banner.

## Choosing between `t3browse` and T3 Code's built-in `preview_*`

- **Use `t3browse`** when the task involves:
  - Logged-in websites, SSO, passkeys, 2FA, or cookies in Google Chrome (GitHub, Linear, Vercel, AWS, Jira, Gmail, Notion, docs, dashboards)
  - Inspecting or interacting with a tab the user already has open in Chrome
  - Multi-tab research, structured scraping (`extract`), or high-speed progressive reading
  - Real-Chrome automation from any T3 Code provider (Claude Code, Codex, Grok Build, OpenCode, Antigravity, Kiro, ACP)
- **Use T3 Code's built-in `preview_*`** when the user explicitly asks for T3 Code's side-panel preview, localhost dev-server preview inside T3 Code, composer element picking/annotations, or T3 Code screen recordings.

## Workflow rules

1. **Start with `tabs` directly on turn 1.** Do not call `manage({ action: "status" })` first — `tabs` auto-starts the local daemon and waits for Chrome to connect.
2. **Reuse the user's open tabs in place.** Call `tabs({ action: "use", url, view: "outline" })` or `tabs({ action: "use", active: true, view: "outline" })`. Never move, regroup, or close the user's own tabs.
3. **Group and clean up agent tabs.** Open new pages with `tabs({ action: "open", url, task: "<short-task-name>", view: "outline" })`. Call `tabs({ action: "finish", task: "<short-task-name>" })` as soon as the task is done.
4. **Read progressively (saves 95%+ tokens):**
   - Start with `outline` (inline on `tabs open`/`use` or via `view({ mode: "outline" })`).
   - Fetch only the relevant section with `view({ mode: "text" | "markdown" | "tables" | "links" | "html", section: "s1" })`, or search with `view({ mode: "find", find: "..." })`, or pull structured JSON in one call with `view({ mode: "extract", schema: { ... } })`.
   - Use `view({ mode: "snapshot" })` when you need interactive `[eN]` refs for clicking or filling.
5. **Batch actions and prefer semantic targets.** Combine sequential steps in one `act({ steps: [...] })` call (it returns a compact `diff` automatically). Target elements by `[eN]` ref, `label`, `role`, `text`, or CSS `selector` instead of raw `x`/`y` coordinates.
6. **Use `run` for multi-step or parallel-tab workflows.** Execute loops, pagination, or parallel tab extraction in a single turn using `page` and `tabs` helpers inside `run`.
7. **Respect human-only safety boundaries.** If `t3browse` reports that automation is paused or a domain is on the user's Protected Sites list, stop immediately and tell the user — never attempt to bypass or work around it.
