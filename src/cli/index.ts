import fs from 'node:fs';
import path from 'node:path';
import {
  callDaemonTool,
  ensureDaemonRunning,
  findRunningDaemon,
  stopRunningDaemon,
} from '../daemon/lifecycle.js';
import {
  APP_NAME,
  APP_VERSION,
  getOrCreateToken,
  getTokenPath,
  PINNED_EXTENSION_ID,
} from '../shared/config.js';
import {
  discoverAgentTargets,
  installCliShim,
  installForAgent,
  type SupportedAgent,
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
  console.log(`t3Browse v${APP_VERSION} — Real-Chrome browser tool for AI agents

Usage:
  t3browse setup [--agents claude,codex,antigravity,opencode|all|detected] [--uninstall]
  t3browse status
  t3browse daemon [--stop | --restart]
  t3browse mcp [--tools standard|ultra|granular] Start stdio MCP server

Tab commands:
  t3browse tabs list [--query <q>]
  t3browse tabs open <url> --task "<name>" [--view outline|snapshot|interactive|text|markdown] [--focus] [--keep-open] [--collapsed]
  t3browse tabs use [url] [--active] [--title <t>] [--tab <id>] [--view outline|snapshot|text|markdown] [--open-if-missing] [--task "<name>"]
  t3browse tabs close [--tab <id>]
  t3browse tabs release [--tab <id>]
  t3browse tabs finish [--task "<name>"]

Page commands:
  t3browse view [--tab <id>] [--mode snapshot|diff|outline|text|markdown|html|tables|links|find|extract|screenshot|console|network|pdf] [--section <s>] [--selector <s>] [--find <q>] [--offset N] [--annotate] [--schema '<json>'] [--raw-html] [--save <path>]
  t3browse act <action> [target] [value] [--tab <id>] [--label <lbl>] [--role <r>] [--steps '<json>'] [--return diff|snapshot|text|none]
  t3browse run "<code>" [--tab <id>]
  t3browse manage <resize|emulate|reset_emulation|capture_start|capture_stop|status> [--tab <id>] [--width N] [--height N]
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

  const { positional, flags } = parseFlags(rest);
  const projectRoot = path.resolve(path.dirname(binEntryPath), '..');
  const extensionDir = path.join(projectRoot, 'dist', 'extension');

  if (cmd === 'setup') {
    getOrCreateToken();
    const remove = Boolean(flags.uninstall);
    const targets = discoverAgentTargets();
    const agentsFlag = strFlag(flags.agents) ?? strFlag(flags.agent);

    let selected = targets;
    if (agentsFlag === 'all' || agentsFlag === '*') {
      selected = targets;
    } else if (agentsFlag === 'none') {
      selected = [];
    } else if (agentsFlag && agentsFlag !== 'detected') {
      const wanted = new Set(agentsFlag.split(',').map((s) => s.trim().toLowerCase()) as SupportedAgent[]);
      selected = targets.filter((t) => wanted.has(t.id));
    } else {
      // Default: install into all detected agents (plus Claude, Codex, Antigravity, OpenCode if detected)
      selected = targets.filter((t) => t.detected);
    }

    const shimPath = remove ? undefined : installCliShim(process.execPath, binEntryPath);

    console.log(`t3Browse v${APP_VERSION} ${remove ? 'uninstall' : 'setup'}`);
    console.log(`  Token file:   ${getTokenPath()}`);
    console.log(`  Extension ID: ${PINNED_EXTENSION_ID}`);
    console.log(`  Extension:    ${extensionDir}`);
    if (shimPath) console.log(`  CLI shim:     ${shimPath}`);
    console.log('');

    if (selected.length === 0 && !remove) {
      console.log('No agent configs auto-detected. Re-run with e.g. `--agents claude,codex,antigravity,opencode` or add this MCP server entry manually:');
    } else {
      for (const target of selected) {
        const res = installForAgent(target, process.execPath, binEntryPath, remove);
        console.log(`  ${remove ? 'Removed' : 'Configured'} ${target.label.padEnd(15)} -> ${res.path}${res.changed ? '' : ' (unchanged)'}`);
      }
    }

    if (!remove) {
      console.log('\nMCP server entry (for T3 Code or any custom MCP client):');
      console.log(
        JSON.stringify(
          {
            [APP_NAME]: {
              command: process.execPath,
              args: [binEntryPath, 'mcp'],
            },
          },
          null,
          2,
        ),
      );
      console.log('\nNext step (one-time Chrome install, zero prompts afterwards):');
      console.log('  1. Open Chrome and go to: chrome://extensions');
      console.log('  2. Enable "Developer mode" (top right)');
      console.log(`  3. Click "Load unpacked" and select: ${extensionDir}`);
      console.log('  4. Optional: add --silent-debugger-extension-api to your Chrome shortcut to also hide Chrome’s passive debugging banner.');
    }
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
    const action = (positional[0] ?? 'list') as 'list' | 'open' | 'use' | 'close' | 'release' | 'finish' | 'group';
    const payload: Record<string, unknown> = {
      action,
      clientId: 'cli',
      url: strFlag(flags.url) ?? (action === 'open' || action === 'use' ? positional[1] : undefined),
      title: strFlag(flags.title),
      query: strFlag(flags.query) ?? (action === 'list' ? positional[1] : undefined),
      tabId: numFlag(flags.tab) ?? numFlag(flags.tabId) ?? (action === 'close' || action === 'release' ? Number(positional[1]) || undefined : undefined),
      active: boolFlag(flags.active),
      task: strFlag(flags.task) ?? strFlag(flags.group) ?? (action === 'group' ? positional[1] : undefined),
      newTitle: strFlag(flags['new-title']) ?? strFlag(flags.newTitle),
      color: strFlag(flags.color),
      focus: boolFlag(flags.focus),
      collapsed: boolFlag(flags.collapsed),
      keepOpen: boolFlag(flags['keep-open']) ?? boolFlag(flags.keepOpen),
      openIfMissing: boolFlag(flags['open-if-missing']) ?? boolFlag(flags.openIfMissing),
      forceCloseUserTab: boolFlag(flags.force),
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
    });
    console.log(res.text);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`t3browse --help\`.`);
}
