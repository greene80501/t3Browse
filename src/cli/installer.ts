import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from '../shared/config.js';

export type SupportedAgent =
  | 't3code'
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'cursor'
  | 'kiro'
  | 'fx'
  | 'claude-desktop';

export type ToolsProfile = 'standard' | 'ultra' | 'granular';

export type ConfigFormat = 'json-t3code' | 'json-mcpServers' | 'toml-codex' | 'json-opencode';

export interface AgentConfigStatus {
  configured: boolean;
  disabled?: boolean;
  toolsProfile?: string;
  binPath?: string;
  stalePath?: boolean;
  error?: string;
}

export interface AgentTarget {
  id: SupportedAgent;
  label: string;
  configPath: string;
  format: ConfigFormat;
  detected: boolean;
}

export type SkillTargetId = 'agents' | 'claude' | 'codex' | 'opencode';

export interface SkillTarget {
  id: SkillTargetId;
  label: string;
  skillPath: string;
  detected: boolean;
  installed: boolean;
}

const AGENT_ALIASES: Record<string, SupportedAgent> = {
  t3: 't3code',
  't3-code': 't3code',
  t3code: 't3code',
  claude: 'claude',
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  opencode: 'opencode',
  cursor: 'cursor',
  grok: 'cursor',
  'grok-build': 'cursor',
  kiro: 'kiro',
  fx: 'fx',
  'claude-desktop': 'claude-desktop',
};

export function resolveAgentAlias(raw: string): SupportedAgent | undefined {
  return AGENT_ALIASES[raw.trim().toLowerCase()];
}

function getAppDataDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') {
    return env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

function getConfigDir(home: string, env: NodeJS.ProcessEnv, homeOverride?: string): string {
  if (!homeOverride && env.XDG_CONFIG_HOME?.trim()) {
    return env.XDG_CONFIG_HOME.trim();
  }
  return path.join(home, '.config');
}

function resolveEnvDir(
  env: NodeJS.ProcessEnv,
  envKey: string,
  fallbackPath: string,
  useEnv: boolean,
): string {
  const val = useEnv ? env[envKey]?.trim() : undefined;
  return val && val.length > 0 ? path.resolve(val) : fallbackPath;
}

export function discoverAgentTargets(
  homeOverride?: string,
  envOverride?: NodeJS.ProcessEnv,
): AgentTarget[] {
  const home = homeOverride ?? os.homedir();
  const env = envOverride ?? process.env;
  const useEnv = Boolean(envOverride || !homeOverride);
  const appData = homeOverride && !envOverride ? path.join(home, 'AppData', 'Roaming') : getAppDataDir(env);
  const cfgDir = getConfigDir(home, env, homeOverride);

  const t3Home = resolveEnvDir(env, 'T3CODE_HOME', path.join(home, '.t3'), useEnv);
  const t3SettingsPath = path.join(t3Home, 'userdata', 'settings.json');

  const claudeDir = resolveEnvDir(env, 'CLAUDE_CONFIG_DIR', home, useEnv);
  const claudePath = path.join(claudeDir, '.claude.json');

  const codexDir = resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex'), useEnv);
  const codexPath = path.join(codexDir, 'config.toml');

  const fxDir = resolveEnvDir(env, 'FX_HOME', path.join(home, '.fx'), useEnv);
  const fxPath = path.join(fxDir, 'mcp.json');

  const antigravityCandidates = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json'),
  ];
  const antigravityPath =
    antigravityCandidates.find((p) => fs.existsSync(p)) ??
    antigravityCandidates.find((p) => fs.existsSync(path.dirname(p))) ??
    antigravityCandidates[0]!;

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

  const targets: Array<Omit<AgentTarget, 'detected'> & { extraDetectPaths?: string[] }> = [
    {
      id: 't3code',
      label: 'T3 Code',
      configPath: t3SettingsPath,
      format: 'json-t3code',
      extraDetectPaths: [t3Home],
    },
    {
      id: 'claude',
      label: 'Claude Code',
      configPath: claudePath,
      format: 'json-mcpServers',
      extraDetectPaths: [path.join(home, '.claude')],
    },
    {
      id: 'codex',
      label: 'Codex',
      configPath: codexPath,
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
      label: 'Grok Build / Cursor',
      configPath: path.join(home, '.cursor', 'mcp.json'),
      format: 'json-mcpServers',
    },
    {
      id: 'kiro',
      label: 'Kiro',
      configPath: path.join(home, '.kiro', 'settings', 'mcp.json'),
      format: 'json-mcpServers',
      extraDetectPaths: [path.join(home, '.kiro')],
    },
    {
      id: 'fx',
      label: 'fx',
      configPath: fxPath,
      format: 'json-mcpServers',
    },
    {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      configPath: path.join(appData, 'Claude', 'claude_desktop_config.json'),
      format: 'json-mcpServers',
    },
  ];

  return targets.map(({ extraDetectPaths, ...t }) => {
    // For ~/.claude.json, path.dirname is `home` which always exists, so check the file or ~/.claude instead
    const parentIsHome = path.resolve(path.dirname(t.configPath)) === path.resolve(home);
    const detected =
      fs.existsSync(t.configPath) ||
      (!parentIsHome && fs.existsSync(path.dirname(t.configPath))) ||
      Boolean(extraDetectPaths?.some((p) => fs.existsSync(p)));
    return { ...t, detected };
  });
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
  format: 'json-t3code' | 'json-mcpServers' | 'json-opencode',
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

  if (format === 'json-t3code') {
    const servers =
      root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
        ? { ...(root.mcpServers as Record<string, unknown>) }
        : {};
    if (remove) {
      delete servers[APP_NAME];
    } else {
      const existingEntry = servers[APP_NAME] as
        | { transport?: { env?: unknown[] } }
        | undefined;
      const preservedEnv = Array.isArray(existingEntry?.transport?.env)
        ? existingEntry.transport.env
        : [];
      servers[APP_NAME] = {
        enabled: true,
        transport: {
          type: 'stdio',
          command,
          args,
          env: preservedEnv,
        },
      };
    }
    root.mcpServers = servers;
  } else if (format === 'json-mcpServers') {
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

export function resolveMcpEntryPath(binEntryPath: string): string | null {
  if (/mcp\.mjs$/i.test(binEntryPath)) return binEntryPath;
  const siblingMcp = path.join(path.dirname(binEntryPath), 'mcp.mjs');
  return fs.existsSync(siblingMcp) ? siblingMcp : null;
}

export function buildMcpArgs(binEntryPath: string, toolsProfile: ToolsProfile = 'standard'): string[] {
  const mcpEntry = resolveMcpEntryPath(binEntryPath);
  if (mcpEntry) {
    return toolsProfile !== 'standard' ? [mcpEntry, '--tools', toolsProfile] : [mcpEntry];
  }
  return toolsProfile !== 'standard' ? [binEntryPath, 'mcp', '--tools', toolsProfile] : [binEntryPath, 'mcp'];
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function installForAgent(
  target: AgentTarget,
  nodePath: string,
  binEntryPath: string,
  remove = false,
  toolsProfile: ToolsProfile = 'standard',
): { changed: boolean; path: string } {
  const args = buildMcpArgs(binEntryPath, toolsProfile);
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

  writeFileAtomic(target.configPath, next);
  return { changed: true, path: target.configPath };
}

function extractToolsProfileFromArgs(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--tools' && args[i + 1]) return args[i + 1]!;
    if (a.startsWith('--tools=')) return a.slice('--tools='.length);
  }
  return 'standard';
}

export function inspectAgentConfig(target: AgentTarget, expectedBinPath?: string): AgentConfigStatus {
  if (!fs.existsSync(target.configPath)) return { configured: false };
  try {
    const raw = fs.readFileSync(target.configPath, 'utf8');
    let args: string[] | undefined;
    let disabled = false;

    if (target.format === 'toml-codex') {
      const lines = raw.replace(/\r\n/g, '\n').split('\n');
      let inSection = false;
      for (const line of lines) {
        const t = line.trim();
        if (t === `[mcp_servers.${APP_NAME}]`) {
          inSection = true;
          continue;
        }
        if (inSection && t.startsWith('[')) break;
        if (inSection && /^enabled\s*=\s*false\b/.test(t)) {
          disabled = true;
        }
        if (inSection && t.startsWith('args')) {
          const m = t.match(/args\s*=\s*(\[.*\])/);
          if (m) {
            args = JSON.parse(m[1]!) as string[];
          }
        }
      }
      if (!inSection) return { configured: false };
    } else {
      const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
      if (target.format === 'json-t3code' || target.format === 'json-mcpServers') {
        const entry = (
          parsed.mcpServers as
            | Record<
                string,
                {
                  enabled?: boolean;
                  disabled?: boolean;
                  args?: unknown[];
                  transport?: { type?: string; args?: unknown[] };
                }
              >
            | undefined
        )?.[APP_NAME];
        if (!entry) return { configured: false };
        disabled = 'enabled' in entry ? entry.enabled === false : entry.disabled === true;
        const rawArgs = Array.isArray(entry.transport?.args)
          ? entry.transport.args
          : Array.isArray(entry.args)
            ? entry.args
            : [];
        args = rawArgs.map(String);
      } else {
        const entry = (
          parsed.mcp as
            | Record<string, { command?: unknown[]; enabled?: boolean }>
            | undefined
        )?.[APP_NAME];
        if (!entry) return { configured: false };
        disabled = entry.enabled === false;
        args = Array.isArray(entry.command) ? entry.command.slice(1).map(String) : [];
      }
    }

    const argList = args ?? [];
    const binArg = argList.find((a) => /(?:bin|mcp)\.mjs$/i.test(a));
    const validTargets = expectedBinPath
      ? new Set([
          path.resolve(expectedBinPath).toLowerCase(),
          path.resolve(path.dirname(expectedBinPath), 'mcp.mjs').toLowerCase(),
        ])
      : null;
    const stalePath = Boolean(
      validTargets &&
        binArg &&
        !validTargets.has(path.resolve(binArg).toLowerCase()),
    );
    return {
      configured: true,
      ...(disabled ? { disabled: true } : {}),
      toolsProfile: extractToolsProfileFromArgs(argList),
      binPath: binArg,
      stalePath,
    };
  } catch (err) {
    return { configured: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function resolveBundledSkillPath(binEntryPath: string): string {
  return path.resolve(path.dirname(binEntryPath), '..', 'skills', APP_NAME, 'SKILL.md');
}

export function discoverSkillTargets(
  homeOverride?: string,
  envOverride?: NodeJS.ProcessEnv,
): SkillTarget[] {
  const home = homeOverride ?? os.homedir();
  const env = envOverride ?? process.env;
  const useEnv = Boolean(envOverride || !homeOverride);
  const cfgDir = getConfigDir(home, env, homeOverride);

  const t3Home = resolveEnvDir(env, 'T3CODE_HOME', path.join(home, '.t3'), useEnv);
  const claudeSkillsDir = path.join(
    resolveEnvDir(env, 'CLAUDE_CONFIG_DIR', path.join(home, '.claude'), useEnv),
    'skills',
  );
  const codexSkillsDir = path.join(
    resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex'), useEnv),
    'skills',
  );
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  const opencodeSkillsDir = path.join(cfgDir, 'opencode', 'skills');

  const raw: Array<{ id: SkillTargetId; label: string; skillPath: string; detectDirs: string[] }> = [
    {
      id: 'agents',
      label: 'Shared Agents (~/.agents)',
      skillPath: path.join(agentsSkillsDir, APP_NAME, 'SKILL.md'),
      detectDirs: [path.join(home, '.agents'), t3Home],
    },
    {
      id: 'claude',
      label: 'Claude Code',
      skillPath: path.join(claudeSkillsDir, APP_NAME, 'SKILL.md'),
      detectDirs: [path.dirname(claudeSkillsDir), path.join(home, '.claude.json')],
    },
    {
      id: 'codex',
      label: 'Codex',
      skillPath: path.join(codexSkillsDir, APP_NAME, 'SKILL.md'),
      detectDirs: [path.dirname(codexSkillsDir)],
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      skillPath: path.join(opencodeSkillsDir, APP_NAME, 'SKILL.md'),
      detectDirs: [path.dirname(opencodeSkillsDir)],
    },
  ];

  return raw.map((t) => ({
    id: t.id,
    label: t.label,
    skillPath: t.skillPath,
    detected: t.detectDirs.some((d) => fs.existsSync(d)),
    installed: fs.existsSync(t.skillPath),
  }));
}

export function installSkillForTarget(
  target: SkillTarget,
  skillSourcePath: string,
  remove = false,
): { changed: boolean; path: string } {
  const exists = fs.existsSync(target.skillPath);
  if (remove) {
    if (!exists) return { changed: false, path: target.skillPath };
    fs.rmSync(path.dirname(target.skillPath), { recursive: true, force: true });
    return { changed: true, path: target.skillPath };
  }
  const next = fs.readFileSync(skillSourcePath, 'utf8');
  const prev = exists ? fs.readFileSync(target.skillPath, 'utf8') : undefined;
  if (prev === next) return { changed: false, path: target.skillPath };
  writeFileAtomic(target.skillPath, next);
  return { changed: true, path: target.skillPath };
}

export function getCliShimDir(homeOverride?: string): string {
  return path.join(homeOverride ?? os.homedir(), '.local', 'bin');
}

export function isCliShimOnPath(env: NodeJS.ProcessEnv = process.env, homeOverride?: string): boolean {
  const shimDir = path.resolve(getCliShimDir(homeOverride)).toLowerCase();
  const pathVal = env.PATH || env.Path || '';
  return pathVal
    .split(path.delimiter)
    .filter(Boolean)
    .some((p) => path.resolve(p).toLowerCase() === shimDir);
}

export function installCliShim(nodePath: string, binEntryPath: string): string {
  const binDir = getCliShimDir();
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
