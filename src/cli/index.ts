import fs from 'node:fs';
import path from 'node:path';
import {
  callDaemonSafety,
  callDaemonTool,
  ensureDaemonRunning,
  findRunningDaemon,
  readDiskBuildHash,
  stopRunningDaemon,
} from '../daemon/lifecycle.js';
import {
  APP_BUILD_HASH,
  APP_NAME,
  APP_VERSION,
  getOrCreateToken,
  getTokenPath,
  PINNED_EXTENSION_ID,
  readToken,
} from '../shared/config.js';
import type { ExtensionStatus } from '../shared/protocol.js';
import {
  buildMcpArgs,
  discoverAgentTargets,
  discoverSkillTargets,
  getCliShimDir,
  inspectAgentConfig,
  installCliShim,
  installForAgent,
  installSkillForTarget,
  isCliShimOnPath,
  resolveAgentAlias,
  resolveBundledSkillPath,
  type SkillTargetId,
  type SupportedAgent,
  type ToolsProfile,
} from './installer.js';

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function numFlag(v: string | boolean | undefined): number | undefined {
  if (typeof v !== 'string') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function strFlag(v: string | boolean | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function boolFlag(v: string | boolean | undefined): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return undefined;
}

function printHelp(): void {
  console.log(`t3Browse v${APP_VERSION} — Real-Chrome browser control for T3 Code & MCP agents (unofficial)

Usage:
  t3browse setup [--t3 | --agents t3code,claude,codex,antigravity,opencode,cursor,kiro,fx|all|detected] [--tools standard|ultra|granular] [--skill] [--uninstall]
  t3browse skill [install | uninstall | status] [--targets agents,claude,codex,opencode|all|detected]
  t3browse doctor
  t3browse status
  t3browse pause | resume
  t3browse protect [list | add <domain> | remove <domain> | preset]
  t3browse daemon [--stop | --restart]
  t3browse mcp [--tools standard|ultra|granular] Start stdio MCP server
  t3browse --version

Tab commands:
  t3browse tabs list [--task <name>] [--query <q>] [--tab <id>] [--active]
  t3browse tabs visit <url> --task <name> [--view outline|title|links|text|markdown]
  t3browse tabs open <url> --task "<name>" [--view outline|snapshot|interactive|text|markdown|links|title] [--focus] [--keep-open] [--grouping auto|always|never] [--collapsed]
  t3browse tabs use [url] [--active] [--title <t>] [--tab <id>] [--view outline|snapshot|interactive|text|markdown|links|title] [--open-if-missing] [--task "<name>"]
  t3browse tabs group <name> [--new-title <title>] [--color <color>] [--collapsed]
  t3browse tabs keep [--tab <id> | --task <name>]
  t3browse tabs close [--tab <id> | --task <name>] (includes kept tabs)
  t3browse tabs release [--tab <id>]
  t3browse tabs finish [--task "<name>"] [--keep-tabs 12,34]

Page commands:
  t3browse view [--tab <id>] [--mode snapshot|diff|outline|text|markdown|html|tables|links|find|extract|screenshot|console|network|downloads|pdf] [--section <s>] [--selector <s>] [--find <q>] [--offset N] [--annotate] [--schema '<json>'] [--raw-html] [--save <path>]
  t3browse act <action> [target] [value] [--tab <id>] [--label <lbl>] [--role <r>] [--response-url <u|p>] [--download] [--steps '<json>'] [--return diff|snapshot|text|none]
  t3browse run "<code>" [--tab <id>]
  t3browse manage <resize|emulate|reset_emulation|capture_start|capture_stop|storage|route|status> [--tab <id>] [--width N] [--height N] [--type all|localStorage|sessionStorage|cookies] [--op read|set|clear] [--url-pattern <pat>] [--block] [--status N] [--body <str>]
`);
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv: string[], binEntryPath: string): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }

  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    console.log(`t3Browse v${APP_VERSION} (build ${readDiskBuildHash(binEntryPath) ?? APP_BUILD_HASH})`);
    return;
  }

  const { positional, flags } = parseFlags(rest);
  const projectRoot = path.resolve(path.dirname(binEntryPath), '..');
  const extensionDir = path.join(projectRoot, 'dist', 'extension');

  if (cmd === 'setup') {
    getOrCreateToken();
    const remove = Boolean(flags.uninstall);
    const rawTools = (strFlag(flags.tools) ?? 'standard').toLowerCase();
    if (rawTools !== 'standard' && rawTools !== 'ultra' && rawTools !== 'granular') {
      throw new Error(`Invalid --tools profile "${rawTools}". Use: standard | ultra | granular`);
    }
    const toolsProfile = rawTools as ToolsProfile;
    const targets = discoverAgentTargets();
    const agentsFlag = flags.t3 || flags['t3-code'] ? 't3code' : (strFlag(flags.agents) ?? strFlag(flags.agent));

    let selected = targets;
    if (agentsFlag === 'all' || agentsFlag === '*') {
      selected = targets;
    } else if (agentsFlag === 'none') {
      selected = [];
    } else if (agentsFlag && agentsFlag !== 'detected') {
      const wanted = new Set<SupportedAgent>();
      for (const rawItem of agentsFlag.split(',')) {
        const resolved = resolveAgentAlias(rawItem);
        if (!resolved) {
          throw new Error(
            `Unknown agent "${rawItem.trim()}". Use: t3code, claude, codex, antigravity, opencode, cursor, kiro, fx, claude-desktop`,
          );
        }
        wanted.add(resolved);
      }
      selected = targets.filter((t) => wanted.has(t.id));
    } else {
      // Default: install into all detected agents (including T3 Code if ~/.t3 exists)
      selected = targets.filter((t) => t.detected);
    }

    const shimPath = remove ? undefined : installCliShim(process.execPath, binEntryPath);
    const mcpArgs = buildMcpArgs(binEntryPath, toolsProfile);

    console.log(`t3Browse v${APP_VERSION} ${remove ? 'uninstall' : 'setup'}`);
    console.log(`  Token file:   ${getTokenPath()}`);
    console.log(`  Extension ID: ${PINNED_EXTENSION_ID}`);
    console.log(`  Extension:    ${extensionDir}`);
    if (!remove) console.log(`  Tool profile: ${toolsProfile} (${toolsProfile === 'ultra' ? '2 tools, ~456 tok' : toolsProfile === 'granular' ? '13 tools, ~2.3k tok' : '5 tools, ~1.3k tok'})`);
    if (shimPath) console.log(`  CLI shim:     ${shimPath}`);
    console.log('');

    let configuredT3Code = false;
    if (selected.length === 0 && !remove) {
      console.log('No agent configs auto-detected. Re-run with `--t3` or `--agents t3code,claude,codex,antigravity,opencode` or add this MCP server entry manually:');
    } else {
      for (const target of selected) {
        const res = installForAgent(target, process.execPath, binEntryPath, remove, toolsProfile);
        if (target.id === 't3code' && !remove) configuredT3Code = true;
        console.log(`  ${remove ? 'Removed' : 'Configured'} ${target.label.padEnd(19)} -> ${res.path}${res.changed ? '' : ' (unchanged)'}`);
      }
    }

    if (flags.skill) {
      const skillSource = resolveBundledSkillPath(binEntryPath);
      if (!remove && !fs.existsSync(skillSource)) {
        throw new Error(`Bundled skill file not found at ${skillSource}`);
      }
      const skillTargets = discoverSkillTargets().filter((t) => t.detected || t.installed);
      if (skillTargets.length > 0) {
        console.log('');
        for (const st of skillTargets) {
          const res = installSkillForTarget(st, skillSource, remove);
          console.log(`  ${remove ? 'Removed skill' : 'Installed skill'} ${st.label.padEnd(24)} -> ${res.path}${res.changed ? '' : ' (unchanged)'}`);
        }
      }
    }

    if (!remove) {
      if (configuredT3Code) {
        console.log('\nT3 Code:');
        console.log('  ~/.t3/userdata/settings.json updated — T3 Code picks this up automatically.');
        console.log('  Every new Claude Code, Codex, Grok Build, OpenCode, Antigravity & Kiro session');
        console.log('  inside T3 Code now gets `t3browse` (manage anytime in Settings -> Tools).');
      } else {
        console.log('\nMCP server entry (for T3 Code Settings -> Tools or any MCP client):');
        console.log(
          JSON.stringify(
            {
              [APP_NAME]: {
                command: process.execPath,
                args: mcpArgs,
              },
            },
            null,
            2,
          ),
        );
      }

      if (!flags.skill) {
        console.log('\nOptional T3 Code skill (teaches agents when to use t3browse vs built-in preview):');
        console.log('  t3browse skill install');
      }

      console.log('\nNext step (one-time Chrome install, zero prompts afterwards):');
      console.log('  1. Open Chrome and go to: chrome://extensions');
      console.log('  2. Enable "Developer mode" (top right)');
      console.log(`  3. Click "Load unpacked" and select: ${extensionDir}`);
      console.log('  4. Verify anytime with: t3browse doctor');
    }
    return;
  }

  if (cmd === 'skill') {
    const sub = (positional[0] ?? 'status').toLowerCase();
    const skillSource = resolveBundledSkillPath(binEntryPath);
    const targets = discoverSkillTargets();
    const rawTargets = strFlag(flags.targets) ?? strFlag(flags.target);

    if (sub === 'status' || sub === 'list') {
      console.log(`t3Browse Agent Skill (source: ${skillSource})\n`);
      for (const t of targets) {
        const state = t.installed ? 'installed' : t.detected ? 'available' : 'not detected';
        console.log(`  [${state.padEnd(12)}] ${t.label.padEnd(26)} ${t.skillPath}`);
      }
      console.log('\nRun `t3browse skill install` to teach T3 Code / Claude / Codex / OpenCode when to use t3browse vs built-in preview.');
      return;
    }

    if (sub !== 'install' && sub !== 'uninstall' && sub !== 'remove') {
      throw new Error(`Unknown skill subcommand "${sub}". Use: status | install | uninstall`);
    }

    const remove = sub === 'uninstall' || sub === 'remove';
    if (!remove && !fs.existsSync(skillSource)) {
      throw new Error(`Bundled skill file not found at ${skillSource}`);
    }

    let selected = targets;
    if (rawTargets === 'all' || rawTargets === '*') {
      selected = targets;
    } else if (rawTargets && rawTargets !== 'detected') {
      const wanted = new Set(rawTargets.split(',').map((s) => s.trim().toLowerCase()) as SkillTargetId[]);
      selected = targets.filter((t) => wanted.has(t.id));
    } else {
      selected = remove ? targets.filter((t) => t.installed) : targets.filter((t) => t.detected);
      if (!remove && selected.length === 0) {
        selected = targets.filter((t) => t.id === 'agents');
      }
    }

    if (selected.length === 0) {
      console.log(remove ? 'No installed t3browse skills found.' : 'No skill targets matched.');
      return;
    }

    for (const t of selected) {
      const res = installSkillForTarget(t, skillSource, remove);
      console.log(`  ${remove ? 'Removed' : 'Installed'} ${t.label.padEnd(26)} -> ${res.path}${res.changed ? '' : ' (unchanged)'}`);
    }
    return;
  }

  if (cmd === 'doctor') {
    const checks: Array<{ level: 'PASS' | 'WARN' | 'FAIL'; name: string; detail: string; fix?: string }> = [];
    const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
    checks.push({
      level: nodeMajor >= 20 ? 'PASS' : 'FAIL',
      name: 'Node.js runtime',
      detail: `v${process.versions.node}`,
      fix: nodeMajor < 20 ? 'Upgrade to Node.js 20+ (22+ recommended).' : undefined,
    });

    const requiredFiles = [
      path.join(extensionDir, 'manifest.json'),
      path.join(extensionDir, 'background.js'),
      path.join(extensionDir, 'content-ops.js'),
      path.join(extensionDir, 'runtime-config.js'),
    ];
    const missingFiles = requiredFiles.filter((f) => !fs.existsSync(f));
    const diskHash = readDiskBuildHash(binEntryPath);
    checks.push({
      level: missingFiles.length === 0 ? 'PASS' : 'FAIL',
      name: 'Build artifacts',
      detail: missingFiles.length === 0 ? `dist/extension complete (hash ${diskHash ?? APP_BUILD_HASH})` : `Missing: ${missingFiles.map((f) => path.basename(f)).join(', ')}`,
      fix: missingFiles.length > 0 ? 'Run `npm run build`.' : undefined,
    });

    const token = readToken();
    let runtimeConfigToken: string | undefined;
    try {
      const rcRaw = fs.readFileSync(path.join(extensionDir, 'runtime-config.js'), 'utf8');
      const m = rcRaw.match(/"token"\s*:\s*"([^"]+)"/);
      runtimeConfigToken = m?.[1];
    } catch {
      // missing
    }
    if (!token) {
      checks.push({
        level: 'FAIL',
        name: 'Auth token',
        detail: `Missing ${getTokenPath()}`,
        fix: 'Run `npm run build` or `t3browse setup`.',
      });
    } else if (runtimeConfigToken && runtimeConfigToken !== token) {
      checks.push({
        level: 'FAIL',
        name: 'Auth token parity',
        detail: 'Token in ~/.t3browse/token does NOT match dist/extension/runtime-config.js',
        fix: 'Run `npm run build` and click Reload on t3Browse in chrome://extensions.',
      });
    } else {
      checks.push({
        level: 'PASS',
        name: 'Auth token parity',
        detail: `${getTokenPath()} matches extension runtime-config.js`,
      });
    }

    const running = await findRunningDaemon();
    if (!running) {
      checks.push({
        level: 'WARN',
        name: 'Daemon',
        detail: 'Not running (auto-starts on first agent tool call)',
        fix: 'Run `t3browse daemon --restart` to start it immediately.',
      });
    } else {
      const hashStale = Boolean(diskHash && running.buildHash !== diskHash);
      checks.push({
        level: hashStale ? 'WARN' : 'PASS',
        name: 'Daemon',
        detail: `Running on 127.0.0.1:${running.port} (pid ${running.pid}, hash ${running.buildHash ?? 'legacy'})`,
        fix: hashStale ? 'Build changed on disk — daemon will auto-reload on next tool call or run `t3browse daemon --restart`.' : undefined,
      });

      if (running.extensionConnected) {
        const st = await callDaemonTool(binEntryPath, 'manage', { action: 'status', clientId: 'cli-doctor' }).catch(() => null);
        const ext = (st?.data as { extension?: ExtensionStatus } | undefined)?.extension;
        const pausedNote = ext?.paused ? ' [PAUSED]' : '';
        const protCount = ext?.protectedDomains?.length ?? 0;
        checks.push({
          level: ext?.paused ? 'WARN' : 'PASS',
          name: 'Chrome extension',
          detail: `Connected (${PINNED_EXTENSION_ID})${pausedNote}, ${protCount} protected domain(s)`,
          fix: ext?.paused ? 'Click Resume in the t3Browse Chrome toolbar popup to re-enable agent actions.' : undefined,
        });
      } else {
        checks.push({
          level: 'WARN',
          name: 'Chrome extension',
          detail: 'Daemon is running, but Chrome extension is not connected',
          fix: `Open Chrome -> chrome://extensions -> Load unpacked "${extensionDir}" (or click Reload if already loaded).`,
        });
      }
    }

    const shimPath = path.join(getCliShimDir(), process.platform === 'win32' ? `${APP_NAME}.cmd` : APP_NAME);
    const shimExists = fs.existsSync(shimPath);
    const shimOnPath = isCliShimOnPath();
    if (!shimExists) {
      checks.push({
        level: 'WARN',
        name: 'CLI shim',
        detail: `Not installed at ${shimPath}`,
        fix: 'Run `npm run setup` to install the `t3browse` CLI command.',
      });
    } else if (!shimOnPath) {
      checks.push({
        level: 'WARN',
        name: 'CLI shim',
        detail: `Installed at ${shimPath}, but ${getCliShimDir()} is not on PATH`,
        fix: `Add ${getCliShimDir()} to your PATH so \`t3browse\` works from any terminal.`,
      });
    } else {
      checks.push({
        level: 'PASS',
        name: 'CLI shim',
        detail: `${shimPath} (on PATH)`,
      });
    }

    const targets = discoverAgentTargets();
    const detected = targets.filter((t) => t.detected);
    if (detected.length === 0) {
      checks.push({
        level: 'WARN',
        name: 'Agent MCP configs',
        detail: 'No supported AI agent config directories detected',
        fix: 'Run `t3browse setup --t3` or `t3browse setup --agents claude,codex,antigravity,opencode` to configure.',
      });
    } else {
      for (const target of detected) {
        const info = inspectAgentConfig(target, binEntryPath);
        if (info.error) {
          checks.push({
            level: 'FAIL',
            name: `Agent: ${target.label}`,
            detail: `Config parse error in ${target.configPath}: ${info.error}`,
            fix: `Fix invalid syntax in ${target.configPath}, then re-run \`t3browse setup --agents ${target.id}\`.`,
          });
        } else if (!info.configured) {
          checks.push({
            level: 'WARN',
            name: `Agent: ${target.label}`,
            detail: `Detected (${target.configPath}) but t3browse is not configured`,
            fix: `Run \`t3browse setup --agents ${target.id}\`.`,
          });
        } else if (info.disabled) {
          checks.push({
            level: 'WARN',
            name: `Agent: ${target.label}`,
            detail: `Configured (${info.toolsProfile} profile) but DISABLED in ${target.configPath}`,
            fix: target.id === 't3code'
              ? 'Re-enable `t3browse` in T3 Code Settings -> Tools (or run `t3browse setup --t3`).'
              : `Re-enable \`t3browse\` in ${target.configPath} (or run \`t3browse setup --agents ${target.id}\`).`,
          });
        } else if (info.stalePath) {
          checks.push({
            level: 'WARN',
            name: `Agent: ${target.label}`,
            detail: `Points to different path (${info.binPath}) [profile: ${info.toolsProfile}]`,
            fix: `Run \`t3browse setup --agents ${target.id} --tools ${info.toolsProfile ?? 'standard'}\` to refresh.`,
          });
        } else {
          checks.push({
            level: 'PASS',
            name: `Agent: ${target.label}`,
            detail: `Configured (${info.toolsProfile} profile) -> ${target.configPath}`,
          });
        }
      }
    }

    const skillTargets = discoverSkillTargets();
    const installedSkills = skillTargets.filter((t) => t.installed);
    if (installedSkills.length > 0) {
      checks.push({
        level: 'PASS',
        name: 'Agent Skill',
        detail: `Installed for ${installedSkills.map((t) => t.id).join(', ')}`,
      });
    } else {
      checks.push({
        level: 'WARN',
        name: 'Agent Skill',
        detail: 'Optional t3browse skill not installed (recommended for T3 Code users)',
        fix: 'Run `t3browse skill install` so agents know when to use t3browse vs built-in preview.',
      });
    }

    console.log(`t3Browse Doctor (v${APP_VERSION})\n`);
    let fails = 0;
    let warns = 0;
    for (const c of checks) {
      if (c.level === 'FAIL') fails++;
      if (c.level === 'WARN') warns++;
      console.log(`  [${c.level}] ${c.name.padEnd(22)} ${c.detail}`);
      if (c.fix) console.log(`         Fix: ${c.fix}`);
    }
    console.log(`\nSummary: ${checks.length - fails - warns} passed, ${warns} warning(s), ${fails} failure(s)`);
    if (fails > 0) process.exitCode = 1;
    return;
  }

  if (cmd === 'status') {
    const running = await findRunningDaemon();
    if (!running) {
      console.log('t3Browse daemon: not running (starts automatically on first tool call).');
      console.log(`Extension folder to load unpacked: ${extensionDir}`);
      return;
    }
    const res = await callDaemonTool(binEntryPath, 'manage', { action: 'status', clientId: 'cli' });
    console.log(res.text);
    return;
  }

  if (cmd === 'pause') {
    const res = await callDaemonSafety(binEntryPath, 'pause', 'POST', { paused: true });
    console.log(res.paused ? 't3Browse PAUSED. All agent browser actions are now blocked (run `t3browse resume` to allow again).' : 't3Browse active.');
    return;
  }

  if (cmd === 'resume') {
    const res = await callDaemonSafety(binEntryPath, 'pause', 'POST', { paused: false });
    console.log(!res.paused ? 't3Browse RESUMED. Agents can control non-protected tabs again.' : 't3Browse is still paused.');
    return;
  }

  if (cmd === 'protect') {
    const sub = (positional[0] ?? 'list').toLowerCase();
    if (sub === 'list') {
      const res = await callDaemonSafety(binEntryPath, 'status', 'GET');
      if (res.protectedDomains.length === 0) {
        console.log('Protected domains: (none). Run `t3browse protect preset` to protect common banking & password-manager sites.');
      } else {
        console.log(`Protected domains (${res.protectedDomains.length}):`);
        for (const d of res.protectedDomains) console.log(`  - ${d}`);
      }
      return;
    }
    if (sub === 'preset' || sub === 'presets') {
      const res = await callDaemonSafety(binEntryPath, 'protect', 'POST', { op: 'preset' });
      const added = res.added ?? [];
      console.log(
        added.length > 0
          ? `Added ${added.length} preset domain(s): ${added.join(', ')}\nTotal protected: ${res.protectedDomains.length}`
          : `All preset domains are already protected (${res.protectedDomains.length} total).`,
      );
      return;
    }
    if (sub === 'add') {
      const domain = positional[1];
      if (!domain) throw new Error('Usage: t3browse protect add <domain>');
      const res = await callDaemonSafety(binEntryPath, 'protect', 'POST', { op: 'add', domain });
      console.log(`Protected "${res.domain ?? domain}" (${res.protectedDomains.length} total: ${res.protectedDomains.join(', ')})`);
      return;
    }
    if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
      const domain = positional[1];
      if (!domain) throw new Error('Usage: t3browse protect remove <domain>');
      const res = await callDaemonSafety(binEntryPath, 'protect', 'POST', { op: 'remove', domain });
      console.log(
        res.removed
          ? `Removed "${res.removed}" from protected domains (${res.protectedDomains.length} remaining).`
          : `"${domain}" was not in protected domains (${res.protectedDomains.length} total).`,
      );
      return;
    }
    throw new Error(`Unknown protect subcommand "${sub}". Use: list | add <domain> | remove <domain> | preset`);
  }

  if (cmd === 'daemon-stop' || (cmd === 'daemon' && flags.stop)) {
    const stopped = await stopRunningDaemon();
    console.log(stopped ? 't3Browse daemon stopped.' : 't3Browse daemon was not running.');
    return;
  }

  if (cmd === 'daemon' && flags.restart) {
    await stopRunningDaemon();
    const health = await ensureDaemonRunning(binEntryPath);
    console.log(`t3Browse daemon restarted on 127.0.0.1:${health.port} (pid ${health.pid}).`);
    return;
  }

  if (cmd === 'tabs') {
    const action = (positional[0] ?? 'list') as 'list' | 'visit' | 'open' | 'use' | 'keep' | 'close' | 'release' | 'finish' | 'group';
    const payload: Record<string, unknown> = {
      action,
      clientId: 'cli',
      url: strFlag(flags.url) ?? (action === 'visit' || action === 'open' || action === 'use' ? positional[1] : undefined),
      title: strFlag(flags.title),
      query: strFlag(flags.query) ?? (action === 'list' ? positional[1] : undefined),
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId) ?? (action === 'keep' || action === 'close' || action === 'release' ? Number(positional[1]) || undefined : undefined),
      active: boolFlag(flags.active),
      task: strFlag(flags.task) ?? strFlag(flags.group) ?? (action === 'group' ? positional[1] : undefined),
      newTitle: strFlag(flags['new-title']) ?? strFlag(flags.newTitle),
      color: strFlag(flags.color),
      focus: boolFlag(flags.focus),
      collapsed: boolFlag(flags.collapsed),
      grouping: strFlag(flags.grouping),
      keepOpen: boolFlag(flags['keep-open']) ?? boolFlag(flags.keepOpen),
      keepTabIds: strFlag(flags['keep-tabs'])?.split(',').map(Number),
      openIfMissing: boolFlag(flags['open-if-missing']) ?? boolFlag(flags.openIfMissing),
      view: strFlag(flags.view),
      maxChars: numFlag(flags['max-chars']) ?? numFlag(flags.maxChars),
    };
    const res = await callDaemonTool(binEntryPath, 'tabs', payload);
    console.log(res.text);
    return;
  }

  if (cmd === 'view') {
    const payload: Record<string, unknown> = {
      clientId: 'cli',
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId),
      mode: strFlag(flags.mode) ?? positional[0] ?? 'snapshot',
      section: strFlag(flags.section),
      selector: strFlag(flags.selector),
      find: strFlag(flags.find),
      ref: strFlag(flags.ref),
      scope: strFlag(flags.scope),
      interactiveOnly: boolFlag(flags.interactive) ?? boolFlag(flags.interactiveOnly),
      rawHtml: boolFlag(flags['raw-html']) ?? boolFlag(flags.rawHtml),
      offset: numFlag(flags.offset),
      maxChars: numFlag(flags['max-chars']) ?? numFlag(flags.maxChars),
      schema: strFlag(flags.schema) ? JSON.parse(strFlag(flags.schema)!) : undefined,
      annotate: boolFlag(flags.annotate),
      fullPage: boolFlag(flags['full-page']) ?? boolFlag(flags.fullPage),
      format: strFlag(flags.format),
      quality: numFlag(flags.quality),
      maxDim: numFlag(flags['max-dim']) ?? numFlag(flags.maxDim),
      savePath: strFlag(flags.save) ?? strFlag(flags.savePath),
      filter: strFlag(flags.filter),
      level: strFlag(flags.level),
      limit: numFlag(flags.limit),
      clear: boolFlag(flags.clear),
      includeBodies: boolFlag(flags.bodies) ?? boolFlag(flags.includeBodies),
    };
    const res = await callDaemonTool(binEntryPath, 'view', payload);
    console.log(res.text);
    return;
  }

  if (cmd === 'act') {
    const stepsFile = strFlag(flags.file) ?? strFlag(flags['steps-file']);
    const stepsJson = flags.stdin
      ? await readStdinText()
      : stepsFile
        ? fs.readFileSync(path.resolve(stepsFile), 'utf8')
        : strFlag(flags.steps);
    const action = positional[0];
    const target = positional[1];
    const val = positional[2];

    const payload: Record<string, unknown> = {
      clientId: 'cli',
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId),
      returnView: strFlag(flags.return) ?? strFlag(flags.returnView),
    };

    if (stepsJson) {
      payload.steps = JSON.parse(stepsJson);
    } else {
      payload.action = action;
      if (action === 'goto') payload.url = strFlag(flags.url) ?? target;
      else if (action === 'press') payload.key = strFlag(flags.key) ?? target;
      else if (action === 'eval') payload.code = strFlag(flags.code) ?? target;
      else if (action === 'wait') {
        const maybeMs = target ? Number(target) : NaN;
        if (Number.isFinite(maybeMs)) payload.ms = maybeMs;
        else if (target) payload.text = target;
      } else if (target) {
        if (/^e\d+$/.test(target)) payload.ref = target;
        else payload.selector = target;
      }
      if (val !== undefined) payload.value = val;
      if (strFlag(flags.ref)) payload.ref = strFlag(flags.ref);
      if (strFlag(flags.selector)) payload.selector = strFlag(flags.selector);
      if (strFlag(flags.label)) payload.label = strFlag(flags.label);
      if (strFlag(flags.role)) payload.role = strFlag(flags.role);
      if (strFlag(flags.value)) payload.value = strFlag(flags.value);
      if (strFlag(flags.text)) payload.text = strFlag(flags.text);
      if (strFlag(flags.url)) payload.url = strFlag(flags.url);
      if (strFlag(flags.key)) payload.key = strFlag(flags.key);
      if (strFlag(flags.code)) payload.code = strFlag(flags.code);
      if (strFlag(flags.direction)) payload.direction = strFlag(flags.direction);
      if (boolFlag(flags.submit) !== undefined) payload.submit = boolFlag(flags.submit);
      if (boolFlag(flags.mainWorld) !== undefined) payload.mainWorld = boolFlag(flags.mainWorld);
      if (numFlag(flags.ms) !== undefined) payload.ms = numFlag(flags.ms);
      if (strFlag(flags['response-url']) ?? strFlag(flags.responseUrl)) {
        payload.responseUrl = strFlag(flags['response-url']) ?? strFlag(flags.responseUrl);
      }
      if (numFlag(flags.status) !== undefined) payload.status = numFlag(flags.status);
      if (strFlag(flags.method)) payload.method = strFlag(flags.method);
      if (boolFlag(flags['include-body']) ?? boolFlag(flags.includeBody)) payload.includeBody = true;
      if (flags.download !== undefined) payload.download = flags.download;
    }

    const res = await callDaemonTool(binEntryPath, 'act', payload);
    console.log(res.text);
    return;
  }

  if (cmd === 'run') {
    const codeFile = strFlag(flags.file);
    const code = flags.stdin
      ? await readStdinText()
      : codeFile
        ? fs.readFileSync(path.resolve(codeFile), 'utf8')
        : strFlag(flags.code) ?? positional.join(' ');
    if (!code.trim()) throw new Error('Usage: t3browse run "<async JS code>" | --file <path> | --stdin');
    const res = await callDaemonTool(binEntryPath, 'run', {
      clientId: 'cli',
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId),
      code,
      timeoutMs: numFlag(flags.timeout),
    });
    console.log(res.text);
    return;
  }

  if (cmd === 'manage') {
    const action = positional[0] ?? 'status';
    const res = await callDaemonTool(binEntryPath, 'manage', {
      clientId: 'cli',
      action,
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId),
      width: numFlag(flags.width),
      height: numFlag(flags.height),
      mobile: boolFlag(flags.mobile),
      colorScheme: strFlag(flags.colorScheme) ?? strFlag(flags['color-scheme']),
      userAgent: strFlag(flags.userAgent) ?? strFlag(flags['user-agent']),
      windowResize: boolFlag(flags.windowResize) ?? boolFlag(flags['window-resize']),
      storageOp: strFlag(flags.op) ?? strFlag(flags.storageOp),
      storageType: strFlag(flags.type) ?? strFlag(flags.storageType),
      filter: strFlag(flags.filter),
      key: strFlag(flags.key),
      value: strFlag(flags.value),
      routeOp:
        strFlag(flags['route-op']) ??
        strFlag(flags.routeOp) ??
        (action === 'route' ? (strFlag(flags.op) ?? positional[1]) : undefined),
      urlPattern: strFlag(flags['url-pattern']) ?? strFlag(flags.urlPattern) ?? strFlag(flags.pattern),
      block: boolFlag(flags.block),
      status: numFlag(flags.status),
      body: strFlag(flags.body),
      contentType: strFlag(flags['content-type']) ?? strFlag(flags.contentType),
      headers: strFlag(flags.headers) ? (JSON.parse(strFlag(flags.headers)!) as Record<string, string>) : undefined,
    });
    console.log(res.text);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`t3browse --help\`.`);
}
