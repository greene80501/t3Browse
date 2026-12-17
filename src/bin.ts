#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { runCli } from './cli/index.js';
import { T3BrowseDaemon } from './daemon/server.js';
import { startMcpServer, type McpToolsMode } from './mcp/server.js';

const binEntryPath = fileURLToPath(import.meta.url);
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

async function main(): Promise<void> {
  if (argv[0] === 'mcp') {
    const toolsMode = parseMcpToolsMode(argv.slice(1));
    await startMcpServer(binEntryPath, toolsMode);
    return;
  }

  if (argv[0] === 'daemon' && !argv.includes('--stop') && !argv.includes('--restart')) {
    const daemon = new T3BrowseDaemon();
    const port = await daemon.start();
    process.stderr.write(`[t3browse] daemon listening on 127.0.0.1:${port} (pid ${process.pid})\n`);

    const shutdown = () => {
      void daemon.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  await runCli(argv, binEntryPath);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
