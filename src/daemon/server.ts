import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  APP_BUILD_HASH,
  APP_VERSION,
  clearDaemonStateIfOwned,
  DEFAULT_BORROWED_DETACH_IDLE_MS,
  DEFAULT_CDP_IDLE_DETACH_MS,
  DEFAULT_CLIENT_EXIT_GRACE_MS,
  DEFAULT_DAEMON_IDLE_SHUTDOWN_MS,
  DEFAULT_OWNED_IDLE_TTL_MS,
  FALLBACK_PORTS,
  getConfiguredPort,
  getOrCreateToken,
  PINNED_EXTENSION_ID,
  timingSafeEqualStr,
  writeDaemonState,
} from '../shared/config.js';
import type {
  ActStep,
  ActToolInput,
  ChromeTabInfo,
  DaemonToExtMessage,
  DownloadInfo,
  ExtensionStatus,
  ExtToDaemonMessage,
  ManageToolInput,
  RunToolInput,
  SafetyStateResponse,
  TabsToolInput,
  ToolResult,
  ViewToolInput,
} from '../shared/protocol.js';
import {
  compactDisplayUrl,
  findBestMatchingTab,
  isRestrictedChromeUrl,
  normalizeNavigateUrl,
} from '../shared/url-match.js';
import { BrowserEngine, type ExtensionBridge } from './browser-engine.js';
import { executeRunScript } from './sandbox.js';

interface PendingExtCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RunScope {
  clientId: string;
  opened: Set<number>;
  tasks: Set<string>;
  held: Map<number, () => void>;
  ended: boolean;
}

interface ClientSession {
  clientId: string;
  currentTabId?: number;
  ownedTabIds: Set<number>;
  borrowedTabIds: Set<number>;
  tasks: Set<string>;
  lastSeenAt: number;
  disconnectTimer?: ReturnType<typeof setTimeout>;
  disconnectedAt?: number;
}

interface TrackedTab {
  clientId: string;
  ownership: 'owned' | 'borrowed';
  lastUsedAt: number;
  keepOpen?: boolean;
}

export interface DaemonOptions {
  port?: number;
  token?: string;
  allowAnyExtensionOrigin?: boolean;
  cdpIdleDetachMs?: number;
  borrowedIdleDetachMs?: number;
  ownedIdleTtlMs?: number;
  clientExitGraceMs?: number;
  daemonIdleShutdownMs?: number;
  statusWaitMs?: number;
  writeStateFile?: boolean;
}

export class T3BrowseDaemon implements ExtensionBridge {
  private readonly token: string;
  private readonly allowAnyExtensionOrigin: boolean;
  private readonly cdpIdleDetachMs: number;
  private readonly borrowedIdleDetachMs: number;
  private readonly ownedIdleTtlMs: number;
  private readonly clientExitGraceMs: number;
  private readonly daemonIdleShutdownMs: number;
  private readonly statusWaitMs: number;
  private readonly shouldWriteStateFile: boolean;

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private extSocket: WebSocket | null = null;
  private extReady = false;
  private extInfo: {
    extensionId?: string;
    version?: string;
    userAgent?: string;
    capabilities?: { scopedTabs?: boolean; debuggerConsent?: boolean; scriptingOps?: boolean; scriptingFrames?: boolean };
  } = {};
  private extWaiters: Array<{ resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  private readonly pendingCalls = new Map<string, PendingExtCall>();
  private readonly clients = new Map<string, ClientSession>();
  private readonly tabStateStore = new Map<number, Record<string, unknown>>();
  private readonly tabTouchTimes = new Map<number, TrackedTab>();
  private readonly activeOperations = new Map<number, number>();
  private sweeping = false;
  private needsReconcile = false;

  public readonly engine: BrowserEngine;
  public port = 0;
  private startedAt = 0;
  private lastActivityAt = Date.now();
  private sweepInterval: ReturnType<typeof setInterval> | null = null;
  private closing = false;

  constructor(opts: DaemonOptions = {}) {
    this.token = opts.token ?? getOrCreateToken();
    this.allowAnyExtensionOrigin = opts.allowAnyExtensionOrigin ?? process.env.T3BROWSE_ALLOW_ANY_EXT === '1';
    this.cdpIdleDetachMs = opts.cdpIdleDetachMs ?? Number(process.env.T3BROWSE_CDP_DETACH_MS || DEFAULT_CDP_IDLE_DETACH_MS);
    this.borrowedIdleDetachMs = opts.borrowedIdleDetachMs ?? Number(process.env.T3BROWSE_BORROWED_DETACH_MS || DEFAULT_BORROWED_DETACH_IDLE_MS);
    this.ownedIdleTtlMs = opts.ownedIdleTtlMs ?? Number(process.env.T3BROWSE_OWNED_IDLE_TTL_MS || DEFAULT_OWNED_IDLE_TTL_MS);
    this.clientExitGraceMs = opts.clientExitGraceMs ?? DEFAULT_CLIENT_EXIT_GRACE_MS;
    const envIdle = process.env.T3BROWSE_IDLE_SHUTDOWN_MS?.trim();
    const parsedEnvIdle = envIdle !== undefined && envIdle !== '' ? Number(envIdle) : NaN;
    this.daemonIdleShutdownMs =
      opts.daemonIdleShutdownMs ??
      (Number.isFinite(parsedEnvIdle) && parsedEnvIdle >= 0 ? parsedEnvIdle : DEFAULT_DAEMON_IDLE_SHUTDOWN_MS);
    this.statusWaitMs = opts.statusWaitMs ?? 4000;
    this.shouldWriteStateFile = opts.writeStateFile ?? true;
    this.engine = new BrowserEngine(this);
  }

  public isConnected(): boolean {
    return Boolean(this.extSocket && this.extReady && this.extSocket.readyState === 1);
  }

  public hasScriptingOps(): boolean {
    return Boolean(this.isConnected() && this.extInfo.capabilities?.scriptingOps);
  }

  public hasScriptingFrames(): boolean {
    return Boolean(this.isConnected() && this.extInfo.capabilities?.scriptingFrames);
  }

  public async start(requestedPort?: number): Promise<number> {
    const candidates =
      requestedPort !== undefined
        ? [requestedPort]
        : [getConfiguredPort(), ...FALLBACK_PORTS.filter((p) => p !== getConfiguredPort())];

    let lastErr: unknown;
    for (const candidate of candidates) {
      try {
        await this.bindOnPort(candidate);
        this.port = candidate === 0 ? (this.server!.address() as { port: number }).port : candidate;
        this.startedAt = Date.now();
        if (this.shouldWriteStateFile) {
          writeDaemonState({
            pid: process.pid,
            port: this.port,
            version: APP_VERSION,
            buildHash: APP_BUILD_HASH,
            startedAt: Date.now(),
          });
        }
        this.startSweeper();
        return this.port;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE') throw err;
      }
    }
    throw lastErr ?? new Error('Unable to bind t3Browse daemon on any port');
  }

  private bindOnPort(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttp(req, res);
      });
      const wss = new WebSocketServer({ noServer: true });

      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== '/ext') {
          socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
          socket.destroy();
          return;
        }
        const origin = String(req.headers.origin ?? '');
        const expectedOrigin = `chrome-extension://${PINNED_EXTENSION_ID}`;
        if (!this.allowAnyExtensionOrigin && origin !== expectedOrigin) {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleExtensionSocket(ws);
        });
      });

      const onErr = (err: Error) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        this.server = server;
        this.wss = wss;
        resolve();
      };

      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(port, '127.0.0.1');
    });
  }

  public async stop(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval);
      this.sweepInterval = null;
    }
    for (const c of this.clients.values()) {
      if (c.disconnectTimer) clearTimeout(c.disconnectTimer);
    }
    for (const waiter of this.extWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Daemon shutting down'));
    }
    this.extWaiters = [];
    for (const [id, pending] of this.pendingCalls.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Daemon shutting down'));
      this.pendingCalls.delete(id);
    }
    if (this.extSocket) {
      try { this.extSocket.close(); } catch { /* ignore */ }
      this.extSocket = null;
      this.extReady = false;
    }
    if (this.wss) {
      this.wss.close();
      this.wss = null;
    }
    if (this.server) {
      this.server.closeAllConnections?.();
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    if (this.shouldWriteStateFile) {
      clearDaemonStateIfOwned(process.pid);
    }
  }

  // ── Extension WebSocket Handling ─────────────────────────────────────────

  private handleExtensionSocket(ws: WebSocket): void {
    let authed = false;
    const authTimeout = setTimeout(() => {
      if (!authed) {
        try { ws.close(4001, 'Auth timeout'); } catch { /* ignore */ }
      }
    }, 5000);

    ws.on('message', (raw) => {
      let msg: ExtToDaemonMessage;
      try {
        msg = JSON.parse(raw.toString('utf8')) as ExtToDaemonMessage;
      } catch {
        return;
      }

      if (!authed) {
        if (msg.type !== 'hello') {
          ws.close(4002, 'Expected hello');
          return;
        }
        if (!timingSafeEqualStr(String(msg.token ?? ''), this.token)) {
          ws.close(4003, 'Invalid token');
          return;
        }
        clearTimeout(authTimeout);
        authed = true;

        // Replace any previous extension socket cleanly
        if (this.extSocket && this.extSocket !== ws) {
          try { this.extSocket.close(1000, 'Replaced by newer connection'); } catch { /* ignore */ }
        }
        this.extSocket = ws;
        this.extReady = true;
        this.extInfo = {
          extensionId: msg.extensionId,
          version: msg.version,
          userAgent: msg.userAgent,
          capabilities: msg.capabilities,
        };

        this.sendToExtension({ type: 'hello_ack', daemonVersion: APP_VERSION, port: this.port });
        this.needsReconcile = true;
        void this.runSweep();

        // Wake any calls waiting for extension to connect
        const waiters = this.extWaiters.splice(0);
        for (const w of waiters) {
          clearTimeout(w.timer);
          w.resolve();
        }
        return;
      }

      if (msg.type === 'ping') {
        this.sendToExtension({ type: 'pong', ts: msg.ts });
        return;
      }

      if (msg.type === 'pong') return;

      if (msg.type === 'response') {
        const pending = this.pendingCalls.get(msg.id);
        if (!pending) return;
        this.pendingCalls.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || 'Extension error'));
        return;
      }

      if (msg.type === 'event') {
        this.handleExtensionEvent(msg.event, msg.payload);
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (this.extSocket === ws) {
        this.extSocket = null;
        this.extReady = false;
        this.engine.onBridgeDisconnected();
        for (const [id, pending] of this.pendingCalls.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new Error('Chrome extension disconnected while executing command'));
          this.pendingCalls.delete(id);
        }
      }
    });
  }

  private handleExtensionEvent(event: string, payload: Record<string, unknown>): void {
    const tabId = typeof payload.tabId === 'number' ? payload.tabId : undefined;
    if (event === 'cdp' && tabId !== undefined) {
      this.engine.onCdpEvent(tabId, String(payload.method ?? ''), (payload.params as Record<string, unknown>) ?? {});
      return;
    }
    if (event === 'tab.detached' && tabId !== undefined) {
      this.engine.onTabDetached(tabId);
      return;
    }
    if (event === 'tab.removed' && tabId !== undefined) {
      this.engine.clearTabState(tabId);
      this.tabStateStore.delete(tabId);
      this.tabTouchTimes.delete(tabId);
      for (const c of this.clients.values()) {
        c.ownedTabIds.delete(tabId);
        c.borrowedTabIds.delete(tabId);
        if (c.currentTabId === tabId) c.currentTabId = undefined;
      }
      return;
    }
    if (event === 'download.created' || event === 'download.changed') {
      if (typeof payload.id === 'number') {
        this.engine.onDownloadEvent(payload as unknown as DownloadInfo);
      }
      return;
    }
    if (event === 'tab.adopted' && tabId !== undefined) {
      const sourceTabId = typeof payload.sourceTabId === 'number' ? payload.sourceTabId : undefined;
      const parent = sourceTabId === undefined ? undefined : this.tabTouchTimes.get(sourceTabId);
      const clientId = typeof payload.clientId === 'string' ? payload.clientId : parent?.clientId;
      if (!clientId) return;
      const keep = typeof payload.keepOpen === 'boolean' ? payload.keepOpen : parent?.keepOpen;
      this.touchTab(tabId, 'owned', keep, clientId);
      this.clients.get(clientId)?.ownedTabIds.add(tabId);
    }
  }

  private sendToExtension(msg: DaemonToExtMessage): void {
    if (this.extSocket && this.extSocket.readyState === 1) {
      this.extSocket.send(JSON.stringify(msg));
    }
  }

  private reportActivity(label: string, startedAt?: number): void {
    if (!this.isConnected()) return;
    this.sendToExtension({
      type: 'activity',
      label: label.slice(0, 80),
      ms: startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : undefined,
      ts: Date.now(),
    });
  }

  private waitForExtension(timeoutMs = 45_000): Promise<void> {
    if (this.isConnected()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.extWaiters = this.extWaiters.filter((w) => w.timer !== timer);
        reject(
          new Error(
            't3Browse Chrome extension is not connected. Make sure Chrome is open and the unpacked extension (dist/extension) is loaded in chrome://extensions.',
          ),
        );
      }, timeoutMs);
      this.extWaiters.push({ resolve, reject, timer });
    });
  }

  public async call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    await this.waitForExtension(45_000);
    if (!this.isConnected()) {
      throw new Error('Chrome extension is not connected.');
    }
    // Older workers ignore clientId and keepTabIds. Do not let them broaden a cleanup request.
    if (['tabs.open', 'tabs.visit', 'tabs.keep', 'tabs.close', 'tabs.release', 'tabs.finishTask', 'tabs.groupUpdate', 'tabs.attachUser'].includes(method)
        && !this.extInfo.capabilities?.scopedTabs) {
      throw new Error('Reload t3Browse in chrome://extensions before managing tabs. The installed worker lacks scoped cleanup.');
    }
    if (method === 'debugger.attach') throw new Error('Direct debugger attachment is disabled.');
    if (method === 'debugger.authorize' || method === 'debugger.send') {
      if (!this.extInfo.capabilities?.debuggerConsent) {
        throw new Error('Debugger blocked. Reload the updated t3Browse extension in Chrome. Use outline, text or DOM actions meanwhile.');
      }
      if (method === 'debugger.send' && (!params?.permission || !params.operation)) {
        throw new Error('Debugger blocked. This operation requires permission in the t3Browse popup.');
      }
    }
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCalls.delete(id);
        reject(new Error(`Extension command "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCalls.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      this.sendToExtension({
        type: 'request',
        id,
        method: method as DaemonToExtMessage extends { method: infer M } ? M : never,
        params,
      });
    });
  }

  // ── Client & Idle Lifecycle Sweeper ──────────────────────────────────────

  private getClient(clientId?: string): ClientSession {
    const id = clientId?.trim() || 'default';
    let session = this.clients.get(id);
    if (!session) {
      session = {
        clientId: id,
        ownedTabIds: new Set(),
        borrowedTabIds: new Set(),
        tasks: new Set(),
        lastSeenAt: Date.now(),
      };
      this.clients.set(id, session);
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = undefined;
    }
    session.disconnectedAt = undefined;
    session.lastSeenAt = Date.now();
    this.lastActivityAt = Date.now();
    return session;
  }

  private touchTab(tabId: number, ownership?: TrackedTab['ownership'], keepOpen?: boolean, clientId?: string): void {
    const prev = this.tabTouchTimes.get(tabId);
    this.lastActivityAt = Date.now();
    // A read by ID alone does not give this client ownership of an arbitrary Chrome tab.
    if (!prev && (!clientId || !ownership)) return;
    this.tabTouchTimes.set(tabId, {
      clientId: clientId ?? prev!.clientId,
      ownership: ownership ?? prev!.ownership,
      lastUsedAt: this.lastActivityAt,
      keepOpen: keepOpen ?? prev?.keepOpen,
    });
  }

  private beginOperation(tabId: number): () => void {
    this.activeOperations.set(tabId, (this.activeOperations.get(tabId) ?? 0) + 1);
    this.touchTab(tabId);
    return () => {
      const remaining = this.activeOperations.get(tabId)! - 1;
      if (remaining) this.activeOperations.set(tabId, remaining);
      else this.activeOperations.delete(tabId);
      this.touchTab(tabId);
    };
  }

  private async withTabOperation<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
    const end = this.beginOperation(tabId);
    try {
      return await operation();
    } finally {
      end();
    }
  }

  private forgetTrackedTab(id: number, meta: TrackedTab): void {
    if (this.tabTouchTimes.get(id) !== meta) return;
    this.tabTouchTimes.delete(id);
    const session = this.clients.get(meta.clientId);
    session?.ownedTabIds.delete(id);
    session?.borrowedTabIds.delete(id);
    if (session?.currentTabId === id) session.currentTabId = undefined;
  }

  // Only recover ownership explicitly recorded by the extension, never by URL or group title.
  private async reconcileTabs(): Promise<void> {
    const socket = this.extSocket;
    const before = new Map(this.tabTouchTimes);
    const tabs = await this.call<(ChromeTabInfo & { clientId?: string })[]>('tabs.list');
    if (socket !== this.extSocket || !Array.isArray(tabs)) return;
    this.needsReconcile = false;
    for (const tab of tabs) {
      const { tabId, clientId, ownership } = tab;
      const previous = before.get(tabId);
      before.delete(tabId);
      // Ignore stale snapshots if this tab changed while the request was outstanding.
      if (this.tabTouchTimes.get(tabId) !== previous) continue;
      if (ownership === 'user' || !clientId) {
        if (previous) this.forgetTrackedTab(tabId, previous);
        continue;
      }
      if (previous && (previous.clientId !== clientId || previous.ownership !== ownership)) {
        this.forgetTrackedTab(tabId, previous);
      }
      const session = this.clients.get(clientId) ?? this.getClient(clientId);
      const ids = ownership === 'owned' ? session.ownedTabIds : session.borrowedTabIds;
      ids.add(tabId);
      this.tabTouchTimes.set(tabId, {
        clientId, ownership, keepOpen: tab.keepOpen,
        lastUsedAt: Math.max(previous?.lastUsedAt ?? 0, tab.lastUsedAt ?? Date.now()),
      });
    }
    for (const [id, meta] of before) this.forgetTrackedTab(id, meta);
  }

  public handleClientDisconnect(clientId: string): void {
    const session = this.clients.get(clientId);
    if (!session || session.disconnectedAt !== undefined) return;
    session.disconnectedAt = Date.now();
    for (const run of this.running) if (run.clientId === clientId) run.ended = true;
    for (const id of session.ownedTabIds) {
      if (this.isConnected() && this.tabTouchTimes.get(id)?.keepOpen) {
        void this.call('debugger.detach', { tabId: id }).catch(() => undefined);
      }
    }
    session.disconnectTimer = setTimeout(() => {
      session.disconnectTimer = undefined;
      void this.runSweep();
    }, this.clientExitGraceMs);
    session.disconnectTimer.unref();
    void this.runSweep();
  }

  private startSweeper(): void {
    const activeWindow = Math.min(
      this.cdpIdleDetachMs > 0 ? this.cdpIdleDetachMs : 15_000,
      this.borrowedIdleDetachMs > 0 ? this.borrowedIdleDetachMs : 15_000,
    );
    const intervalMs = Math.max(500, Math.min(2000, Math.floor(activeWindow / 3)));
    this.sweepInterval = setInterval(() => {
      void this.runSweep();
    }, intervalMs);
    this.sweepInterval.unref();
  }

  private async runSweep(): Promise<void> {
    if (this.sweeping || this.closing) return;
    this.sweeping = true;
    try {
      if (!this.isConnected()) {
        if (this.daemonIdleShutdownMs > 0 && Date.now() - this.lastActivityAt > this.daemonIdleShutdownMs) {
          void this.stop();
        }
        return;
      }
      if (this.needsReconcile) await this.reconcileTabs().catch(() => undefined);

      if (this.cdpIdleDetachMs > 0) {
        for (const id of this.engine.getIdleCdpTabs(this.cdpIdleDetachMs, Date.now())) {
          if (this.activeOperations.has(id) || !this.isConnected()) continue;
          try {
            await this.call('debugger.detach', { tabId: id, idle: true });
            this.engine.onTabDetached(id);
          } catch { /* Retry after the next idle check. */ }
        }
      }
      if (this.needsReconcile || !this.isConnected()) return;
      const now = Date.now();
      const pending = new Map<string, { owned: number[]; borrowed: number[] }>();
      for (const [id, meta] of this.tabTouchTimes) {
        if (this.activeOperations.has(id) || meta.keepOpen) continue;
        const exit = this.clients.get(meta.clientId)?.disconnectedAt;
        const borrowed = meta.ownership === 'borrowed';
        const ttl = borrowed ? this.borrowedIdleDetachMs : this.ownedIdleTtlMs;
        if (exit === undefined) {
          if (ttl <= 0 || now - meta.lastUsedAt <= ttl || this.engine.hasPersistentCdpHold(id)) continue;
        } else if (!borrowed && now - exit < this.clientExitGraceMs) continue;
        let batch = pending.get(meta.clientId);
        if (!batch) pending.set(meta.clientId, batch = { owned: [], borrowed: [] });
        batch[meta.ownership].push(id);
      }
      // Dispatch all batches before yielding. Never broaden an empty set into a task-wide cleanup.
      const requests: Promise<void>[] = [];
      for (const [clientId, batch] of pending) {
        if (batch.owned.length) requests.push(this.cleanIdleTabs(clientId, batch.owned, false));
        if (batch.borrowed.length) requests.push(this.cleanIdleTabs(clientId, batch.borrowed, true));
      }
      await Promise.allSettled(requests);
      for (const [id, session] of this.clients) {
        if (session.disconnectedAt === undefined || session.disconnectTimer) continue;
        const pendingOwned = [...session.ownedTabIds].some((tabId) => !this.tabTouchTimes.get(tabId)?.keepOpen);
        if (!pendingOwned && !session.borrowedTabIds.size) this.clients.delete(id);
      }
      if (this.daemonIdleShutdownMs > 0 && !this.tabTouchTimes.size &&
          now - this.lastActivityAt > this.daemonIdleShutdownMs) void this.stop();
    } finally {
      this.sweeping = false;
    }
  }

  private async cleanIdleTabs(clientId: string, tabIds: number[], borrowed: boolean): Promise<void> {
    const snapshot = new Map(tabIds.map((id) => [id, this.tabTouchTimes.get(id)!]));
    const result = borrowed
      ? await this.call<{ released: number[]; missing?: number[] }>('tabs.release', { clientId, tabIds, idle: this.clients.get(clientId)?.disconnectedAt === undefined })
      : await this.call<{ closedOwned: number[]; kept?: number[]; missing?: number[] }>(
          'tabs.finishTask', { clientId, tabIds, includeKeepOpen: false, automatic: true },
        );
    // Missing acknowledgements, explicit failures and transport errors stay pending for retry.
    const completed = 'released' in result ? result.released : result.closedOwned;
    for (const id of [...completed, ...(result.missing ?? [])]) {
      const meta = snapshot.get(id);
      if (!meta) continue;
      this.forgetTrackedTab(id, meta);
      if (borrowed) this.engine.onTabDetached(id);
      else {
        this.engine.clearTabState(id);
        this.tabStateStore.delete(id);
      }
    }
    if ('kept' in result) {
      for (const id of result.kept ?? []) {
        const meta = snapshot.get(id);
        if (meta && this.tabTouchTimes.get(id) === meta) meta.keepOpen = true;
      }
    }
  }

  // ── High-Level Tool Handlers ─────────────────────────────────────────────

  private readonly running = new Set<RunScope>();

  private async cleanRun(scope: RunScope): Promise<void> {
    if (!scope.opened.size || !this.isConnected()) return;
    await this.cleanIdleTabs(scope.clientId, [...scope.opened], false).catch(() => {
      this.needsReconcile = true;
    });
  }

  private readonly visits = new Map<string, Promise<ToolResult>>();

  public async handleTabs(input: TabsToolInput, scope?: RunScope): Promise<ToolResult> {
    if (input.action !== 'visit') return this.performTabs(input, scope);
    if (!input.url || !/^https?:\/\//i.test(normalizeNavigateUrl(input.url))) throw Error('visit requires an HTTP or HTTPS URL');
    if (input.focus || input.tabId !== undefined) throw Error('visit selects a background reading tab. Use open for a new tab.');
    const key = JSON.stringify([input.clientId, input.task?.trim() || 'Agent']);
    const previous = this.visits.get(key);
    const visit = (async () => {
      if (previous) await previous.catch(() => undefined);
      return this.performTabs(input, scope);
    })();
    this.visits.set(key, visit);
    try {
      return await visit;
    } finally {
      if (this.visits.get(key) === visit) this.visits.delete(key);
    }
  }

  private async performTabs(input: TabsToolInput, scope?: RunScope, reference?: { tabId?: number }): Promise<ToolResult> {
    const client = this.getClient(input.clientId);

    if (scope?.ended) throw Error('This run has ended.');
    if (input.action === 'close' && !scope) {
      for (const run of this.running) {
        const id = input.tabId ?? (input.task ? undefined : client.currentTabId);
        if (run.clientId !== client.clientId) continue;
        if (id !== undefined ? run.held.has(id) || run.opened.has(id) : run.tasks.has(input.task?.trim() ?? '')) run.ended = true;
      }
    }
    const closeTask = input.action === 'close' && input.task !== undefined && input.tabId === undefined;
    if (closeTask && !input.task?.trim()) throw Error('A task name is required for task close');
    if (input.keepTabIds !== undefined && input.action !== 'finish') throw Error('keepTabIds requires finish');
    if (input.keepOpen !== undefined && !['open', 'use'].includes(input.action)) throw Error('Use keep to preserve an existing tab');
    switch (closeTask ? 'finish' : input.action) {
      case 'list': {
        const task = input.task?.trim();
        if (input.task !== undefined && !task) throw Error('Specify a nonempty task for list');
        const all = await this.call<ChromeTabInfo[]>('tabs.list', { task, clientId: client.clientId });
        const scoped = all.filter(t =>
          (!task || (t.task === task && t.clientId === client.clientId)) &&
          (input.tabId === undefined || input.tabId === t.tabId) &&
          (input.active === undefined || input.active === t.active)
        );
        const matches = this.engine.filterTabs(scoped, input.query);
        return { text: this.engine.formatTabList(matches), data: matches };
      }

      case 'visit':
      case 'open': {
        const url = input.url ? normalizeNavigateUrl(input.url) : 'about:blank';
        if (isRestrictedChromeUrl(url)) {
          throw new Error(
            `Cannot automate restricted Chrome internal page (${url}). Open a normal http(s) URL instead.`,
          );
        }
        const task = input.task?.trim() || 'Agent';
        scope?.tasks.add(task);
        const reading = input.action === 'visit';
        // One-off and batch reads never borrow the task's working tab or change its selection.
        let candidateId = reference?.tabId;
        if (reading && !reference) {
          const candidates = await this.call<ChromeTabInfo[]>('tabs.list', {
            task, clientId: client.clientId, readingOnly: true,
          });
          candidateId = candidates.find(t =>
            t.reading && !t.keepOpen && !t.active && !t.pinned && t.ownership === 'owned' &&
            t.task === task && t.clientId === client.clientId &&
            (this.activeOperations.get(t.tabId) ?? 0) === (scope?.held.has(t.tabId) ? 1 : 0) &&
            !this.engine.hasPersistentCdpHold(t.tabId)
          )?.tabId;
        }
        const info = candidateId !== undefined
          ? await this.withTabOperation(candidateId, () => this.call<ChromeTabInfo>('tabs.visit', {
              tabId: candidateId, clientId: client.clientId, task, url,
            }))
          : await this.call<ChromeTabInfo>('tabs.open', {
              reading,
              grouping: input.grouping,
              clientId: client.clientId,
              url,
              task,
              color: input.color,
              focus: input.focus ?? false,
              collapsed: input.collapsed ?? false,
              keepOpen: input.keepOpen ?? false,
            });
        if (candidateId !== undefined) {
          this.engine.clearTabState(info.tabId);
          this.tabStateStore.delete(info.tabId);
        }
        if (!reference) client.currentTabId = info.tabId;
        client.ownedTabIds.add(info.tabId);
        client.tasks.add(task);
        this.touchTab(info.tabId, 'owned', info.keepOpen ?? input.keepOpen ?? false, client.clientId);

        if (scope && candidateId === undefined) {
          scope.opened.add(info.tabId);
          if (scope.ended) {
            await this.cleanRun(scope);
            throw Error('This run ended before the tab finished opening.');
          }
        }

        if (this.hasScriptingOps() && url !== 'about:blank' && !(info.status === 'complete' && info.url && info.url !== 'about:blank')) {
          await this.withTabOperation(info.tabId, () =>
            this.engine.waitForLoadState(info.tabId, 'domcontentloaded', 3000, true)).catch(() => undefined);
        }

        const inline = input.view && input.view !== 'none' && url !== 'about:blank';
        const needsTitle = input.view === 'title' || input.view === 'links';
        let text = `${candidateId !== undefined ? 'Reused' : 'Opened'} #${info.tabId} "${task}"`;
        if (!inline || needsTitle) text += ` ${compactDisplayUrl(info.url)}`;
        text += ` [${info.keepOpen ? 'kept' : 'temporary'}${info.groupId >= 0 ? ', group #' + info.groupId : ''}]`;
        if (needsTitle) text += '\n' + (info.title || '(untitled)');
        if (inline && input.view !== 'title' && input.view !== 'none') {
          const viewOpts: ViewToolInput =
            input.view === 'interactive'
              ? { mode: 'snapshot', interactiveOnly: true, maxChars: input.maxChars }
              : { mode: input.view, maxChars: input.maxChars };
          const viewRes = await this.withTabOperation(info.tabId, () => this.engine.view(info.tabId, viewOpts));
          if (viewRes.text) text += `\n\n${viewRes.text}`;
        }

        return {
          text,
          tabId: info.tabId,
          data: info,
        };
      }

      case 'use': {
        const tabs = await this.call<ChromeTabInfo[]>('tabs.list');
        const match = findBestMatchingTab(tabs, {
          tabId: input.tabId,
          url: input.url,
          title: input.title,
          active: input.active,
        });

        if (!match) {
          if (input.openIfMissing && input.url) {
            return await this.handleTabs({
              ...input,
              action: 'open',
              task: input.task || 'Agent',
            }, scope);
          }
          const available = this.engine.formatTabList(tabs.slice(0, 15));
          throw new Error(
            `No open Chrome tab matched ${JSON.stringify({ url: input.url, title: input.title, active: input.active, tabId: input.tabId })}.\nPass openIfMissing: true to open it in a task tab group, or pick one of these open tabs:\n${available}`,
          );
        }

        const attached = await this.call<ChromeTabInfo>('tabs.attachUser', {
          clientId: client.clientId,
          tabId: match.tab.tabId,
          keepOpen: input.keepOpen,
          task: input.task,
          focus: input.focus ?? false,
        });

        if (input.keepOpen && attached.ownership === 'owned' && !attached.keepOpen) {
          throw Error('Keep was not confirmed. Reload the t3Browse extension before cleanup.');
        }
        client.currentTabId = attached.tabId;
        if (attached.ownership === 'owned') {
          client.ownedTabIds.add(attached.tabId);
          this.touchTab(attached.tabId, 'owned', attached.keepOpen, client.clientId);
        } else {
          client.borrowedTabIds.add(attached.tabId);
          this.touchTab(attached.tabId, 'borrowed', false, client.clientId);
        }

        const groupNote = attached.groupTitle ? ` (kept in your group "${attached.groupTitle}")` : ' (kept in place, not regrouped)';
        let text = `Attached to existing tab #${attached.tabId} [${match.reason}]${groupNote}: ${attached.title || '(untitled)'} — ${compactDisplayUrl(attached.url)}`;
        if (attached.ownership === 'owned') text += attached.keepOpen ? ' [kept]' : ' [temporary]';
        if (input.view && input.view !== 'none' && input.view !== 'title') {
          const viewOpts: ViewToolInput =
            input.view === 'interactive'
              ? { mode: 'snapshot', interactiveOnly: true, maxChars: input.maxChars }
              : { mode: input.view, maxChars: input.maxChars };
          const viewRes = await this.withTabOperation(attached.tabId, () => this.engine.view(attached.tabId, viewOpts));
          if (viewRes.text) text += `\n\n${viewRes.text}`;
        }

        return {
          text,
          tabId: attached.tabId,
          data: attached,
        };
      }

      case 'keep': {
        const task = input.task?.trim();
        const tabId = input.tabId ?? (task ? undefined : client.currentTabId);
        if (!task && tabId === undefined) throw Error('Specify a tab ID or task to keep');
        const res = await this.call<{ kept: number[] }>('tabs.keep', {
          clientId: client.clientId, task, tabIds: tabId === undefined ? undefined : [tabId],
        });
        for (const id of res.kept) this.touchTab(id, 'owned', true, client.clientId);
        return { text: `Kept #${res.kept.join(', #')} until explicitly closed.`, data: res };
      }

      case 'close': {
        const targetId = input.tabId ?? client.currentTabId;
        if (targetId === undefined) throw new Error('close requires tabId (no active tab selected)');
        const res = await this.call<{ closed: number[]; detached: number[]; failed?: number[]; missing?: number[] }>('tabs.close', {
          clientId: client.clientId,
          tabIds: [targetId],
        });
        if (res.failed?.length) throw new Error(`Chrome did not close tab #${targetId}. It remains tracked for retry.`);
        client.ownedTabIds.delete(targetId);
        client.borrowedTabIds.delete(targetId);
        if (client.currentTabId === targetId) client.currentTabId = undefined;
        this.tabTouchTimes.delete(targetId);

        if (res.missing?.length) return { text: `Tab #${targetId} is already gone.`, data: res };
        if (res.closed.length > 0) {
          return { text: `Closed agent tab #${res.closed.join(', #')}`, data: res };
        }
        return {
          text: `Detached from your existing tab #${res.detached.join(', #')} (left open untouched).`,
          data: res,
        };
      }

      case 'release': {
        const targetIds = input.tabId !== undefined
          ? [input.tabId]
          : client.currentTabId !== undefined
            ? [client.currentTabId]
            : Array.from(client.borrowedTabIds);
        if (targetIds.length === 0) return { text: 'No borrowed tabs to release.' };
        const res = await this.call<{ released: number[] }>('tabs.release', { clientId: client.clientId, tabIds: targetIds });
        for (const id of targetIds) {
          client.borrowedTabIds.delete(id);
          if (client.currentTabId === id) client.currentTabId = undefined;
          this.tabTouchTimes.delete(id);
        }
        return { text: `Released tab(s) #${res.released.join(', #')} (left open untouched).`, data: res };
      }

      case 'finish': {
        const task = input.task?.trim();
        const tabIds = input.tabId !== undefined ? [input.tabId]
          : task ? undefined : [...client.ownedTabIds, ...client.borrowedTabIds];
        const res = await this.call<{ closedOwned: number[]; detachedBorrowed: number[]; kept?: number[]; failed?: number[]; missing?: number[] }>('tabs.finishTask', {
          clientId: client.clientId,
          task,
          tabIds,
          keepTabIds: input.keepTabIds,
          includeKeepOpen: closeTask,
        });
        for (const id of res.kept ?? []) this.touchTab(id, 'owned', true, client.clientId);
        for (const id of [...res.closedOwned, ...(res.missing ?? [])]) {
          scope?.opened.delete(id);
          client.ownedTabIds.delete(id);
          this.tabTouchTimes.delete(id);
          if (client.currentTabId === id) client.currentTabId = undefined;
        }
        for (const id of res.detachedBorrowed) {
          client.borrowedTabIds.delete(id);
          this.tabTouchTimes.delete(id);
          if (client.currentTabId === id) client.currentTabId = undefined;
        }
        if (task && !tabIds && !res.failed?.length) client.tasks.delete(task);
        const parts: string[] = [];
        if (res.closedOwned.length > 0) parts.push(`closed #${res.closedOwned.join(', #')}`);
        if (res.kept?.length) parts.push(`kept #${res.kept.join(', #')}`);
        if (res.missing?.length) parts.push(`already gone #${res.missing.join(', #')}`);
        if (res.failed?.length) parts.push(`failed to close #${res.failed.join(', #')} (still tracked)`);
        if (res.detachedBorrowed.length > 0) parts.push(`released #${res.detachedBorrowed.join(', #')} (left open)`);
        return {
          text: parts.length ? `${res.failed?.length ? 'Incomplete cleanup' : 'Finished'}${task ? ` "${task}"` : ''}: ${parts.join('; ')}.` : 'Nothing open to clean up.',
          data: res,
        };
      }

      case 'group': {
        const task = input.task?.trim();
        if (!task) throw new Error('group action requires `task` (the current tab group title)');
        const res = await this.call<{ groupId: number; title: string; color: string; collapsed: boolean }>(
          'tabs.groupUpdate',
          {
            clientId: client.clientId,
            task,
            newTitle: input.newTitle,
            color: input.color,
            collapsed: input.collapsed,
          },
        );
        if (input.newTitle && input.newTitle.trim() && client.tasks.has(task)) {
          client.tasks.delete(task);
          client.tasks.add(input.newTitle.trim());
        }
        return {
          text: `Updated group "${res.title}" (color=${res.color}, collapsed=${res.collapsed})`,
          data: res,
        };
      }

      default:
        throw new Error(`Unknown tabs action: ${String(input.action)}`);
    }
  }

  private assertClientAccess(id: number, clientId: string): void {
    const tracked = this.tabTouchTimes.get(id);
    if (tracked && tracked.clientId !== clientId) throw Error(`Tab #${id} belongs to another task session`);
  }

  private resolveTabForClient(explicitTabId: number | undefined, client: ClientSession): number {
    const id = explicitTabId ?? client.currentTabId;
    if (id === undefined) {
      throw new Error(
        'No tab selected. Call `tabs({ action: "open", url, task: "..." })` to open a grouped agent tab, or `tabs({ action: "use", url: "..." })` / `tabs({ action: "use", active: true })` to hop into an existing tab.',
      );
    }
    this.assertClientAccess(id, client.clientId);
    client.currentTabId = id;
    return id;
  }

  public async handleView(input: ViewToolInput): Promise<ToolResult> {
    const client = this.getClient(input.clientId);
    if (input.mode === 'downloads') {
      return await this.engine.viewDownloads({ filter: input.filter, limit: input.limit });
    }
    const tabId = this.resolveTabForClient(input.tabId, client);
    return await this.withTabOperation(tabId, () => this.engine.view(tabId, input));
  }

  public async handleAct(input: ActToolInput): Promise<ToolResult> {
    const client = this.getClient(input.clientId);
    const tabId = this.resolveTabForClient(input.tabId, client);

    const steps: ActStep[] =
      Array.isArray(input.steps) && input.steps.length > 0
        ? input.steps
        : input.action
          ? [input as ActStep]
          : [];

    if (steps.length === 0) {
      throw new Error('Provide either `action` (single step) or `steps: [...]` (batch).');
    }

    const defaultReturnView = steps.every((s) => s.action === 'eval' || s.action === 'wait') ? 'none' : 'diff';
    return await this.withTabOperation(tabId, () => this.engine.act(tabId, steps, input.returnView ?? defaultReturnView));
  }

  public async handleRun(input: RunToolInput, signal?: AbortSignal): Promise<ToolResult> {
    const client = this.getClient(input.clientId);
    // A run can switch tabs and still be awaiting earlier page operations in parallel.
    const held = new Map<number, () => void>();
    const scope: RunScope = { clientId: client.clientId, opened: new Set(), tasks: new Set(), held, ended: false };
    this.running.add(scope);
    const cancel = () => {
      scope.ended = true;
      void this.cleanRun(scope);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const hold = (id: number) => {
      if (scope.ended) throw new Error('This run has ended.');
      this.assertClientAccess(id, client.clientId);
      if (!held.has(id)) held.set(id, this.beginOperation(id));
    };
    try {
      return await executeRunScript(
        input.code,
        {
          tabId: input.tabId,
          clientId: client.clientId,
          engine: this.engine,
          handleTabs: (t) => {
            if (scope.ended) throw Error('This run has ended.');
            return this.handleTabs(t, scope);
          },
          readReference: async (url, task, tabId) => {
            const result = await this.performTabs({
              action: 'visit', clientId: client.clientId, url, task, grouping: 'never',
            }, scope, { tabId });
            return result.data as ChromeTabInfo;
          },
          getCurrentTabId: () => client.currentTabId,
          holdTab: hold,
          setCurrentTabId: (id) => {
            hold(id);
            client.currentTabId = id;
          },
          tabStateStore: this.tabStateStore,
        },
        input.timeoutMs ?? 60_000,
      );
    } catch (error) {
      scope.ended = true;
      await this.cleanRun(scope);
      throw error;
    } finally {
      scope.ended = true;
      signal?.removeEventListener('abort', cancel);
      this.running.delete(scope);
      for (const end of held.values()) end();
    }
  }

  public async handleManage(input: ManageToolInput): Promise<ToolResult> {
    const client = this.getClient(input.clientId);
    if (input.action === 'status') {
      // Avoid false "NOT CONNECTED" right after cold daemon boot while Chrome's MV3 worker reconnects
      if (!this.isConnected() && this.statusWaitMs > 0) {
        const freshlyStarted = Date.now() - this.startedAt < 10_000;
        const waitMs = freshlyStarted ? this.statusWaitMs : Math.min(this.statusWaitMs, 1000);
        await this.waitForExtension(waitMs).catch(() => undefined);
      }
      const extStatus: ExtensionStatus = this.isConnected()
        ? await this.call<ExtensionStatus>('status').catch(() => ({
            connected: false,
            attachedTabIds: [],
            ownedTabIds: [],
            borrowedTabIds: [],
            taskGroups: [],
          }))
        : {
            connected: false,
            attachedTabIds: [],
            ownedTabIds: [],
            borrowedTabIds: [],
            taskGroups: [],
          };

      const lines = [
        `t3Browse daemon v${APP_VERSION} (${APP_BUILD_HASH}) on 127.0.0.1:${this.port}`,
        `Extension: ${extStatus.connected ? `connected (${extStatus.extensionId ?? this.extInfo.extensionId})` : 'NOT CONNECTED yet (calling `tabs` waits up to 35s for Chrome to wake; otherwise load dist/extension in chrome://extensions)'}`,
        `Mode: ${this.extInfo.capabilities?.debuggerConsent ? 'Quiet by default (debugger requires temporary popup permission)' : 'Debugger disabled (reload the updated Chrome extension)'}`,
        `Safety: ${extStatus.paused ? 'PAUSED (resume in Chrome toolbar popup or `t3browse resume`)' : 'active'} | protected domains: ${extStatus.protectedDomains?.length ?? 0}${extStatus.protectedDomains?.length ? ` (${extStatus.protectedDomains.slice(0, 5).join(', ')})` : ''}`,
        `Active tabs: ${extStatus.ownedTabIds.length} owned, ${extStatus.borrowedTabIds.length} borrowed, ${extStatus.attachedTabIds.length} debugger-attached`,
      ];
      if (extStatus.connected && !this.extInfo.capabilities?.scopedTabs) lines.push('Reload t3Browse in chrome://extensions for scoped tab management.');
      if (extStatus.taskGroups.length > 0) {
        lines.push(
          'Task groups: ' +
            extStatus.taskGroups.map((g) => `"${g.task}" (${g.tabIds.length})`).join(', '),
        );
      }
      return {
        text: lines.join('\n'),
        data: { daemonPort: this.port, daemonVersion: APP_VERSION, buildHash: APP_BUILD_HASH, extension: extStatus },
      };
    }

    const tabId = this.resolveTabForClient(input.tabId, client);
    return await this.withTabOperation(tabId, () => this.engine.manageTab(tabId, input));
  }

  // ── Human-Only Safety Controls (CLI & Popup only — NEVER exposed via MCP or run sandbox) ──

  public async handleSafetyStatus(): Promise<SafetyStateResponse> {
    return await this.call<SafetyStateResponse>('safety.get');
  }

  public async handleSafetyPause(paused: boolean): Promise<SafetyStateResponse> {
    return await this.call<SafetyStateResponse>('safety.setPaused', { paused: Boolean(paused) });
  }

  public async handleSafetyProtect(
    op: 'add' | 'remove' | 'preset',
    domain?: string,
  ): Promise<SafetyStateResponse> {
    if (op === 'preset') {
      return await this.call<SafetyStateResponse>('safety.applyPresets');
    }
    if (op === 'add') {
      if (!domain?.trim()) throw new Error('Domain is required (e.g. chase.com)');
      return await this.call<SafetyStateResponse>('safety.addProtected', { domain: domain.trim() });
    }
    if (op === 'remove') {
      if (!domain?.trim()) throw new Error('Domain is required');
      return await this.call<SafetyStateResponse>('safety.removeProtected', { domain: domain.trim() });
    }
    throw new Error(`Unsupported protect operation: ${String(op)}`);
  }

  // ── Localhost HTTP Router ────────────────────────────────────────────────

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    // Reject browser cross-site requests to the HTTP API
    if (req.headers.origin) {
      this.sendJson(res, 403, { error: 'Browser cross-origin requests are rejected' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      this.sendJson(res, 200, {
        ok: true,
        version: APP_VERSION,
        buildHash: APP_BUILD_HASH,
        pid: process.pid,
        port: this.port,
        extensionConnected: this.isConnected(),
      });
      return;
    }

    // All non-health endpoints require Bearer token
    const auth = String(req.headers.authorization ?? '');
    const provided = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!timingSafeEqualStr(provided, this.token)) {
      this.sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }

    try {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};

      if (req.method === 'POST' && url.pathname === '/tool/tabs') {
        const t0 = Date.now();
        const input = body as unknown as TabsToolInput;
        const out = await this.handleTabs(input);
        if (input.action !== 'list') {
          this.reportActivity(`tabs ${input.action}${input.task ? ` "${input.task}"` : ''}`, t0);
        }
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tool/view') {
        const t0 = Date.now();
        const input = body as unknown as ViewToolInput;
        const out = await this.handleView(input);
        this.reportActivity(`view ${input.mode ?? 'snapshot'}${input.section ? ` (${input.section})` : ''}`, t0);
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tool/act') {
        const t0 = Date.now();
        const input = body as unknown as ActToolInput;
        const out = await this.handleAct(input);
        const firstAct = input.steps?.[0]?.action ?? input.action ?? 'step';
        const countNote = input.steps && input.steps.length > 1 ? ` ×${input.steps.length}` : '';
        this.reportActivity(`act ${firstAct}${countNote}`, t0);
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tool/run') {
        const t0 = Date.now();
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const out = await this.handleRun(body as unknown as RunToolInput, controller.signal);
        this.reportActivity('run script', t0);
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tool/manage') {
        const t0 = Date.now();
        const input = body as unknown as ManageToolInput;
        const out = await this.handleManage(input);
        if (input.action !== 'status') {
          this.reportActivity(`manage ${input.action}`, t0);
        }
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/safety/status') {
        const out = await this.handleSafetyStatus();
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/safety/pause') {
        const paused = Boolean((body as Record<string, unknown>).paused);
        const out = await this.handleSafetyPause(paused);
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/safety/protect') {
        const op = String((body as Record<string, unknown>).op ?? 'add') as 'add' | 'remove' | 'preset';
        const domain =
          typeof (body as Record<string, unknown>).domain === 'string'
            ? String((body as Record<string, unknown>).domain)
            : undefined;
        const out = await this.handleSafetyProtect(op, domain);
        this.sendJson(res, 200, out);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/client/disconnect') {
        const clientId = String((body as Record<string, unknown>).clientId ?? '');
        if (clientId) this.handleClientDisconnect(clientId);
        this.sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        this.sendJson(res, 200, { ok: true });
        setTimeout(() => void this.stop(), 50);
        return;
      }

      this.sendJson(res, 404, { error: `Unknown endpoint: ${url.pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 500, { error: message });
    }
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const json = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
    });
    res.end(json);
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 20 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}
