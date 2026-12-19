---
name: t3browse
description: Control the user's real Google Chrome (signed-in sessions, existing open tabs, reusable reading tabs, optional groups and debugger approval) via the `t3browse` MCP server. Use when a task needs live Chrome logins/cookies/SSO, the user's already-open Chrome tabs, cross-provider browser automation in T3 Code, or token-efficient page reading and scraping.
---

# t3Browse — Real Chrome for T3 Code & MCP Agents

t3Browse uses the running Chrome profile. It can read signed-in pages and control tabs. Chrome shows a banner if the user approves a debugger operation.

## Choosing between `t3browse` and T3 Code's built-in `preview_*`

- **Use `t3browse`** when the task involves:
  - Logged-in websites, SSO, passkeys, 2FA, or cookies in Google Chrome (GitHub, Linear, Vercel, AWS, Jira, Gmail, Notion, docs, dashboards)
  - Inspecting or interacting with a tab the user already has open in Chrome
  - Multi-tab research, structured scraping (`extract`), or high-speed progressive reading
  - Real-Chrome automation from any T3 Code provider (Claude Code, Codex, Grok Build, OpenCode, Antigravity, Kiro, ACP)
- **Use T3 Code's built-in `preview_*`** when the user explicitly asks for T3 Code's side-panel preview, localhost dev-server preview inside T3 Code, composer element picking/annotations, or T3 Code screen recordings.

## Workflow rules

1. Start with `tabs` or `run`. Both start the daemon and wait for Chrome. Skip the initial status check.
2. **Reuse the user's open tabs in place.** Call `tabs({ action: "use", url, view: "outline" })` or `tabs({ action: "use", active: true, view: "outline" })`. Never move, regroup, or close the user's own tabs.
3. **Manage task tabs.** Pick a short, unique task name and reuse it for the whole task.
   - When you know several URLs and need only their contents, use one `run` call with `return tabs.readMany({urls,task,view:"outline"})`. It reads in order and closes its own tab. Use `view:"title"` for titles or `view:"links"` for titles and links. Use `maxChars` per page for longer results. Use `visit` if the user may want to keep a page.
   - For sequential reading, use `tabs({action:"visit",url,task,view:"outline"})`. Open a separate tab only if both must stay open. If your tool list lacks an action, try `run` with `return (await tabs.visit({url,task,view:"links"})).text`. Older versions can navigate one temporary tab with `act` and `goto`.
   - For independent parallel reads inside `run`, use `tabs.read({url,task,view:"outline"})`. Each tab closes after its read.
   - Close each temporary extra as soon as its last operation finishes. Use `tabs({action:"close",tabId})` for that exact tab. Use `release` only for a borrowed tab.
   - On a keep request, immediately call `tabs({action:"keep",tabId})` for the original tab, or `tabs({action:"keep",task})` for a whole group. Verify the kept IDs. Use `keepOpen:true` on open if known in advance. Never navigate a kept tab for unrelated work.
   - On success, error or cancellation call `tabs({action:"finish",task})`. To retain specific results in the same call, pass `keepTabIds:[id]`. Check the returned IDs and verify leftovers with `tabs({action:"list",task})`. In `run`, use `tabs.finish(task)` and `tabs.list({task})`. Report unresolved failures.
   - If the user explicitly asks to close a kept tab or the entire task, stop work on it and use `close` by tab ID or task. Verify removal. Never reopen it unless asked.
   - Prefer DOM reads, ordinary links and viewport text. If a read-only link would open another tab, use its verified HTTP or HTTPS destination in `visit`. Preserve form actions, downloads and sign-in flows. Never approve debugger requests yourself.
4. **Read progressively.**
   - For titles or links, request `title` or `links` inline. Otherwise start with `outline` (inline on `visit`, `open` or `use` or via `view({ mode: "outline" })`).
   - Fetch only the relevant section with `view({ mode: "text" | "markdown" | "tables" | "links" | "html", section: "s1" })`, or search with `view({ mode: "find", find: "..." })`, or pull structured JSON in one call with `view({ mode: "extract", schema: { ... } })`.
   - Use `view({ mode: "snapshot" })` when you need interactive `[eN]` refs for clicking or filling.
5. **Batch actions and prefer semantic targets.** Combine sequential steps in one `act({ steps: [...] })` call (it returns a compact `diff` automatically). Target elements by `[eN]` ref, `label`, `role`, `text`, or CSS `selector` instead of raw `x`/`y` coordinates.
6. **Use `run` for multi-step or parallel-tab workflows.** Execute loops, pagination, or parallel tab extraction in a single turn using `page` and `tabs` helpers inside `run`.
7. **Respect human-only safety boundaries.** If `t3browse` reports that automation is paused or a domain is on the user's Protected Sites list, stop immediately and tell the user — never attempt to bypass or work around it.
