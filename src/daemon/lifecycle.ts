import { spawn } from 'node:child_process';
import fs from 'node:fs';
import {
  APP_VERSION,
  ensureDataDir,
  FALLBACK_PORTS,
  getConfiguredPort,
  getLogPath,
  getOrCreateToken,
  readDaemonState,
} from '../shared/config.js';
import type { ToolResult } from '../shared/protocol.js';

export interface DaemonHealth {
  ok: boolean;
  version: string;
  pid: number;
  port: number;
  extensionConnected: boolean;
}

export async function checkDaemonHealth(port: number, timeoutMs = 1200): Promise<DaemonHealth | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
    if (!res.ok) return undefined;
    const data = (await res.json()) as DaemonHealth;
    if (data?.ok) return data;
  } catch {
    // not reachable
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

export async function findRunningDaemon(): Promise<DaemonHealth | undefined> {
  const state = readDaemonState();
  if (state) {
    const health = await checkDaemonHealth(state.port);
    if (health) return health;
  }
  const ports = [getConfiguredPort(), ...FALLBACK_PORTS.filter((p) => p !== getConfiguredPort())];
  for (const port of ports) {
    const health = await checkDaemonHealth(port, 400);
    if (health) return health;
  }
  return undefined;
}

export async function ensureDaemonRunning(binEntryPath: string): Promise<DaemonHealth> {
  const existing = await findRunningDaemon();
  if (existing) {
    // Auto-upgrade running daemon if local code version changed
    if (existing.version === APP_VERSION) {
      return existing;
    }
    await stopRunningDaemon(existing.port).catch(() => undefined);
  }

  ensureDataDir();
  getOrCreateToken();

  const logFd = fs.openSync(getLogPath(), 'a');
  try {
    const child = spawn(process.execPath, [binEntryPath, 'daemon'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      env: process.env,
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const health = await findRunningDaemon();
    if (health) return health;
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(`t3Browse daemon failed to start. Check logs at ${getLogPath()}`);
}

export async function stopRunningDaemon(port?: number): Promise<boolean> {
  const running = port ? await checkDaemonHealth(port) : await findRunningDaemon();
  if (!running) return false;
  const token = getOrCreateToken();
  try {
    await fetch(`http://127.0.0.1:${running.port}/shutdown`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
  } catch {
    // ignore
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (!(await checkDaemonHealth(running.port, 300))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

export async function callDaemonTool(
  binEntryPath: string,
  endpoint: 'tabs' | 'view' | 'act' | 'run' | 'manage',
  payload: Record<string, unknown>,
): Promise<ToolResult> {
  const token = getOrCreateToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const daemon = await ensureDaemonRunning(binEntryPath);
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/tool/${endpoint}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = (await res.json()) as ToolResult & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Daemon request failed (${res.status})`);
      }
      return data;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 0 && /fetch failed|ECONNREFUSED|ECONNRESET|socket/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Daemon request failed after retry');
}

export async function notifyClientDisconnect(port: number, clientId: string): Promise<void> {
  const token = getOrCreateToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 800);
  try {
    await fetch(`http://127.0.0.1:${port}/client/disconnect`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clientId }),
      signal: controller.signal,
    });
  } catch {
    // ignore
  } finally {
    clearTimeout(timer);
  }
}
