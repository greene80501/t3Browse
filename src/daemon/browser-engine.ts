import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActStep,
  ChromeTabInfo,
  ManageToolInput,
  ToolResult,
  ViewToolInput,
} from '../shared/protocol.js';
import { compactDisplayUrl, isRestrictedChromeUrl, normalizeNavigateUrl } from '../shared/url-match.js';
import {
  buildCleanHtmlExpression,
  buildExtractLinksExpression,
  buildExtractMarkdownExpression,
  buildExtractTablesExpression,
  buildExtractTextExpression,
  buildFillExpression,
  buildOutlineExpression,
  buildResolveTargetExpression,
  buildSelectExpression,
  buildSnapshotExpression,
  computeSnapshotDiff,
  type ResolvedElementInfo,
  type SnapshotOptions,
  type SnapshotPayload,
} from './snapshot-script.js';

export interface ExtensionBridge {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  isConnected(): boolean;
}

export interface ConsoleEntry {
  ts: number;
  level: string;
  text: string;
  url?: string;
  line?: number;
}

export interface NetworkEntry {
  requestId: string;
  ts: number;
  method: string;
  url: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  durationMs?: number;
  failed?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

interface PendingDialog {
  type: string;
  message: string;
  defaultPrompt?: string;
  ts: number;
}

interface PreArmedDialogHandler {
  accept: boolean;
  promptText?: string;
  handled?: PendingDialog;
}

interface TabRuntime {
  isolatedWorldId?: number;
  lastSnapshot?: string;
  lastSnapshotAt?: number;
  lastSnapshotOptions?: SnapshotOptions;
  consoleEnabled: boolean;
  networkEnabled: boolean;
  pageEnabled: boolean;
  focusEmulated: boolean;
  consoleEntries: ConsoleEntry[];
  networkEntries: Map<string, NetworkEntry>;
  networkOrder: string[];
  inFlightRequests: Set<string>;
  pendingDialog?: PendingDialog;
  preArmedDialog?: PreArmedDialogHandler;
  dialogListeners: Array<(d: PendingDialog) => void>;
  interceptedDragData?: Record<string, unknown>;
  emulated: boolean;
}

const SENSITIVE_HEADER_RE = /(authorization|cookie|token|secret|api[-_]?key|passwd|password|session[-_]?id)/i;
const MAX_LOG_ITEMS = 250;

const SPECIAL_KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
};

function redactHeaders(headers?: Record<string, unknown>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? '[REDACTED]' : String(v);
  }
  return out;
}

function modifierBitmask(mods?: string[]): number {
  let mask = 0;
  for (const m of mods ?? []) {
    const low = m.toLowerCase();
    if (low === 'alt') mask |= 1;
    else if (low === 'control' || low === 'ctrl') mask |= 2;
    else if (low === 'meta' || low === 'cmd' || low === 'command') mask |= 4;
    else if (low === 'shift') mask |= 8;
  }
  return mask;
}

function parseKeyChord(chord: string, extraMods?: string[]): {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  modifiers: number;
} {
  const parts = chord.split('+').map((p) => p.trim()).filter(Boolean);
  const mods: string[] = [...(extraMods ?? [])];
  let mainKey = parts[parts.length - 1] ?? chord;
  for (let i = 0; i < parts.length - 1; i++) {
    mods.push(parts[i]!);
  }

  const lower = mainKey.toLowerCase();
  const special = SPECIAL_KEYS[lower];
  if (special) {
    return { ...special, modifiers: modifierBitmask(mods) };
  }

  if (/^f([1-9]|1[0-2])$/i.test(mainKey)) {
    const n = Number.parseInt(mainKey.slice(1), 10);
    return {
      key: mainKey.toUpperCase(),
      code: mainKey.toUpperCase(),
      keyCode: 111 + n,
      modifiers: modifierBitmask(mods),
    };
  }

  if (mainKey.length === 1) {
    const ch = mainKey;
    const upper = ch.toUpperCase();
    const isLetter = /^[a-z]$/i.test(ch);
    const isDigit = /^[0-9]$/.test(ch);
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : '';
    const keyCode = upper.charCodeAt(0);
    const hasCmdMod = mods.some((m) => /^(ctrl|control|meta|cmd|command|alt)$/i.test(m));
    return {
      key: ch,
      code,
      keyCode,
      text: hasCmdMod ? undefined : ch,
      modifiers: modifierBitmask(mods),
    };
  }

  return { key: mainKey, code: mainKey, keyCode: 0, modifiers: modifierBitmask(mods) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class BrowserEngine {
  private readonly tabRuntimes = new Map<number, TabRuntime>();
  private readonly tabLocks = new Map<number, Promise<void>>();

  constructor(private readonly bridge: ExtensionBridge) {}

  private getRuntime(tabId: number): TabRuntime {
    let rt = this.tabRuntimes.get(tabId);
    if (!rt) {
      rt = {
        consoleEnabled: false,
        networkEnabled: false,
        pageEnabled: false,
        focusEmulated: false,
        consoleEntries: [],
        networkEntries: new Map(),
        networkOrder: [],
        inFlightRequests: new Set(),
        dialogListeners: [],
        emulated: false,
      };
      this.tabRuntimes.set(tabId, rt);
    }
    return rt;
  }

  public clearTabState(tabId: number): void {
    this.tabRuntimes.delete(tabId);
  }

  public onTabDetached(tabId: number): void {
    const rt = this.tabRuntimes.get(tabId);
    if (rt) {
      rt.isolatedWorldId = undefined;
      rt.pageEnabled = false;
      rt.focusEmulated = false;
      rt.consoleEnabled = false;
      rt.networkEnabled = false;
    }
  }

  public onCdpEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    const rt = this.getRuntime(tabId);

    if (method === 'Page.frameNavigated') {
      const frame = params.frame as { parentId?: string } | undefined;
      if (!frame?.parentId) {
        rt.isolatedWorldId = undefined;
      }
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      const dlg: PendingDialog = {
        type: String(params.type ?? 'alert'),
        message: String(params.message ?? ''),
        defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined,
        ts: Date.now(),
      };
      if (rt.preArmedDialog) {
        const armed = rt.preArmedDialog;
        armed.handled = dlg;
        rt.preArmedDialog = undefined;
        void this.cdp(tabId, 'Page.handleJavaScriptDialog', {
          accept: armed.accept,
          promptText: armed.promptText,
        }).catch(() => undefined);
      } else {
        rt.pendingDialog = dlg;
      }
      const listeners = rt.dialogListeners.splice(0);
      for (const fn of listeners) fn(dlg);
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      rt.pendingDialog = undefined;
      return;
    }

    if (method === 'Input.dragIntercepted') {
      rt.interceptedDragData = (params.data as Record<string, unknown> | undefined) ?? { items: [], dragOperationsMask: 1 };
      return;
    }

    if (method === 'Log.entryAdded') {
      const entry = params.entry as Record<string, unknown> | undefined;
      if (entry) {
        rt.consoleEntries.push({
          ts: Date.now(),
          level: String(entry.level ?? 'info'),
          text: String(entry.text ?? ''),
          url: typeof entry.url === 'string' ? entry.url : undefined,
          line: typeof entry.lineNumber === 'number' ? entry.lineNumber : undefined,
        });
        if (rt.consoleEntries.length > MAX_LOG_ITEMS) rt.consoleEntries.shift();
      }
      return;
    }

    if (method === 'Runtime.consoleAPICalled') {
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map((a: Record<string, unknown>) => {
          if (a.value !== undefined) return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
          return String(a.description ?? a.type ?? '');
        })
        .join(' ');
      rt.consoleEntries.push({
        ts: Date.now(),
        level: String(params.type ?? 'log'),
        text,
      });
      if (rt.consoleEntries.length > MAX_LOG_ITEMS) rt.consoleEntries.shift();
      return;
    }

    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails as Record<string, unknown> | undefined;
      const ex = details?.exception as Record<string, unknown> | undefined;
      rt.consoleEntries.push({
        ts: Date.now(),
        level: 'error',
        text: String(ex?.description ?? details?.text ?? 'Uncaught exception'),
        url: typeof details?.url === 'string' ? details.url : undefined,
        line: typeof details?.lineNumber === 'number' ? details.lineNumber : undefined,
      });
      if (rt.consoleEntries.length > MAX_LOG_ITEMS) rt.consoleEntries.shift();
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const requestId = String(params.requestId ?? '');
      const req = params.request as Record<string, unknown> | undefined;
      if (!requestId || !req) return;
      const entry: NetworkEntry = {
        requestId,
        ts: Date.now(),
        method: String(req.method ?? 'GET'),
        url: String(req.url ?? ''),
        resourceType: typeof params.type === 'string' ? params.type : undefined,
        requestHeaders: redactHeaders(req.headers as Record<string, unknown> | undefined),
      };
      if (!rt.networkEntries.has(requestId)) {
        rt.networkOrder.push(requestId);
        while (rt.networkOrder.length > MAX_LOG_ITEMS) {
          const oldest = rt.networkOrder.shift()!;
          rt.networkEntries.delete(oldest);
        }
      }
      rt.networkEntries.set(requestId, entry);
      rt.inFlightRequests.add(requestId);
      return;
    }

    if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId ?? '');
      const resp = params.response as Record<string, unknown> | undefined;
      const existing = rt.networkEntries.get(requestId);
      if (existing && resp) {
        existing.status = typeof resp.status === 'number' ? resp.status : undefined;
        existing.statusText = typeof resp.statusText === 'string' ? resp.statusText : undefined;
        existing.mimeType = typeof resp.mimeType === 'string' ? resp.mimeType : undefined;
        existing.responseHeaders = redactHeaders(resp.headers as Record<string, unknown> | undefined);
        existing.durationMs = Date.now() - existing.ts;
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = String(params.requestId ?? '');
      rt.inFlightRequests.delete(requestId);
      const existing = rt.networkEntries.get(requestId);
      if (existing) existing.durationMs = Date.now() - existing.ts;
      return;
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId ?? '');
      rt.inFlightRequests.delete(requestId);
      const existing = rt.networkEntries.get(requestId);
      if (existing) {
        existing.failed = String(params.errorText ?? 'failed');
        existing.durationMs = Date.now() - existing.ts;
      }
    }
  }

  public async withTabLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.tabLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.tabLocks.set(tabId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tabLocks.get(tabId) === chained) {
        this.tabLocks.delete(tabId);
      }
    }
  }

  public async cdp<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    return await this.bridge.call<T>('debugger.send', { tabId, method, params });
  }

  private async ensurePageDomain(tabId: number): Promise<void> {
    const rt = this.getRuntime(tabId);
    if (!rt.pageEnabled) {
      await this.cdp(tabId, 'Page.enable');
      rt.pageEnabled = true;
    }
    if (!rt.focusEmulated) {
      // Allows background tabs and unfocused Chrome windows to handle clicks/focus/keyboard cleanly
      await this.cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
      rt.focusEmulated = true;
    }
  }

  private async ensureIsolatedWorld(tabId: number): Promise<number> {
    const rt = this.getRuntime(tabId);
    if (rt.isolatedWorldId !== undefined) return rt.isolatedWorldId;

    const frameTree = await this.cdp<{ frameTree: { frame: { id: string } } }>(tabId, 'Page.getFrameTree');
    const frameId = frameTree.frameTree.frame.id;
    const created = await this.cdp<{ executionContextId: number }>(tabId, 'Page.createIsolatedWorld', {
      frameId,
      worldName: '__t3b_iso',
      grantUniveralAccess: true,
    });
    rt.isolatedWorldId = created.executionContextId;
    return created.executionContextId;
  }

  public async evalInTab<T = unknown>(
    tabId: number,
    expression: string,
    opts?: { mainWorld?: boolean; awaitPromise?: boolean },
  ): Promise<T> {
    const run = async (retry: boolean): Promise<T> => {
      const params: Record<string, unknown> = {
        expression,
        returnByValue: true,
        awaitPromise: opts?.awaitPromise ?? true,
      };
      if (!opts?.mainWorld) {
        params.contextId = await this.ensureIsolatedWorld(tabId);
      }
      try {
        const res = await this.cdp<{
          result?: { value?: T; description?: string; type?: string };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(tabId, 'Runtime.evaluate', params);

        if (res.exceptionDetails) {
          const msg = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Evaluation error';
          throw new Error(msg);
        }
        return res.result?.value as T;
      } catch (err) {
        if (retry && !opts?.mainWorld) {
          this.getRuntime(tabId).isolatedWorldId = undefined;
          return run(false);
        }
        throw err;
      }
    };
    return run(true);
  }

  public async waitForLoadState(
    tabId: number,
    state: 'domcontentloaded' | 'load' | 'networkidle' = 'domcontentloaded',
    timeoutMs = 15_000,
    avoidBlank = false,
  ): Promise<void> {
    await this.ensurePageDomain(tabId).catch(() => undefined);
    const rt = this.getRuntime(tabId);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (rt.pendingDialog) return;
      try {
        const info = await this.evalInTab<{ ready: string; href: string }>(
          tabId,
          '({ ready: document.readyState, href: location.href })',
        );
        const ready = info?.ready;
        if (avoidBlank && info?.href === 'about:blank') {
          await sleep(100);
          continue;
        }
        if (state === 'domcontentloaded' && (ready === 'interactive' || ready === 'complete')) {
          return;
        }
        if (state === 'load' && ready === 'complete') {
          return;
        }
        if (state === 'networkidle' && ready === 'complete') {
          if (!rt.networkEnabled || rt.inFlightRequests.size === 0) {
            await sleep(400);
            if (!rt.networkEnabled || rt.inFlightRequests.size === 0) return;
          }
        }
      } catch {
        // Page might be mid-navigation
      }
      await sleep(120);
    }
  }

  // ── View Operations ────────────────────────────────────────────────────

  public async view(tabId: number, input: ViewToolInput): Promise<ToolResult> {
    return this.withTabLock(tabId, async () => {
      const mode = input.mode ?? 'snapshot';
      const rt = this.getRuntime(tabId);

      if (mode === 'snapshot' || mode === 'diff') {
        if (rt.pendingDialog) {
          return {
            text: `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
            tabId,
            data: { pendingDialog: rt.pendingDialog },
          };
        }
        const prevOpts = mode === 'diff' ? rt.lastSnapshotOptions : undefined;
        const effectiveOpts: SnapshotOptions = {
          selector: input.selector ?? prevOpts?.selector,
          section: input.section ?? prevOpts?.section,
          find: input.find ?? prevOpts?.find,
          scope: input.scope ?? prevOpts?.scope,
          interactiveOnly: input.interactiveOnly ?? prevOpts?.interactiveOnly,
          maxChars: input.maxChars ?? prevOpts?.maxChars,
        };
        const snap = await this.evalInTab<SnapshotPayload>(
          tabId,
          buildSnapshotExpression(effectiveOpts),
        );
        const prev = rt.lastSnapshot;
        rt.lastSnapshot = snap.text;
        rt.lastSnapshotAt = Date.now();
        rt.lastSnapshotOptions = effectiveOpts;

        if (mode === 'diff') {
          const diffed = computeSnapshotDiff(prev, snap.text);
          return { text: diffed.text, tabId, data: { ...snap, isDiff: diffed.isDiff } };
        }
        return { text: snap.text, tabId, data: snap };
      }

      if (mode === 'outline') {
        if (rt.pendingDialog) {
          return {
            text: `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
            tabId,
            data: { pendingDialog: rt.pendingDialog },
          };
        }
        const res = await this.evalInTab<{ url: string; title: string; sectionCount: number; text: string }>(
          tabId,
          buildOutlineExpression(),
        );
        return { text: res?.text ?? '', tabId, data: res };
      }

      if (mode === 'find') {
        if (rt.pendingDialog) {
          return {
            text: `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
            tabId,
            data: { pendingDialog: rt.pendingDialog },
          };
        }
        const needle = input.find ?? input.filter;
        if (!needle) throw new Error('view mode:"find" requires `find` (keyword or phrase to locate)');
        const snap = await this.evalInTab<SnapshotPayload>(
          tabId,
          buildSnapshotExpression({
            selector: input.selector,
            section: input.section,
            find: needle,
            scope: input.scope ?? 'full',
            interactiveOnly: input.interactiveOnly,
            maxChars: input.maxChars ?? 6000,
          }),
        );
        return { text: snap.text, tabId, data: snap };
      }

      if (mode === 'text') {
        const res = await this.evalInTab<{ ok: boolean; error?: string; text?: string; url?: string; title?: string }>(
          tabId,
          buildExtractTextExpression({
            selector: input.selector,
            section: input.section,
            find: input.find ?? input.filter,
            maxChars: input.maxChars,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract page text');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'markdown') {
        const res = await this.evalInTab<{ ok: boolean; error?: string; text?: string; url?: string; title?: string }>(
          tabId,
          buildExtractMarkdownExpression({
            selector: input.selector,
            section: input.section,
            maxChars: input.maxChars,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract markdown');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'html') {
        const res = await this.evalInTab<{ ok: boolean; error?: string; text?: string }>(
          tabId,
          buildCleanHtmlExpression({
            selector: input.selector,
            section: input.section,
            rawHtml: input.rawHtml,
            maxChars: input.maxChars,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract HTML');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'tables') {
        const res = await this.evalInTab<{ ok: boolean; error?: string; text?: string }>(
          tabId,
          buildExtractTablesExpression({
            selector: input.selector,
            section: input.section,
            limit: input.limit,
            maxChars: input.maxChars,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract tables');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'links') {
        const res = await this.evalInTab<{ ok: boolean; error?: string; text?: string }>(
          tabId,
          buildExtractLinksExpression({
            selector: input.selector,
            section: input.section,
            find: input.find ?? input.filter,
            limit: input.limit,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract links');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'screenshot') {
        return await this.captureScreenshot(tabId, input);
      }

      if (mode === 'pdf') {
        const pdf = await this.cdp<{ data: string }>(tabId, 'Page.printToPDF', {
          printBackground: true,
        });
        const outPath = input.savePath
          ? path.resolve(input.savePath)
          : path.join(os.tmpdir(), `t3browse-${tabId}-${Date.now()}.pdf`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const buf = Buffer.from(pdf.data, 'base64');
        fs.writeFileSync(outPath, buf);
        return {
          text: `Saved PDF (${Math.round(buf.length / 1024)} KB) to ${outPath}`,
          tabId,
          data: { path: outPath, bytes: buf.length },
        };
      }

      if (mode === 'console') {
        if (!rt.consoleEnabled) {
          await this.cdp(tabId, 'Log.enable').catch(() => undefined);
          await this.cdp(tabId, 'Runtime.enable').catch(() => undefined);
          rt.consoleEnabled = true;
        }
        const level = input.level ?? 'all';
        const filter = input.filter?.toLowerCase();
        const limit = input.limit ?? 50;
        let items = rt.consoleEntries;
        if (level !== 'all') items = items.filter((e) => e.level === level);
        if (filter) items = items.filter((e) => e.text.toLowerCase().includes(filter));
        const sliced = items.slice(-limit);
        if (input.clear) rt.consoleEntries = [];
        if (sliced.length === 0) {
          return { text: '(no console messages captured; console capture is now active)', tabId, data: [] };
        }
        const lines = sliced.map((e) => `[${e.level}] ${e.text}${e.url ? ` (${e.url}:${e.line ?? 0})` : ''}`);
        return { text: lines.join('\n'), tabId, data: sliced };
      }

      if (mode === 'network') {
        if (!rt.networkEnabled) {
          await this.cdp(tabId, 'Network.enable').catch(() => undefined);
          rt.networkEnabled = true;
        }
        const filter = input.filter?.toLowerCase();
        const limit = input.limit ?? 40;
        let items = rt.networkOrder
          .map((id) => rt.networkEntries.get(id)!)
          .filter(Boolean);
        if (filter) items = items.filter((e) => e.url.toLowerCase().includes(filter) || e.method.toLowerCase().includes(filter));
        const sliced = items.slice(-limit);
        if (input.clear) {
          rt.networkEntries.clear();
          rt.networkOrder = [];
        }
        if (sliced.length === 0) {
          return { text: '(no network requests captured; network capture is now active)', tabId, data: [] };
        }
        const lines: string[] = [];
        for (const e of sliced) {
          let line = `${e.method} ${e.status ?? (e.failed ? `ERR:${e.failed}` : 'pending')} ${e.resourceType ?? ''} ${e.durationMs ?? '-'}ms ${e.url}`;
          const isApiPayload =
            e.resourceType === 'Fetch' ||
            e.resourceType === 'XHR' ||
            /json|xml|urlencoded/i.test(e.mimeType ?? '');
          if (
            input.includeBodies &&
            e.status !== undefined &&
            !e.failed &&
            isApiPayload &&
            !/javascript|ecmascript|css/i.test(e.mimeType ?? '')
          ) {
            try {
              const bodyRes = await this.cdp<{ body?: string; base64Encoded?: boolean }>(
                tabId,
                'Network.getResponseBody',
                { requestId: e.requestId },
              );
              if (bodyRes.body && !bodyRes.base64Encoded) {
                const redacted = bodyRes.body
                  .replace(
                    /("(?:[a-z0-9_]*(?:token|secret|password|passwd|api_?key|master_key|private_key|jwt)|key)"\s*:\s*")([^"]+)(")/gi,
                    '$1[REDACTED]$3',
                  )
                  .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
                  .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,})/g, '[REDACTED]');
                const snippet = redacted.length > 1500 ? redacted.slice(0, 1500) + '…' : redacted;
                line += `\n  body: ${snippet}`;
              }
            } catch {
              // body may already be evicted by Chrome
            }
          }
          lines.push(line);
        }
        return { text: lines.join('\n'), tabId, data: sliced };
      }

      throw new Error(`Unsupported view mode: ${String(mode)}`);
    });
  }

  private async captureScreenshot(tabId: number, input: ViewToolInput): Promise<ToolResult> {
    const format = input.format ?? 'jpeg';
    const quality = format === 'png' ? undefined : Math.max(10, Math.min(input.quality ?? 80, 100));
    const maxDim = input.maxDim ?? 1280;

    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

    if (input.ref || input.selector || input.section) {
      const target = await this.evalInTab<ResolvedElementInfo>(
        tabId,
        buildResolveTargetExpression({
          ref: input.ref,
          selector: input.selector,
          section: input.section,
        }),
      );
      if (!target?.ok) throw new Error(target?.error ?? 'Target element not found for screenshot');
      const box = {
        x: Math.max(0, target.docX ?? 0),
        y: Math.max(0, target.docY ?? 0),
        width: Math.max(1, target.width),
        height: Math.max(1, target.height),
      };
      const scale = Math.min(1, maxDim / Math.max(box.width, box.height, 1));
      clip = { ...box, scale };
    } else if (input.fullPage) {
      const metrics = await this.cdp<{ contentSize: { width: number; height: number } }>(
        tabId,
        'Page.getLayoutMetrics',
      );
      const w = Math.max(1, metrics.contentSize.width);
      const h = Math.max(1, Math.min(metrics.contentSize.height, 12000));
      const scale = Math.min(1, maxDim / Math.max(w, 1));
      clip = { x: 0, y: 0, width: w, height: h, scale };
    } else {
      // Viewport capture scaled down to vision-optimal maxDim to save vision tokens
      const vp = await this.evalInTab<{ w: number; h: number; sx: number; sy: number }>(
        tabId,
        '({ w: window.innerWidth, h: window.innerHeight, sx: window.scrollX, sy: window.scrollY })',
      );
      if (vp && (vp.w > maxDim || vp.h > maxDim)) {
        const scale = maxDim / Math.max(vp.w, vp.h);
        clip = { x: vp.sx, y: vp.sy, width: vp.w, height: vp.h, scale };
      }
    }

    const params: Record<string, unknown> = {
      format,
      optimizeForSpeed: true,
    };
    if (quality !== undefined) params.quality = quality;
    if (clip) params.clip = clip;
    if (input.fullPage) params.captureBeyondViewport = true;

    const shot = await this.cdp<{ data: string }>(tabId, 'Page.captureScreenshot', params);
    const mimeType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';

    let savedNote = '';
    if (input.savePath) {
      const outPath = path.resolve(input.savePath);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      savedNote = ` (saved to ${outPath})`;
    }

    const kb = Math.round((shot.data.length * 3) / 4 / 1024);
    return {
      text: `Captured ${format.toUpperCase()} screenshot (~${kb} KB)${savedNote}`,
      tabId,
      image: { mimeType, base64: shot.data },
    };
  }

  // ── Action Execution (Single or Batched) ───────────────────────────────

  public async act(
    tabId: number,
    steps: ActStep[],
    returnView: 'none' | 'diff' | 'snapshot' | 'text' | 'screenshot' = 'diff',
  ): Promise<ToolResult> {
    if (steps.length === 0) {
      throw new Error('No action steps provided.');
    }

    const stepOutputs: string[] = [];

    await this.withTabLock(tabId, async () => {
      await this.ensurePageDomain(tabId);
      const rt = this.getRuntime(tabId);
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!;
        const nextStep = steps[i + 1];
        // Pre-arm dialog handler if the immediately following step is `dialog`, preventing click deadlock!
        if (step.action !== 'dialog' && nextStep?.action === 'dialog') {
          rt.preArmedDialog = {
            accept: nextStep.accept !== false,
            promptText: nextStep.promptText,
          };
        }
        const summary = await this.runSingleStep(tabId, step);
        stepOutputs.push(summary);

        if (nextStep?.action === 'dialog' && rt.preArmedDialog === undefined) {
          // Pre-armed handler already fired and handled the dialog during `step`!
          stepOutputs.push(`dialog ${nextStep.accept !== false ? 'accepted' : 'dismissed'} (handled inline)`);
          i++;
          continue;
        }
        rt.preArmedDialog = undefined;

        if (rt.pendingDialog && nextStep?.action !== 'dialog') {
          stepOutputs.push(
            `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
          );
          break;
        }
      }
    });

    const summaryHeader = stepOutputs.join('\n');
    const rtAfter = this.getRuntime(tabId);

    if (returnView === 'none' || rtAfter.pendingDialog) {
      return { text: summaryHeader, tabId };
    }

    // Small settle delay after actions so SPAs/navigations flush DOM updates
    await sleep(120);

    if (returnView === 'screenshot') {
      const shot = await this.view(tabId, { mode: 'screenshot' });
      return { text: `${summaryHeader}\n${shot.text}`, tabId, image: shot.image };
    }

    if (returnView === 'text') {
      const txt = await this.view(tabId, { mode: 'text' });
      return { text: `${summaryHeader}\n\n${txt.text}`, tabId };
    }

    const rt = this.getRuntime(tabId);
    const effectiveMode = returnView === 'diff' && !rt.lastSnapshot ? 'snapshot' : returnView;
    const snap = await this.view(tabId, { mode: effectiveMode });
    return { text: `${summaryHeader}\n\n${snap.text}`, tabId, data: snap.data };
  }

  private async resolvePoint(
    tabId: number,
    step: ActStep,
    checkOcclusion = false,
    allowTextAsTarget = true,
  ): Promise<{ x: number; y: number; info?: ResolvedElementInfo }> {
    if (typeof step.x === 'number' && typeof step.y === 'number') {
      return { x: Math.round(step.x), y: Math.round(step.y) };
    }
    const info = await this.evalInTab<ResolvedElementInfo>(
      tabId,
      buildResolveTargetExpression({
        ref: step.ref,
        selector: step.selector,
        label: step.label,
        text: allowTextAsTarget ? step.text : undefined,
        role: step.role,
        forInput: !allowTextAsTarget,
        checkOcclusion,
      }),
    );
    if (!info?.ok) {
      throw new Error(info?.error ?? 'Failed to locate target element');
    }
    return { x: info.x, y: info.y, info };
  }

  private async dispatchMouseClick(
    tabId: number,
    x: number,
    y: number,
    button: 'left' | 'right' | 'middle' = 'left',
    clickCount = 1,
    modifiers = 0,
  ): Promise<void> {
    const rt = this.getRuntime(tabId);
    const buttonBit = button === 'right' ? 2 : button === 'middle' ? 4 : 1;
    await this.cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
      force: 0,
      pointerType: 'mouse',
      modifiers,
    });
    for (let c = 1; c <= clickCount; c++) {
      await this.cdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: buttonBit,
        clickCount: c,
        force: 0.5,
        pointerType: 'mouse',
        modifiers,
      });
      // Race mouseReleased against a synchronous alert/confirm/prompt so clicks never deadlock!
      const releasePromise = this.cdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        buttons: 0,
        clickCount: c,
        force: 0,
        pointerType: 'mouse',
        modifiers,
      });
      let dialogListener: ((d: PendingDialog) => void) | undefined;
      const dialogOpened = new Promise<void>((resolve) => {
        dialogListener = () => resolve();
        rt.dialogListeners.push(dialogListener);
      });
      await Promise.race([releasePromise, dialogOpened]);
      if (dialogListener) {
        const idx = rt.dialogListeners.indexOf(dialogListener);
        if (idx !== -1) rt.dialogListeners.splice(idx, 1);
      }
      if (rt.pendingDialog) {
        releasePromise.catch(() => undefined);
        return;
      }
    }
  }

  private async runSingleStep(tabId: number, step: ActStep): Promise<string> {
    const rt = this.getRuntime(tabId);

    switch (step.action) {
      case 'goto': {
        if (!step.url) throw new Error('goto requires url');
        const url = normalizeNavigateUrl(step.url);
        if (isRestrictedChromeUrl(url)) {
          throw new Error(`Cannot navigate agent tab to restricted Chrome internal page (${url}).`);
        }
        rt.isolatedWorldId = undefined;
        await this.cdp(tabId, 'Page.navigate', { url });
        await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 20_000);
        return `goto ${url}`;
      }

      case 'back': {
        const hist = await this.cdp<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>(
          tabId,
          'Page.getNavigationHistory',
        );
        const prev = hist.entries[hist.currentIndex - 1];
        if (!prev) return 'back (already at start of history)';
        rt.isolatedWorldId = undefined;
        await this.cdp(tabId, 'Page.navigateToHistoryEntry', { entryId: prev.id });
        await this.waitForLoadState(tabId, 'domcontentloaded', step.timeoutMs ?? 15_000);
        return `back -> ${prev.url}`;
      }

      case 'forward': {
        const hist = await this.cdp<{ currentIndex: number; entries: Array<{ id: number; url: string }> }>(
          tabId,
          'Page.getNavigationHistory',
        );
        const next = hist.entries[hist.currentIndex + 1];
        if (!next) return 'forward (already at end of history)';
        rt.isolatedWorldId = undefined;
        await this.cdp(tabId, 'Page.navigateToHistoryEntry', { entryId: next.id });
        await this.waitForLoadState(tabId, 'domcontentloaded', step.timeoutMs ?? 15_000);
        return `forward -> ${next.url}`;
      }

      case 'reload': {
        rt.isolatedWorldId = undefined;
        await this.cdp(tabId, 'Page.reload', { ignoreCache: false });
        await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 15_000);
        return 'reload';
      }

      case 'click':
      case 'dblclick':
      case 'rightclick': {
        const { x, y, info } = await this.resolvePoint(tabId, step, true, true);
        const button = step.action === 'rightclick' ? 'right' : 'left';
        const clickCount = step.action === 'dblclick' ? 2 : 1;
        await this.dispatchMouseClick(tabId, x, y, button, clickCount, modifierBitmask(step.modifiers));
        const warn = info?.occludedBy ? ` (note: overlapped by ${info.occludedBy})` : '';
        const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`;
        return `${step.action} ${targetDesc}${warn}`;
      }

      case 'hover': {
        const { x, y } = await this.resolvePoint(tabId, step, false, true);
        await this.cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`;
        return `hover ${targetDesc}`;
      }

      case 'fill': {
        const val = step.value ?? step.text ?? '';
        const res = await this.evalInTab<{
          ok: boolean;
          error?: string;
          needsInsertText?: boolean;
          clearSelected?: boolean;
        }>(
          tabId,
          buildFillExpression({
            ref: step.ref,
            selector: step.selector,
            label: step.label,
            role: step.role,
            value: val,
            clear: step.clear,
          }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to fill element');
        if (res.needsInsertText) {
          if (res.clearSelected) {
            await this.pressKey(tabId, 'Backspace');
          }
          if (val.length > 0) {
            await this.cdp(tabId, 'Input.insertText', { text: val });
          }
        }
        if (step.submit) {
          await this.pressKey(tabId, 'Enter');
        }
        return `fill ${step.ref ?? step.selector ?? step.label ?? 'active'} (${val.length} chars)${step.submit ? ' + Enter' : ''}`;
      }

      case 'type': {
        const text = step.text ?? step.value ?? '';
        if (step.ref || step.selector || step.label || (step.x !== undefined && step.y !== undefined)) {
          const { x, y } = await this.resolvePoint(tabId, step, false, false);
          await this.dispatchMouseClick(tabId, x, y);
        }
        if (step.clear) {
          await this.pressKey(tabId, 'Control+a');
          await this.pressKey(tabId, 'Backspace');
        }
        const delayMs = step.delayMs ?? 0;
        if (delayMs > 0) {
          for (const ch of text) {
            await this.cdp(tabId, 'Input.insertText', { text: ch });
            await sleep(delayMs);
          }
        } else {
          await this.cdp(tabId, 'Input.insertText', { text });
        }
        if (step.submit) {
          await this.pressKey(tabId, 'Enter');
        }
        return `type (${text.length} chars)${step.submit ? ' + Enter' : ''}`;
      }

      case 'press': {
        const key = step.key ?? step.value;
        if (!key) throw new Error('press requires key (e.g. "Enter", "Control+a", "Escape")');
        if (step.ref || step.selector || step.label) {
          const { x, y } = await this.resolvePoint(tabId, step, false, false);
          await this.dispatchMouseClick(tabId, x, y);
        }
        await this.pressKey(tabId, key, step.modifiers);
        return `press ${key}`;
      }

      case 'select': {
        const value = step.value ?? step.text;
        if (value === undefined) throw new Error('select requires value');
        const res = await this.evalInTab<{ ok: boolean; error?: string; selectedText?: string }>(
          tabId,
          buildSelectExpression({ ref: step.ref, selector: step.selector, label: step.label, value }),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to select option');
        return `select ${step.ref ?? step.selector ?? step.label} -> "${res.selectedText}"`;
      }

      case 'check':
      case 'uncheck': {
        const wantChecked = step.action === 'check';
        const { x, y, info } = await this.resolvePoint(tabId, step, false, true);
        if (info?.checked !== wantChecked) {
          await this.dispatchMouseClick(tabId, x, y);
        }
        return `${step.action} ${step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`}`;
      }

      case 'drag': {
        const from = await this.resolvePoint(tabId, step);
        const to = await this.resolvePoint(tabId, {
          action: 'hover',
          ref: step.toRef,
          selector: step.toSelector,
          x: step.toX,
          y: step.toY,
        });
        rt.interceptedDragData = undefined;
        await this.cdp(tabId, 'Input.setInterceptDrags', { enabled: true }).catch(() => undefined);
        try {
          await this.cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: from.x,
            y: from.y,
            button: 'none',
            buttons: 0,
            force: 0,
            pointerType: 'mouse',
          });
          await this.cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mousePressed',
            x: from.x,
            y: from.y,
            button: 'left',
            buttons: 1,
            clickCount: 1,
            force: 0.5,
            pointerType: 'mouse',
          });
          // Two-step drag (small nudge to trigger HTML5 dragstart, then destination) avoids Chrome's
          // 1Hz background-tab compositor throttling while still firing both HTML5 DnD and pointer drags.
          const dx = to.x - from.x;
          const dy = to.y - from.y;
          const dist = Math.hypot(dx, dy) || 1;
          const nudgeScale = Math.min(0.5, 16 / dist);
          const waypoints = [
            { x: Math.round(from.x + dx * nudgeScale), y: Math.round(from.y + dy * nudgeScale) },
            { x: to.x, y: to.y },
          ];
          for (const wp of waypoints) {
            await this.cdp(tabId, 'Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: wp.x,
              y: wp.y,
              button: 'left',
              buttons: 1,
              force: 0.5,
              pointerType: 'mouse',
            });
            if (rt.interceptedDragData) break;
          }

          if (rt.interceptedDragData) {
            // HTML5 draggable="true" drag session intercepted by Chrome: drive full HTML5 dragEnter/dragOver/drop!
            const data = rt.interceptedDragData;
            await this.cdp(tabId, 'Input.dispatchDragEvent', { type: 'dragEnter', x: to.x, y: to.y, data });
            await this.cdp(tabId, 'Input.dispatchDragEvent', { type: 'dragOver', x: to.x, y: to.y, data });
            await this.cdp(tabId, 'Input.dispatchDragEvent', { type: 'drop', x: to.x, y: to.y, data });
          }

          await this.cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: to.x,
            y: to.y,
            button: 'left',
            buttons: 0,
            clickCount: 1,
            force: 0,
            pointerType: 'mouse',
          });
          return `drag (${from.x},${from.y}) -> (${to.x},${to.y})${rt.interceptedDragData ? ' [html5-dnd]' : ''}`;
        } finally {
          rt.interceptedDragData = undefined;
          await this.cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => undefined);
        }
      }

      case 'scroll': {
        if (step.ref || step.selector || step.label || step.text) {
          const { info } = await this.resolvePoint(tabId, step, false, true);
          return `scroll to ${step.ref ?? step.selector ?? step.label ?? step.text} (${info?.tagName ?? 'el'})`;
        }
        if (step.direction === 'top') {
          await this.evalInTab(tabId, 'window.scrollTo({ top: 0, behavior: "instant" })');
          return 'scroll top';
        }
        if (step.direction === 'bottom') {
          await this.evalInTab(tabId, 'window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" })');
          return 'scroll bottom';
        }
        const dx = step.deltaX ?? (step.direction === 'left' ? -450 : step.direction === 'right' ? 450 : 0);
        const dy = step.deltaY ?? (step.direction === 'up' ? -600 : 600);
        if (typeof step.x === 'number' && typeof step.y === 'number') {
          await this.cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: step.x,
            y: step.y,
            deltaX: dx,
            deltaY: dy,
          });
        } else {
          // Instant scroll avoids Chrome's 1Hz background-tab wheel throttling
          await this.evalInTab(tabId, `window.scrollBy({ left: ${dx}, top: ${dy}, behavior: "instant" })`);
        }
        return `scroll (${dx}, ${dy})`;
      }

      case 'wait': {
        if (typeof step.ms === 'number' && !step.selector && !step.text && !step.url) {
          await sleep(Math.min(step.ms, 30_000));
          return `wait ${step.ms}ms`;
        }
        const timeoutMs = step.timeoutMs ?? 15_000;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const matched = await this.evalInTab<boolean>(
            tabId,
            `(() => {
              const sel = ${JSON.stringify(step.selector ?? null)};
              const txt = ${JSON.stringify(step.text ?? null)};
              const urlPart = ${JSON.stringify(step.url ?? null)};
              if (urlPart && !location.href.includes(urlPart)) return false;
              if (sel) {
                const el = document.querySelector(sel);
                if (!el) return false;
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) return false;
              }
              if (txt && !(document.body?.innerText || '').includes(txt)) return false;
              return true;
            })()`,
          ).catch(() => false);
          if (matched) {
            return `wait matched (${step.text ?? step.selector ?? step.url ?? 'ready'})`;
          }
          await sleep(180);
        }
        throw new Error(`Timed out after ${timeoutMs}ms waiting for ${step.text ?? step.selector ?? step.url ?? 'condition'}`);
      }

      case 'upload': {
        if (!step.files || step.files.length === 0) throw new Error('upload requires files array of local paths');
        const resolvedFiles = step.files.map((f) => {
          const abs = path.resolve(f);
          if (!fs.existsSync(abs)) throw new Error(`Upload file not found: ${abs}`);
          return abs;
        });
        await this.cdp(tabId, 'DOM.getDocument', { depth: 1 });
        const contextId = await this.ensureIsolatedWorld(tabId);
        const expr = step.ref
          ? `globalThis.__t3bRefs?.get(${JSON.stringify(step.ref)})`
          : `document.querySelector(${JSON.stringify(step.selector ?? 'input[type="file"]')})`;
        const evalRes = await this.cdp<{ result?: { objectId?: string } }>(tabId, 'Runtime.evaluate', {
          expression: expr,
          contextId,
          returnByValue: false,
        });
        const objectId = evalRes.result?.objectId;
        if (!objectId) throw new Error('File input element not found');
        const { nodeId } = await this.cdp<{ nodeId: number }>(tabId, 'DOM.requestNode', { objectId });
        await this.cdp(tabId, 'DOM.setFileInputFiles', { nodeId, files: resolvedFiles });
        return `upload ${resolvedFiles.length} file(s)`;
      }

      case 'dialog': {
        const accept = step.accept !== false;
        await this.cdp(tabId, 'Page.handleJavaScriptDialog', {
          accept,
          promptText: step.promptText,
        });
        const prev = rt.pendingDialog;
        rt.pendingDialog = undefined;
        return `dialog ${accept ? 'accepted' : 'dismissed'}${prev ? ` ("${prev.message.slice(0, 60)}")` : ''}`;
      }

      case 'eval': {
        const code = step.code ?? step.value;
        if (!code) throw new Error('eval requires code');
        const value = await this.evalInTab<unknown>(tabId, code, {
          mainWorld: step.mainWorld ?? false,
          awaitPromise: true,
        });
        const formatted =
          value === undefined
            ? 'undefined'
            : typeof value === 'string'
              ? value
              : JSON.stringify(value, null, 2);
        const capped = formatted.length > 8000 ? formatted.slice(0, 8000) + '\n…[truncated]' : formatted;
        return `eval => ${capped}`;
      }

      default:
        throw new Error(`Unsupported action: ${String(step.action)}`);
    }
  }

  private async pressKey(tabId: number, chord: string, extraMods?: string[]): Promise<void> {
    const k = parseKeyChord(chord, extraMods);
    await this.cdp(tabId, 'Input.dispatchKeyEvent', {
      type: k.text ? 'keyDown' : 'rawKeyDown',
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      nativeVirtualKeyCode: k.keyCode,
      modifiers: k.modifiers,
      text: k.text,
      unmodifiedText: k.text,
    });
    await this.cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      nativeVirtualKeyCode: k.keyCode,
      modifiers: k.modifiers,
    });
  }

  // ── Manage / Emulation / Capture ───────────────────────────────────────

  public async manageTab(tabId: number, input: ManageToolInput): Promise<ToolResult> {
    return this.withTabLock(tabId, async () => {
      const rt = this.getRuntime(tabId);

      if (input.action === 'resize' || input.action === 'emulate') {
        const applied: string[] = [];

        if (input.windowResize && (input.width || input.height)) {
          await this.bridge.call('window.resize', {
            tabId,
            width: input.width,
            height: input.height,
          });
          applied.push(`window ${input.width ?? 'auto'}x${input.height ?? 'auto'}`);
        }

        if (input.width && input.height && !input.windowResize) {
          const w = Math.round(input.width);
          const h = Math.round(input.height);
          const isMobile = Boolean(input.mobile);
          await this.cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
            width: w,
            height: h,
            screenWidth: w,
            screenHeight: h,
            deviceScaleFactor: input.deviceScaleFactor ?? (isMobile ? 2 : 1),
            mobile: isMobile,
          });
          rt.emulated = true;
          applied.push(`viewport ${w}x${h}${isMobile ? ' (mobile)' : ''}`);
        }

        if (input.colorScheme) {
          await this.cdp(tabId, 'Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: input.colorScheme }],
          });
          rt.emulated = true;
          applied.push(`colorScheme=${input.colorScheme}`);
        }

        if (input.userAgent) {
          await this.cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: input.userAgent });
          rt.emulated = true;
          applied.push('userAgent updated');
        }

        if (typeof input.latitude === 'number' && typeof input.longitude === 'number') {
          await this.cdp(tabId, 'Emulation.setGeolocationOverride', {
            latitude: input.latitude,
            longitude: input.longitude,
            accuracy: input.accuracy ?? 50,
          });
          rt.emulated = true;
          applied.push(`geo=(${input.latitude},${input.longitude})`);
        }

        if (input.timezone) {
          await this.cdp(tabId, 'Emulation.setTimezoneOverride', { timezoneId: input.timezone });
          rt.emulated = true;
          applied.push(`tz=${input.timezone}`);
        }

        return {
          text: applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No emulation options specified.',
          tabId,
        };
      }

      if (input.action === 'reset_emulation') {
        await this.cdp(tabId, 'Emulation.clearDeviceMetricsOverride').catch(() => undefined);
        await this.cdp(tabId, 'Emulation.setEmulatedMedia', { features: [] }).catch(() => undefined);
        await this.cdp(tabId, 'Emulation.clearGeolocationOverride').catch(() => undefined);
        rt.emulated = false;
        return { text: 'Reset viewport and device emulation overrides.', tabId };
      }

      if (input.action === 'capture_start') {
        const enabled: string[] = [];
        if (input.console !== false) {
          await this.cdp(tabId, 'Log.enable').catch(() => undefined);
          await this.cdp(tabId, 'Runtime.enable').catch(() => undefined);
          rt.consoleEnabled = true;
          enabled.push('console');
        }
        if (input.network !== false) {
          await this.cdp(tabId, 'Network.enable').catch(() => undefined);
          rt.networkEnabled = true;
          enabled.push('network');
        }
        return { text: `Capture enabled: ${enabled.join(', ')}`, tabId };
      }

      if (input.action === 'capture_stop') {
        const disabled: string[] = [];
        if (input.console !== false && rt.consoleEnabled) {
          await this.cdp(tabId, 'Log.disable').catch(() => undefined);
          rt.consoleEnabled = false;
          disabled.push('console');
        }
        if (input.network !== false && rt.networkEnabled) {
          await this.cdp(tabId, 'Network.disable').catch(() => undefined);
          rt.networkEnabled = false;
          disabled.push('network');
        }
        return { text: disabled.length ? `Capture stopped: ${disabled.join(', ')}` : 'Capture was not active.', tabId };
      }

      throw new Error(`Unsupported manage action for tab: ${String(input.action)}`);
    });
  }

  public formatTabList(tabs: ChromeTabInfo[], query?: string): string {
    let filtered = tabs;
    if (query?.trim()) {
      const q = query.trim().toLowerCase();
      filtered = tabs.filter(
        (t) =>
          t.url.toLowerCase().includes(q) ||
          t.title.toLowerCase().includes(q) ||
          (t.groupTitle ?? '').toLowerCase().includes(q) ||
          (t.task ?? '').toLowerCase().includes(q),
      );
    }

    if (filtered.length === 0) return '(no matching Chrome tabs)';

    return filtered
      .map((t) => {
        const flags: string[] = [];
        if (t.active) flags.push('active');
        if (t.ownership === 'owned') flags.push(`owned:${t.task ?? 'Agent'}`);
        else if (t.ownership === 'borrowed') flags.push('user-tab:attached');
        if (t.groupTitle && t.ownership !== 'owned') flags.push(`group:"${t.groupTitle}"`);
        if (t.attached && t.ownership === 'user') flags.push('attached');
        const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
        const title = (t.title || '(untitled)').replace(/\s+/g, ' ').slice(0, 70);
        return `#${t.tabId}${flagStr} ${title} — ${compactDisplayUrl(t.url)}`;
      })
      .join('\n');
  }
}
