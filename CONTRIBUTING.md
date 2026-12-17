# Contributing to t3Browse

Thanks for helping make `t3Browse` better for T3 Code and MCP agent users. Small, focused fixes and well-tested improvements are the easiest to review and merge.

## Local setup

Requirements: **Node.js 20+** (22+ recommended) and **Google Chrome**.

```bash
git clone https://github.com/greene80501/t3Browse.git
cd t3Browse
npm install
npm run build
```

If you open this repository in **T3 Code**, `t3.json` automatically configures project actions for **Build**, **Typecheck**, **Test**, **Doctor**, and **Benchmark Suite**, and runs `npm install && npm run build` when creating a new worktree.

## Verification before opening a PR

```bash
npm run typecheck    # Strict TypeScript check
npm run build        # Rebuilds single-source DOM engine, CLI/MCP/daemon, and Chrome extension
npm test             # Unit + E2E protocol, Quiet Mode, installer, and security tests
```

If your change touches Chrome extension behavior, DOM operations, or Quiet Mode / CDP escalation:

1. Click **Reload** on **t3Browse** in `chrome://extensions` (the local daemon itself auto-reloads via `dist/build-hash.txt`).
2. Run the relevant live Chrome verification script (`npm run bench:quiet`, `npm run bench:reliability`, `npm run bench:processing`, or `npm run bench:suite`).

## Guidelines

- **Keep Quiet Mode quiet.** Everyday reads and standard DOM actions must run via `chrome.scripting` with zero `chrome.debugger` attachment.
- **Preserve the human-only safety boundary.** Pause/Resume and Protected Sites controls must stay strictly on localhost `/safety/*` and the Chrome popup — never expose them to MCP tools or the `run` sandbox.
- **Keep MCP schemas lean.** Measure schema token impact with `npm run bench:tokens` when modifying `src/mcp/server.ts`.
- **Keep branding original and unofficial.** Do not use T3 Tools, Inc. trademarks, logos, or wording that implies official affiliation with T3 Code.
