import assert from 'node:assert/strict';
import test from 'node:test';
import { patchCodexToml, patchJsonConfig, stripJsonComments } from '../dist/lib.mjs';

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
