import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

declare const __T3BROWSE_BUILD_HASH__: string | undefined;

export const APP_NAME = 't3browse';
export const APP_DISPLAY_NAME = 't3Browse';
export const APP_VERSION = '0.1.0';
export const APP_BUILD_HASH: string =
  typeof __T3BROWSE_BUILD_HASH__ === 'string' && __T3BROWSE_BUILD_HASH__.length > 0
    ? __T3BROWSE_BUILD_HASH__
    : 'dev';

// Deterministic RSA-2048 SPKI public key pinned in manifest.json
export const EXTENSION_MANIFEST_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3SSH5rBYqRjQvL/Anlau1HLzlf9rK2bB1bDmtJrqc8n538GTHp0walVQZ3+dObegEnMxsyVwDRHnt9ydj+0jYt+IRApxYsugoXxfZYdzjU7dfeHG32I2gVHkkjsPqdQLGzzxpwgHTjwHmalyrmZlMSZTKxocqB//+vKktU72q+Qd3/BTTSWAl+uB8SssrjKNRRxtynG9vKiul3qnKxDI0TN+BSEP//cYRXk+gKPAdlj2foZHLq/Mh5VLiNT0Wx8DyV63S7D3VHCuCnyr8jfcrkJjzYpcB5AcjPsl5+oilqwh3iuG3wbaV7C17y9gnDavKukQ8O+ih0+zU2aiR8p3WwIDAQAB';

export const PINNED_EXTENSION_ID = 'pplcngbjkpoaepebfomnbdonkfklbend';

export const DEFAULT_PORT = 19222;
export const FALLBACK_PORTS = [19222, 19223, 19224, 19225, 19226] as const;

export const DEFAULT_OWNED_IDLE_TTL_MS = 5 * 60 * 1000; // 5 minutes for forgotten agent-owned tabs
export const DEFAULT_CDP_IDLE_DETACH_MS = 5 * 1000; // 5s idle auto-detach for Chrome debugger when no capture/emulation/dialog is active
export const DEFAULT_BORROWED_DETACH_IDLE_MS = 5 * 1000; // 5s idle auto-detach on user tabs (clears debugging bar fast!)
export const DEFAULT_DAEMON_IDLE_SHUTDOWN_MS = 0; // Keep daemon resident (0 = disabled) so Chrome's MV3 WebSocket stays warm with 0ms reconnect; override via T3BROWSE_IDLE_SHUTDOWN_MS
export const DEFAULT_CLIENT_EXIT_GRACE_MS = 3000; // 3s grace on MCP disconnect before closing owned tabs

export function computeChromeExtensionId(base64SpkiKey: string): string {
  const der = Buffer.from(base64SpkiKey, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  const alphabet = 'abcdefghijklmnop';
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = hash[i]!;
    id += alphabet[(byte >> 4) & 0xf]! + alphabet[byte & 0xf]!;
  }
  return id;
}

export function getDataDir(): string {
  const override = process.env.T3BROWSE_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.t3browse');
}

export function getTokenPath(): string {
  return path.join(getDataDir(), 'token');
}

export function getDaemonStatePath(): string {
  return path.join(getDataDir(), 'daemon.json');
}

export function getLogPath(): string {
  return path.join(getDataDir(), 'daemon.log');
}

export function ensureDataDir(): string {
  const dir = getDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function getOrCreateToken(): string {
  const envToken = process.env.T3BROWSE_TOKEN?.trim();
  if (envToken) return envToken;

  ensureDataDir();
  const tokenPath = getTokenPath();
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenPath, token + '\n', { mode: 0o600 });
  return token;
}

export function readToken(): string | undefined {
  const envToken = process.env.T3BROWSE_TOKEN?.trim();
  if (envToken) return envToken;
  const tokenPath = getTokenPath();
  if (!fs.existsSync(tokenPath)) return undefined;
  const val = fs.readFileSync(tokenPath, 'utf8').trim();
  return val || undefined;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getConfiguredPort(): number {
  const envPort = process.env.T3BROWSE_PORT?.trim();
  if (envPort) {
    const parsed = Number.parseInt(envPort, 10);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) return parsed;
  }
  return DEFAULT_PORT;
}

export interface DaemonStateFile {
  pid: number;
  port: number;
  version: string;
  buildHash?: string;
  startedAt: number;
}

export function readDaemonState(): DaemonStateFile | undefined {
  try {
    const raw = fs.readFileSync(getDaemonStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as DaemonStateFile;
    if (typeof parsed.port === 'number' && typeof parsed.pid === 'number') return parsed;
  } catch {
    // ignore missing or corrupt state file
  }
  return undefined;
}

export function writeDaemonState(state: DaemonStateFile): void {
  ensureDataDir();
  const filePath = getDaemonStatePath();
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function clearDaemonStateIfOwned(pid: number): void {
  try {
    const current = readDaemonState();
    if (current && current.pid === pid) {
      fs.unlinkSync(getDaemonStatePath());
    }
  } catch {
    // ignore
  }
}
