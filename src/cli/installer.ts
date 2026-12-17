import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from '../shared/config.js';

export type SupportedAgent = 'claude' | 'codex' | 'antigravity' | 'opencode' | 'cursor' | 'claude-desktop';

export interface AgentTarget {
  id: SupportedAgent;
  label: string;
  configPath: string;
  format: 'json-mcpServers' | 'toml-codex' | 'json-opencode';
  detected: boolean;
}

function getAppDataDir(): string {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function getConfigDir(): string {
  return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

export function discoverAgentTargets(homeOverride?: string): AgentTarget[] {
  const home = homeOverride ?? os.homedir();
  const appData = homeOverride ? path.join(home, 'AppData', 'Roaming') : getAppDataDir();
  const cfgDir = homeOverride ? path.join(home, '.config') : getConfigDir();

  const antigravityCandidates = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
  ];
  const antigravityPath =
    antigravityCandidates.find((p) => fs.existsSync(p)) ??
    antigravityCandidates.find((p) => fs.existsSync(path.dirname(p))) ??
    antigravityCandidates[1]!;

  const opencodeCandidates = [
    path.join(cfgDir, 'opencode', 'opencode.jsonc'),
    path.join(cfgDir, 'opencode', 'opencode.json'),
    path.join(home, '.opencode', 'opencode.jsonc'),
    path.join(home, '.opencode', 'opencode.json'),
  ];
  const opencodePath =
    opencodeCandidates.find((p) => fs.existsSync(p)) ??
    opencodeCandidates.find((p) => fs.existsSync(path.dirname(p))) ??
    opencodeCandidates[0]!;

  const targets: Omit<AgentTarget, 'detected'>[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      configPath: path.join(home, '.claude.json'),
      format: 'json-mcpServers',
    },
    {
      id: 'codex',
      label: 'Codex',
      configPath: path.join(home, '.codex', 'config.toml'),
      format: 'toml-codex',
    },
    {
      id: 'antigravity',
      label: 'Antigravity',
      configPath: antigravityPath,
      format: 'json-mcpServers',
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      configPath: opencodePath,
      format: 'json-opencode',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      format: 'json-mcpServers',
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      format: 'json-mcpServers',
    },
  ];

  return targets.map((t) => ({
    ...t,
    detected: fs.existsSync(t.configPath) || fs.existsSync(path.dirname(t.configPath)),
  }));
}

/**
 * Strips single-line // and block /* *\/ comments outside JSON strings so JSONC files parse safely.
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, '$1');
}

function escapeTomlString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function patchCodexToml(existing: string, command: string, args: string[], remove = false): string {
  const sectionHeader = `[mcp_servers.${APP_NAME}]`;
  const lines = existing.length > 0 ? existing.replace(/\r\n/g, '\n').split('\n') : [];

  // Remove any existing [mcp_servers.t3browse] block cleanly
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === sectionHeader || trimmed.startsWith(`[mcp_servers.${APP_NAME}.`)) {
      skipping = true;
      continue;
    }
    if (skipping && trimmed.startsWith('[')) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }

  // Trim trailing blank lines
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') {
    kept.pop();
  }

  if (remove) {
    return kept.length > 0 ? kept.join('\n') + '\n' : '';
  }

  const block = [
    sectionHeader,
    `command = "${escapeTomlString(command)}"`,
    `args = [${args.map((a) => `"${escapeTomlString(a)}"`).join(', ')}]`,
  ];

  if (kept.length > 0) {
    return [...kept, '', ...block, ''].join('\n');
  }
  return [...block, ''].join('\n');
}

export function patchJsonConfig(
  existingRaw: string | undefined,
  format: 'json-mcpServers' | 'json-opencode',
  command: string,
  args: string[],
  remove = false,
): string {
  let root: Record<string, unknown> = {};
  if (existingRaw && existingRaw.trim()) {
    const parsed = JSON.parse(stripJsonComments(existingRaw));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      root = parsed as Record<string, unknown>;
    }
  }

  if (format === 'json-mcpServers') {
    const servers =
      root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? { ...(root.mcpServers as Record<string, unknown>) }
        : {};
    if (remove) {
      delete servers[APP_NAME];
    } else {
      servers[APP_NAME] = { command, args };
    }
    root.mcpServers = servers;
  } else {
    // OpenCode format: { mcp: { t3browse: { type: "local", command: [cmd, ...args], enabled: true } } }
    const mcp =
      root.mcp && typeof root.mcp === 'object' && !Array.isArray(root.mcp)
        ? { ...(root.mcp as Record<string, unknown>) }
        : {};
    if (remove) {
      delete mcp[APP_NAME];
    } else {
      mcp[APP_NAME] = {
        type: 'local',
        command: [command, ...args],
        enabled: true,
      };
    }
    root.mcp = mcp;
  }

  return JSON.stringify(root, null, 2) + '\n';
}

export function installForAgent(
  target: AgentTarget,
  nodePath: string,
  binEntryPath: string,
  remove = false,
): { changed: boolean; path: string } {
  const args = [binEntryPath, 'mcp'];
  const exists = fs.existsSync(target.configPath);
  if (remove && !exists) return { changed: false, path: target.configPath };

  const prev = exists ? fs.readFileSync(target.configPath, 'utf8') : undefined;
  let next: string;
  if (target.format === 'toml-codex') {
    next = patchCodexToml(prev ?? '', nodePath, args, remove);
  } else {
    next = patchJsonConfig(prev, target.format, nodePath, args, remove);
  }

  if (prev === next) return { changed: false, path: target.configPath };

  fs.mkdirSync(path.dirname(target.configPath), { recursive: true });
  fs.writeFileSync(target.configPath, next, 'utf8');
  return { changed: true, path: target.configPath };
}

export function installCliShim(nodePath: string, binEntryPath: string): string {
  const binDir = path.join(os.homedir(), '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${APP_NAME}.cmd`);
    const content = `@echo off\r\n"${nodePath}" "${binEntryPath}" %*\r\n`;
    fs.writeFileSync(cmdPath, content, 'utf8');
    return cmdPath;
  } else {
    const shPath = path.join(binDir, APP_NAME);
    const content = `#!/usr/bin/env sh\nexec "${nodePath}" "${binEntryPath}" "$@"\n`;
    fs.writeFileSync(shPath, content, { mode: 0o755 });
    return shPath;
  }
}
