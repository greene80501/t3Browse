#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcpServer, type McpToolsMode } from './mcp/server.js';

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const binEntryPath = path.join(thisDir, 'bin.mjs');
const argv = process.argv.slice(2);

function parseMcpToolsMode(args: string[]): McpToolsMode {
  let raw: string | undefined = process.env.T3BROWSE_TOOLS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--tools=')) {
      raw = a.slice('--tools='.length);
    } else if (a === '--tools' && args[i + 1]) {
      raw = args[i + 1];
      i++;
    }
  }
  const norm = (raw ?? 'standard').trim().toLowerCase();
  if (norm === 'ultra' || norm === 'granular' || norm === 'standard') return norm;
  throw new Error(`Invalid --tools mode "${raw}". Expected standard, ultra, or granular.`);
}

startMcpServer(binEntryPath, parseMcpToolsMode(argv)).catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
