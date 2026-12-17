import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  discoverAgentTargets,
  discoverSkillTargets,
  inspectAgentConfig,
  installForAgent,
  installSkillForTarget,
  patchCodexToml,
  patchJsonConfig,
  resolveAgentAlias,
  stripJsonComments,
} from '../dist/lib.mjs';

test('stripJsonComments preserves URLs inside strings and strips // and /* */ comments', () => {
  const raw = `{
    // comment line
    "url": "https://example.com/a//b", /* inline comment */
    "mcpServers": {
      "other": { "command": "node", },
    },
  }`;
  const parsed = JSON.parse(stripJsonComments(raw));
  assert.equal(parsed.url, 'https://example.com/a//b');
  assert.equal(parsed.mcpServers.other.command, 'node');
});

test('patchJsonConfig preserves existing mcpServers and removes cleanly', () => {
  const existing = JSON.stringify({
    theme: 'dark',
    mcpServers: { existing: { command: 'npx', args: ['foo'] } },
  });
  const added = patchJsonConfig(existing, 'json-mcpServers', 'C:\\Program Files\\nodejs\\node.exe', ['C:\\app\\dist\\bin.mjs', 'mcp']);
  const parsed = JSON.parse(added);
  assert.equal(parsed.theme, 'dark');
  assert.deepEqual(parsed.mcpServers.existing, { command: 'npx', args: ['foo'] });
  assert.deepEqual(parsed.mcpServers.t3browse, {
    command: 'C:\\Program Files\\nodejs\\node.exe',
    args: ['C:\\app\\dist\\bin.mjs', 'mcp'],
  });

  const removed = JSON.parse(patchJsonConfig(added, 'json-mcpServers', 'node', ['bin', 'mcp'], true));
  assert.equal(removed.mcpServers.t3browse, undefined);
  assert.deepEqual(removed.mcpServers.existing, { command: 'npx', args: ['foo'] });
});

test('patchJsonConfig supports OpenCode local mcp format', () => {
  const added = patchJsonConfig('{}', 'json-opencode', '/usr/bin/node', ['/opt/bin.mjs', 'mcp']);
  const parsed = JSON.parse(added);
  assert.deepEqual(parsed.mcp.t3browse, {
    type: 'local',
    command: ['/usr/bin/node', '/opt/bin.mjs', 'mcp'],
    enabled: true,
  });
});

test('patchCodexToml adds, updates idempotently, and removes cleanly without touching other blocks', () => {
  const existing = `model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\nargs = ["run"]\n`;
  const first = patchCodexToml(existing, 'C:\\node.exe', ['C:\\dist\\bin.mjs', 'mcp']);
  assert.match(first, /\[mcp_servers\.other\]/);
  assert.match(first, /\[mcp_servers\.t3browse\]/);
  assert.match(first, /command = "C:\\\\node\.exe"/);

  // Updating again should not duplicate section
  const second = patchCodexToml(first, 'C:\\node2.exe', ['C:\\dist\\bin.mjs', 'mcp']);
  assert.equal((second.match(/\[mcp_servers\.t3browse\]/g) || []).length, 1);
  assert.match(second, /command = "C:\\\\node2\.exe"/);

  // Removing should preserve other config intact
  const removed = patchCodexToml(second, 'C:\\node2.exe', ['C:\\dist\\bin.mjs', 'mcp'], true);
  assert.doesNotMatch(removed, /\[mcp_servers\.t3browse\]/);
  assert.match(removed, /\[mcp_servers\.other\]/);
  assert.match(removed, /model = "gpt-5"/);
});

test('installForAgent supports --tools ultra|standard|granular and inspectAgentConfig detects profile and stale paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3b-inst-'));
  const binA = path.join(tmpDir, 'dist', 'bin.mjs');
  const binB = path.join(tmpDir, 'other', 'bin.mjs');
  try {
    const claudeTarget = { id: 'claude', label: 'Claude Code', configPath: path.join(tmpDir, '.claude.json'), format: 'json-mcpServers', detected: true };
    const codexTarget = { id: 'codex', label: 'Codex', configPath: path.join(tmpDir, 'config.toml'), format: 'toml-codex', detected: true };
    const ocTarget = { id: 'opencode', label: 'OpenCode', configPath: path.join(tmpDir, 'opencode.json'), format: 'json-opencode', detected: true };

    installForAgent(claudeTarget, process.execPath, binA, false, 'ultra');
    installForAgent(codexTarget, process.execPath, binA, false, 'granular');
    installForAgent(ocTarget, process.execPath, binA, false, 'standard');

    const cInfo = inspectAgentConfig(claudeTarget, binA);
    assert.equal(cInfo.configured, true);
    assert.equal(cInfo.toolsProfile, 'ultra');
    assert.equal(cInfo.stalePath, false);

    const xInfo = inspectAgentConfig(codexTarget, binA);
    assert.equal(xInfo.configured, true);
    assert.equal(xInfo.toolsProfile, 'granular');
    assert.equal(xInfo.stalePath, false);

    const oInfo = inspectAgentConfig(ocTarget, binB);
    assert.equal(oInfo.configured, true);
    assert.equal(oInfo.toolsProfile, 'standard');
    assert.equal(oInfo.stalePath, true, 'must flag stale bin.mjs path when repo moved');

    // When sibling dist/mcp.mjs exists, installForAgent picks the thin mcp.mjs entrypoint and inspectAgentConfig accepts it as non-stale
    fs.mkdirSync(path.dirname(binA), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(binA), 'mcp.mjs'), '// thin mcp\n', 'utf8');
    installForAgent(claudeTarget, process.execPath, binA, false, 'standard');
    const thinInfo = inspectAgentConfig(claudeTarget, binA);
    assert.equal(thinInfo.configured, true);
    assert.match(thinInfo.binPath, /mcp\.mjs$/);
    assert.equal(thinInfo.stalePath, false, 'sibling mcp.mjs must be treated as current');
    const movedThinInfo = inspectAgentConfig(claudeTarget, binB);
    assert.equal(movedThinInfo.stalePath, true, 'moved mcp.mjs must be flagged stale');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('patchJsonConfig supports T3 Code canonical stdio transport, preserves custom env & other keys, and removes cleanly', () => {
  const existing = JSON.stringify({
    favorites: ['proj-1'],
    mcpServers: {
      t3memory: {
        enabled: true,
        transport: { type: 'stdio', command: 'node', args: ['t3memory.mjs'], env: [] },
      },
      t3browse: {
        enabled: false,
        transport: {
          type: 'stdio',
          command: 'old-node',
          args: ['old.mjs'],
          env: [{ name: 'T3BROWSE_PORT', value: '19225', sensitive: false }],
        },
      },
    },
  });

  const updated = JSON.parse(
    patchJsonConfig(existing, 'json-t3code', '/usr/bin/node', ['/app/dist/mcp.mjs', '--tools', 'ultra']),
  );
  assert.deepEqual(updated.favorites, ['proj-1']);
  assert.equal(updated.mcpServers.t3memory.enabled, true);
  assert.deepEqual(updated.mcpServers.t3browse, {
    enabled: true,
    transport: {
      type: 'stdio',
      command: '/usr/bin/node',
      args: ['/app/dist/mcp.mjs', '--tools', 'ultra'],
      env: [{ name: 'T3BROWSE_PORT', value: '19225', sensitive: false }],
    },
  });

  const removed = JSON.parse(
    patchJsonConfig(JSON.stringify(updated), 'json-t3code', '/usr/bin/node', ['/app/dist/mcp.mjs'], true),
  );
  assert.equal(removed.mcpServers.t3browse, undefined);
  assert.equal(removed.mcpServers.t3memory.enabled, true);
  assert.deepEqual(removed.favorites, ['proj-1']);
});

test('discoverAgentTargets finds T3 Code (default & T3CODE_HOME) and inspectAgentConfig detects disabled & shorthand entries', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3b-t3code-'));
  const customT3Home = path.join(tmpDir, 'custom-t3');
  const binA = path.join(tmpDir, 'dist', 'bin.mjs');
  try {
    // 1. Default ~/.t3 detection
    fs.mkdirSync(path.join(tmpDir, '.t3', 'userdata'), { recursive: true });
    const defaultTargets = discoverAgentTargets(tmpDir);
    const t3Default = defaultTargets.find((t) => t.id === 't3code');
    assert.ok(t3Default, 't3code target must exist');
    assert.equal(t3Default.detected, true);
    assert.equal(t3Default.configPath, path.join(tmpDir, '.t3', 'userdata', 'settings.json'));

    // 2. T3CODE_HOME override detection
    fs.mkdirSync(path.join(customT3Home, 'userdata'), { recursive: true });
    const envTargets = discoverAgentTargets(tmpDir, { T3CODE_HOME: customT3Home });
    const t3Env = envTargets.find((t) => t.id === 't3code');
    assert.ok(t3Env);
    assert.equal(t3Env.detected, true);
    assert.equal(t3Env.configPath, path.join(customT3Home, 'userdata', 'settings.json'));

    // 3. Install & inspect canonical T3 Code entry
    fs.mkdirSync(path.dirname(binA), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(binA), 'mcp.mjs'), '// mcp\n', 'utf8');
    installForAgent(t3Env, process.execPath, binA, false, 'standard');
    const okInfo = inspectAgentConfig(t3Env, binA);
    assert.equal(okInfo.configured, true);
    assert.equal(okInfo.disabled, undefined);
    assert.equal(okInfo.stalePath, false);
    assert.equal(okInfo.toolsProfile, 'standard');

    // 4. Detect disabled T3 Code server
    const parsed = JSON.parse(fs.readFileSync(t3Env.configPath, 'utf8'));
    parsed.mcpServers.t3browse.enabled = false;
    fs.writeFileSync(t3Env.configPath, JSON.stringify(parsed, null, 2), 'utf8');
    const disabledInfo = inspectAgentConfig(t3Env, binA);
    assert.equal(disabledInfo.configured, true);
    assert.equal(disabledInfo.disabled, true);

    // 5. Shorthand T3 Code settings.json entry also inspects cleanly
    fs.writeFileSync(
      t3Env.configPath,
      JSON.stringify({ mcpServers: { t3browse: { command: process.execPath, args: [path.join(path.dirname(binA), 'mcp.mjs'), '--tools', 'ultra'] } } }),
      'utf8',
    );
    const shortInfo = inspectAgentConfig(t3Env, binA);
    assert.equal(shortInfo.configured, true);
    assert.equal(shortInfo.toolsProfile, 'ultra');
    assert.equal(shortInfo.stalePath, false);

    // 6. Aliases resolve cleanly
    assert.equal(resolveAgentAlias('t3'), 't3code');
    assert.equal(resolveAgentAlias('t3-code'), 't3code');
    assert.equal(resolveAgentAlias('grok-build'), 'cursor');
    assert.equal(resolveAgentAlias('kiro'), 'kiro');
    assert.equal(resolveAgentAlias('fx'), 'fx');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discoverSkillTargets and installSkillForTarget install, keep idempotent, and uninstall cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3b-skill-'));
  const srcSkill = path.join(tmpDir, 'SKILL.md');
  try {
    fs.writeFileSync(srcSkill, '---\nname: t3browse\ndescription: test\n---\nBody\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, '.t3'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });

    const targets = discoverSkillTargets(tmpDir);
    const agents = targets.find((t) => t.id === 'agents');
    const claude = targets.find((t) => t.id === 'claude');
    assert.ok(agents && claude);
    assert.equal(agents.detected, true, '~/.t3 should mark shared ~/.agents skill target as detected');
    assert.equal(claude.detected, true);
    assert.equal(agents.installed, false);

    const first = installSkillForTarget(agents, srcSkill, false);
    assert.equal(first.changed, true);
    assert.equal(fs.readFileSync(agents.skillPath, 'utf8'), fs.readFileSync(srcSkill, 'utf8'));

    const second = installSkillForTarget(agents, srcSkill, false);
    assert.equal(second.changed, false);

    const removed = installSkillForTarget(agents, srcSkill, true);
    assert.equal(removed.changed, true);
    assert.equal(fs.existsSync(agents.skillPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
