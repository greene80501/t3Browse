import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  APP_BUILD_HASH,
  APP_VERSION,
  ensureDataDir,
  FALLBACK_PORTS,
  getConfiguredPort,
  getDataDir,
  getLogPath,
  getOrCreateToken,
  readDaemonState,
} from '../shared/config.js';
import type { SafetyStateResponse, ToolResult } from '../shared/protocol.js';

export interface DaemonHealth {
  ok: boolean;
  version: string;
  buildHash?: string;
  pid: number;
  port: number;
  extensionConnected: boolean;
}

const SPAWN_LOCK_STALE_MS = 15_000;

/**
 * Reads the current on-disk build hash emitted next to `dist/bin.mjs`.
 * Long-running MCP servers compare running daemons against the on-disk hash (not their in-memory
 * startup hash) so rebuilding never causes an infinite restart loop.
 */
export function readDiskBuildHash(binEntryPath: string): string {
  try {
    const hashFile = path.join(path.dirname(binEntryPath), 'build-hash.txt');
    if (fs.existsSync(hashFile)) {
      const val = fs.readFileSync(hashFile, 'utf8').trim();
      if (val) return val;
    }
  } catch {
    // fall back to in-memory hash
  }
  return APP_BUILD_HASH;
}

export function isDaemonCurrent(health: DaemonHealth, expectedHash: string): boolean {
  if (health.version !== APP_VERSION) return false;
  if (!health.buildHash) return false;
  return health.buildHash === expectedHash;
}

async function withSpawnLock<T>(fn: () => Promise<T>, waitTimeoutMs = 10_000): Promise<T> {
  ensureDataDir();
  const lockPath = path.join(getDataDir(), 'daemon.lock');
  const deadline = Date.now() + waitTimeoutMs;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > SPAWN_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was removed between open and stat; retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon startup lock (${lockPath})`);
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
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
  const expectedHash = readDiskBuildHash(binEntryPath);
  const existing = await findRunningDaemon();
  if (existing && isDaemonCurrent(existing, expectedHash)) {
    return existing;
  }

  return await withSpawnLock(async () => {
    const freshExpectedHash = readDiskBuildHash(binEntryPath);
    const rechecked = await findRunningDaemon();
    if (rechecked) {
      if (isDaemonCurrent(rechecked, freshExpectedHash)) {
        return rechecked;
      }
      await stopRunningDaemon(rechecked.port).catch(() => undefined);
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
      if (health && isDaemonCurrent(health, freshExpectedHash)) return health;
      await new Promise((r) => setTimeout(r, 120));
    }

    const fallback = await findRunningDaemon();
    if (fallback) return fallback;

    throw new Error(`t3Browse daemon failed to start. Check logs at ${getLogPath()}`);
  });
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
  signal?: AbortSignal,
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
        signal,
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

export async function callDaemonSafety(
  binEntryPath: string,
  endpoint: 'status' | 'pause' | 'protect',
  method: 'GET' | 'POST',
  payload?: Record<string, unknown>,
): Promise<SafetyStateResponse> {
  const token = getOrCreateToken();
  for (let attempt = 0; attempt < 2; attempt++) {
    const daemon = await ensureDaemonRunning(binEntryPath);
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.port}/safety/${endpoint}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}),
      });

      const data = (await res.json()) as SafetyStateResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || `Daemon safety request failed (${res.status})`);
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
  throw new Error('Daemon safety request failed after retry');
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
