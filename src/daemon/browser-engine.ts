import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActStep,
  ChromeTabInfo,
  DownloadInfo,
  ManageToolInput,
  ToolResult,
  ViewToolInput,
} from '../shared/protocol.js';
import { compactDisplayUrl, isRestrictedChromeUrl, normalizeNavigateUrl } from '../shared/url-match.js';
import {
  buildAnnotateOverlayExpression,
  buildCleanHtmlExpression,
  buildExtractLinksExpression,
  buildExtractMarkdownExpression,
  buildExtractStructuredExpression,
  buildExtractTablesExpression,
  buildExtractTextExpression,
  buildFillExpression,
  buildOutlineExpression,
  buildRemoveAnnotateOverlayExpression,
  buildResolveTargetExpression,
  buildScrollExpression,
  buildSelectExpression,
  buildSnapshotExpression,
  buildStorageExpression,
  computeSnapshotDiff,
  type ResolvedElementInfo,
  type ResolveFailureReason,
  type ScrollResultInfo,
  type SnapshotOptions,
  type SnapshotPayload,
} from './snapshot-script.js';

export interface ExtensionBridge {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  isConnected(): boolean;
  hasScriptingOps?(): boolean;
  hasScriptingFrames?(): boolean;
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
  finishedAt?: number;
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

interface OopifSession {
  sessionId: string;
  frameId: string;
  parentFrameId?: string;
  url: string;
  isolatedWorldId?: number;
}

interface PendingOopifCall {
  sessionId: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface NetworkRouteRule {
  urlPattern: string;
  cdpPattern: string;
  block?: boolean;
  status?: number;
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  hits: number;
}

interface TabRuntime {
  isolatedWorldId?: number;
  lastSnapshot?: string;
  lastSnapshotAt?: number;
  lastSnapshotOptions?: SnapshotOptions;
  refsDirty: boolean;
  cdpAttached: boolean;
  operation?: string;
  permission?: { operation: string; id: string; expiresAt: number };
  lastCdpAt?: number;
  consoleEnabled: boolean;
  networkEnabled: boolean;
  pageEnabled: boolean;
  focusEmulated: boolean;
  oopifEnabled: boolean;
  oopifSessions: Map<string, OopifSession>;
  oopifPending: Map<number, PendingOopifCall>;
  oopifMsgSeq: number;
  refFrames: Map<string, string>;
  detachedFrames: Map<string, { frameId: string; url: string }>;
  refScriptFrames: Map<string, { frameId: number; url: string }>;
  consoleEntries: ConsoleEntry[];
  networkEntries: Map<string, NetworkEntry>;
  networkOrder: string[];
  inFlightRequests: Set<string>;
  pendingDialog?: PendingDialog;
  preArmedDialog?: PreArmedDialogHandler;
  dialogListeners: Array<(d: PendingDialog) => void>;
  responseListeners: Array<(entry: NetworkEntry, finished: boolean) => void>;
  routes: NetworkRouteRule[];
  interceptedDragData?: Record<string, unknown>;
  emulated: boolean;
}

const SENSITIVE_HEADER_RE = /(authorization|cookie|token|secret|api[-_]?key|passwd|password|session[-_]?id)/i;
const SENSITIVE_JSON_KEY_RE =
  /(?:token|secret|password|passwd|pwd|pass|api[-_]?key|access[-_]?key|master[-_]?key|private[-_]?key|jwt|authorization|auth|cookie|credentials?|session[-_]?id|otp|pin|ssn|card[-_]?num|cardnumber|cc[-_]?num(?:ber)?|cvc|cvv|csc)|^key$/i;
const SENSITIVE_NUMERIC_KEY_RE =
  /(?:^|[_-])(?:pin|cvv|cvc|csc|otp|ssn)$|card[-_]?num|cardnumber|cc[-_]?num(?:ber)?/i;
const SENSITIVE_STORAGE_KEY_RE =
  /(?:token|secret|password|passwd|pwd|pass|auth|jwt|session|sess|sid|csrf|xsrf|api[-_]?key|access[-_]?key|refresh|oauth|cookie|credential|bearer|private[-_]?key|pin|otp|ssn|card[-_]?num)|^__(?:Secure|Host)-|^(?:JSESSIONID|PHPSESSID|connect\.sid|ASP\.NET_SessionId|csrftoken)$/i;
const NON_SECRET_TOKEN_COUNT_RE = /(?:^|[_-])tokens(?:[_-]?count)?$|tokens[_-]?(?:used|count|limit|remaining)$/i;
const NOISE_IFRAME_URL_RE =
  /^(about:|javascript:|data:|chrome-extension:)|\/\/([^/]*\.)?(doubleclick\.net|googlesyndication\.com|googletagmanager\.com|google-analytics\.com|adservice\.google\.|criteo\.|amazon-adsystem\.com|adsrvr\.org|rubiconproject\.com|pubmatic\.com|taboola\.com|outbrain\.com|hotjar\.com|clarity\.ms|newrelic\.com|sentry\.io|connect\.facebook\.net|demdex\.net|omtrdc\.net)(\/|$)|facebook\.com\/tr(\/|\?|$)/i;
const MAX_OOPIF_FRAMES = 3;
const MAX_OOPIF_CHARS = 2000;
const DEFAULT_OOPIF_TIMEOUT_MS = 1500;
// Background Quiet Mode tabs can be timer-throttled by Chrome to ~1Hz; 3.5s covers 2-3 chained SPA ticks without slowing ready elements.
const DEFAULT_ACTION_TIMEOUT_MS = 3500;
const LOST_CONTEXT_RE = /Cannot find context|context was destroyed|Execution context/i;
const MAX_LOG_ITEMS = 250;

function shortIframeHost(url: string): string {
  try {
    return new URL(url).host || url.slice(0, 40);
  } catch {
    return url.slice(0, 40);
  }
}

function isNoiseIframeUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!trimmed) return true;
  return NOISE_IFRAME_URL_RE.test(trimmed);
}

function isTransientReason(reason?: ResolveFailureReason): boolean {
  return (
    reason === 'not_found' ||
    reason === 'hidden' ||
    reason === 'disabled' ||
    reason === 'occluded' ||
    reason === 'option_not_found'
  );
}

function nextPollDelayMs(attempt: number): number {
  if (attempt <= 1) return 50;
  if (attempt <= 4) return 100;
  return 150;
}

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

function redactSecretStrings(s: string): string {
  return s
    .replace(
      /("(?:[a-z0-9_-]*(?:token|secret|password|passwd|pwd|pass|api[-_]?key|access[-_]?key|master[-_]?key|private[-_]?key|jwt|authorization|auth|cookie|credentials?|otp|pin|ssn|card[-_]?num|cardnumber|cc[-_]?num(?:ber)?|cvc|cvv|csc)|key)"\s*:\s*")([^"]+)(")/gi,
      '$1[REDACTED]$3',
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, '[REDACTED]')
    .replace(/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abprs]-[\w-]{10,})\b/g,
      '[REDACTED]',
    );
}

function redactJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 64) return '[depth-limited]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactSecretStrings(val);
  if (typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => redactJsonValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    const isUsageCounter = NON_SECRET_TOKEN_COUNT_RE.test(k);
    const isSensitiveKey = !isUsageCounter && SENSITIVE_JSON_KEY_RE.test(k);
    if (isSensitiveKey && v !== null && v !== undefined && v !== '') {
      if (typeof v === 'number' || typeof v === 'boolean') {
        out[k] = SENSITIVE_NUMERIC_KEY_RE.test(k) ? '[REDACTED]' : v;
      } else {
        out[k] = '[REDACTED]';
      }
    } else {
      out[k] = redactJsonValue(v, depth + 1);
    }
  }
  return out;
}

function buildJsonDigest(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined || typeof val === 'number' || typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    return val.length > 100 ? val.slice(0, 97) + '…' : val;
  }
  if (Array.isArray(val)) {
    if (depth >= 3) return `[Array(${val.length})]`;
    const sample = val.slice(0, 2).map((item) => buildJsonDigest(item, depth + 1));
    if (val.length <= 2) return sample;
    const firstObj = val.find((x) => x && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown> | undefined;
    const summary: Record<string, unknown> = {
      _type: 'array',
      count: val.length,
    };
    if (firstObj) summary.itemKeys = Object.keys(firstObj).slice(0, 12);
    summary.sample = sample;
    return summary;
  }
  if (typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    if (depth >= 3) return `{Object(${entries.length} keys)}`;
    const out: Record<string, unknown> = {};
    const maxKeys = depth === 0 ? 12 : 8;
    for (const [k, v] of entries.slice(0, maxKeys)) {
      out[k] = buildJsonDigest(v, depth + 1);
    }
    if (entries.length > maxKeys) {
      out._moreKeys = entries.slice(maxKeys, maxKeys + 12).map(([k]) => k);
      if (entries.length > maxKeys + 12) out._totalKeys = entries.length;
    }
    return out;
  }
  return String(val);
}

/**
 * Redacts secrets and formats API response bodies token-efficiently:
 * - Short bodies (<= 600 chars) are returned verbatim (redacted).
 * - Larger JSON bodies are summarized into valid compact JSON digests (shape, counts, sample items)
 *   unless `expanded: true` (e.g., targeted single-request drill-down via `filter: "<requestId>"`).
 */
export function formatNetworkBodyDigest(
  rawBody: string,
  opts?: { requestId?: string; expanded?: boolean; maxChars?: number },
): string {
  const expanded = Boolean(opts?.expanded);
  // Keep per-body cap at 600 in multi-request listings so maxChars can't blow up 40 bodies at once
  const fullLimit = expanded ? Math.max(600, Math.min(opts?.maxChars ?? 4000, 16000)) : 600;
  const trimmed = rawBody.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const redactedObj = redactJsonValue(parsed);
      const compactRedacted = JSON.stringify(redactedObj);
      if (compactRedacted.length <= fullLimit) {
        return compactRedacted;
      }
      const digest = JSON.stringify(buildJsonDigest(redactedObj, 0));
      const digestCap = expanded ? Math.min(fullLimit, 3500) : 900;
      const shown = digest.length > digestCap ? digest.slice(0, digestCap) + '…' : digest;
      const hint = opts?.requestId && !expanded
        ? ` [digest of ${compactRedacted.length} chars; pass filter:"${opts.requestId}",includeBodies:true for fuller body]`
        : ` [digest of ${compactRedacted.length} chars]`;
      return shown + hint;
    } catch {
      // Not valid JSON; fall through to text snippet redaction
    }
  }

  const redacted = redactSecretStrings(rawBody);
  const textLimit = expanded ? Math.min(opts?.maxChars ?? 4000, 16000) : 1200;
  return redacted.length > textLimit ? redacted.slice(0, textLimit) + '…' : redacted;
}

export function redactStorageValue(key: string, value: string): string {
  const isUsage = NON_SECRET_TOKEN_COUNT_RE.test(key);
  if (!isUsage && SENSITIVE_STORAGE_KEY_RE.test(key)) {
    return `[REDACTED] (len=${value.length})`;
  }
  const trimmed = value.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const safe = JSON.stringify(redactJsonValue(parsed));
      return safe.length > 140 ? safe.slice(0, 137) + '…' : safe;
    } catch {
      // fall through
    }
  }
  const strRedacted = redactSecretStrings(value);
  if (strRedacted !== value) {
    return `[REDACTED] (len=${value.length})`;
  }
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > 140 ? collapsed.slice(0, 137) + '…' : collapsed;
}

function formatBytes(n?: number): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function matchesWildcardUrl(url: string, pattern: string): boolean {
  if (!pattern || pattern === '*') return true;
  if (!pattern.includes('*')) {
    return url.toLowerCase().includes(pattern.toLowerCase());
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(url);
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
  private readonly downloads = new Map<number, DownloadInfo & { observedAt: number }>();
  private downloadListeners: Array<(d: DownloadInfo & { observedAt: number }) => void> = [];

  constructor(private readonly bridge: ExtensionBridge) {}

  public onDownloadEvent(item: DownloadInfo): void {
    const stamped = { ...item, observedAt: Date.now() };
    this.downloads.set(item.id, stamped);
    while (this.downloads.size > 50) {
      const oldestKey = this.downloads.keys().next().value;
      if (oldestKey === undefined) break;
      this.downloads.delete(oldestKey);
    }
    for (const fn of [...this.downloadListeners]) {
      fn(stamped);
    }
  }

  public async viewDownloads(input: { filter?: string; limit?: number } = {}): Promise<ToolResult> {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const live = await this.bridge
      .call<DownloadInfo[]>('downloads.list', { limit })
      .catch(() => [] as DownloadInfo[]);
    const merged = new Map<number, DownloadInfo>();
    for (const d of this.downloads.values()) merged.set(d.id, d);
    for (const d of live) merged.set(d.id, d);

    let items = Array.from(merged.values()).sort((a, b) => {
      const ta = a.startTime ? Date.parse(a.startTime) : 0;
      const tb = b.startTime ? Date.parse(b.startTime) : 0;
      return tb - ta || b.id - a.id;
    });

    if (input.filter) {
      const q = input.filter.toLowerCase();
      items = items.filter(
        (d) =>
          (d.filename || '').toLowerCase().includes(q) ||
          (d.url || '').toLowerCase().includes(q) ||
          (d.mime || '').toLowerCase().includes(q),
      );
    }

    const sliced = items.slice(0, limit);
    if (sliced.length === 0) {
      return { text: '(no matching Chrome downloads)', data: [] };
    }
    const lines = sliced.map((d) => {
      const base = d.filename ? path.basename(d.filename) : '(unnamed)';
      const size = formatBytes(d.totalBytes ?? d.bytesReceived);
      const mimePart = d.mime ? `, ${d.mime}` : '';
      const errPart = d.error ? ` err=${d.error}` : '';
      const pathPart = d.filename ? ` -> ${d.filename}` : '';
      return `#${d.id} [${d.state}] ${base} (${size}${mimePart})${errPart}${pathPart}`;
    });
    return { text: lines.join('\n'), data: sliced };
  }

  private getRuntime(tabId: number): TabRuntime {
    let rt = this.tabRuntimes.get(tabId);
    if (!rt) {
      rt = {
        refsDirty: false,
        cdpAttached: false,
        consoleEnabled: false,
        networkEnabled: false,
        pageEnabled: false,
        focusEmulated: false,
        oopifEnabled: false,
        oopifSessions: new Map(),
        oopifPending: new Map(),
        oopifMsgSeq: 0,
        refFrames: new Map(),
        detachedFrames: new Map(),
        refScriptFrames: new Map(),
        consoleEntries: [],
        networkEntries: new Map(),
        networkOrder: [],
        inFlightRequests: new Set(),
        dialogListeners: [],
        responseListeners: [],
        routes: [],
        emulated: false,
      };
      this.tabRuntimes.set(tabId, rt);
    }
    return rt;
  }

  private rejectOopifPending(rt: TabRuntime, reason: string, onlySessionId?: string): void {
    for (const [id, pending] of rt.oopifPending.entries()) {
      if (onlySessionId && pending.sessionId !== onlySessionId) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      rt.oopifPending.delete(id);
    }
  }

  public clearTabState(tabId: number): void {
    const rt = this.tabRuntimes.get(tabId);
    if (rt) {
      this.rejectOopifPending(rt, 'Tab closed');
    }
    this.tabRuntimes.delete(tabId);
  }

  public onBridgeDisconnected(): void {
    for (const tabId of this.tabRuntimes.keys()) this.onTabDetached(tabId);
  }

  public onTabDetached(tabId: number): void {
    const rt = this.tabRuntimes.get(tabId);
    if (rt) {
      rt.cdpAttached = false;
      rt.permission = undefined;
      rt.lastCdpAt = undefined;
      rt.isolatedWorldId = undefined;
      rt.pageEnabled = false;
      rt.focusEmulated = false;
      rt.oopifEnabled = false;
      rt.consoleEnabled = false;
      rt.networkEnabled = false;
      rt.emulated = false;
      rt.pendingDialog = undefined;
      rt.preArmedDialog = undefined;
      rt.routes = [];
      // A later approved action may target a frame from the previous snapshot.
      // Preserve its identity, never its debugger session or execution context.
      for (const [ref, sid] of rt.refFrames) {
        const frame = rt.oopifSessions.get(sid);
        if (frame) rt.detachedFrames.set(ref, { frameId: frame.frameId, url: frame.url });
      }
      rt.oopifSessions.clear();
      rt.refFrames.clear();
      this.rejectOopifPending(rt, 'Tab debugger detached');
    }
  }

  public hasPersistentCdpHold(tabId: number): boolean {
    const rt = this.tabRuntimes.get(tabId);
    if (!rt) return false;
    return Boolean(rt.consoleEnabled || rt.networkEnabled || rt.emulated || rt.pendingDialog || rt.routes.length > 0);
  }

  public getIdleCdpTabs(idleMs: number, now = Date.now()): number[] {
    const idle: number[] = [];
    for (const [tabId, rt] of this.tabRuntimes.entries()) {
      if (!rt.cdpAttached || rt.lastCdpAt === undefined) continue;
      if (rt.permission && now >= rt.permission.expiresAt) {
        idle.push(tabId);
        continue;
      }
      if (this.hasPersistentCdpHold(tabId)) continue;
      if (this.tabLocks.has(tabId)) continue;
      if (now - rt.lastCdpAt > idleMs) {
        idle.push(tabId);
      }
    }
    return idle;
  }

  private useQuietScripting(tabId: number): boolean {
    const rt = this.tabRuntimes.get(tabId);
    return Boolean(this.bridge.hasScriptingOps?.() && !rt?.pendingDialog);
  }

  private async runDomOp<T>(
    tabId: number,
    op: string,
    args: Record<string, unknown> | undefined,
    fallbackExpr: () => string,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.useQuietScripting(tabId)) {
      return await this.bridge.call<T>('scripting.op', { tabId, op, args }, timeoutMs);
    }
    return await this.evalInTab<T>(tabId, fallbackExpr());
  }

  public async getTabUrl(tabId: number): Promise<string> {
    if (this.useQuietScripting(tabId)) {
      const info = await this.bridge.call<{ url?: string }>('scripting.op', { tabId, op: 'pageInfo' });
      return info?.url ?? '';
    }
    return await this.evalInTab<string>(tabId, 'location.href');
  }

  public async getTabTitle(tabId: number): Promise<string> {
    if (this.useQuietScripting(tabId)) {
      const info = await this.bridge.call<{ title?: string }>('scripting.op', { tabId, op: 'pageInfo' });
      return info?.title ?? '';
    }
    return await this.evalInTab<string>(tabId, 'document.title');
  }

  public onCdpEvent(tabId: number, method: string, params: Record<string, unknown>): void {
    const rt = this.getRuntime(tabId);

    if (method === 'Page.frameNavigated') {
      const frame = params.frame as { id?: string; parentId?: string } | undefined;
      if (!frame?.parentId) {
        rt.isolatedWorldId = undefined;
        rt.refFrames.clear();
        rt.detachedFrames.clear();
        rt.refScriptFrames.clear();
      }
      return;
    }

    if (method === 'Target.attachedToTarget') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const info = params.targetInfo as Record<string, unknown> | undefined;
      if (sessionId && info?.type === 'iframe' && typeof info.targetId === 'string') {
        rt.oopifSessions.set(sessionId, {
          sessionId,
          frameId: info.targetId,
          parentFrameId: typeof info.parentFrameId === 'string' ? info.parentFrameId : undefined,
          url: String(info.url ?? ''),
        });
      }
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo as Record<string, unknown> | undefined;
      const targetId = typeof info?.targetId === 'string' ? info.targetId : '';
      if (targetId) {
        for (const sess of rt.oopifSessions.values()) {
          if (sess.frameId === targetId) {
            const nextUrl = String(info?.url ?? sess.url);
            if (nextUrl !== sess.url) {
              sess.url = nextUrl;
              sess.isolatedWorldId = undefined;
            }
          }
        }
      }
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      if (sessionId) {
        rt.oopifSessions.delete(sessionId);
        for (const [ref, sid] of rt.refFrames.entries()) {
          if (sid === sessionId) rt.refFrames.delete(ref);
        }
        this.rejectOopifPending(rt, 'Cross-origin iframe detached', sessionId);
      }
      return;
    }

    if (method === 'Target.receivedMessageFromTarget') {
      const raw = typeof params.message === 'string' ? params.message : '';
      if (!raw) return;
      let parsed: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        parsed = JSON.parse(raw) as { id?: number; result?: unknown; error?: { message?: string } };
      } catch {
        return;
      }
      if (typeof parsed.id === 'number') {
        const pending = rt.oopifPending.get(parsed.id);
        if (pending) {
          rt.oopifPending.delete(parsed.id);
          clearTimeout(pending.timer);
          if (parsed.error) pending.reject(new Error(parsed.error.message || 'OOPiF CDP error'));
          else pending.resolve(parsed.result ?? {});
        }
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

    if (method === 'Fetch.requestPaused') {
      const requestId = String(params.requestId ?? '');
      const req = params.request as { url?: string } | undefined;
      const reqUrl = String(req?.url ?? '');
      if (!requestId) return;
      const rule = rt.routes.find((r) => matchesWildcardUrl(reqUrl, r.urlPattern));
      if (!rule) {
        void this.cdp(tabId, 'Fetch.continueRequest', { requestId }).catch(() => undefined);
        return;
      }
      rule.hits++;
      if (rule.block) {
        void this.cdp(tabId, 'Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
        return;
      }
      if (rule.status !== undefined || rule.body !== undefined) {
        const bodyText = rule.body ?? '';
        const trimmed = bodyText.trim();
        const defaultCt =
          (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))
            ? 'application/json; charset=utf-8'
            : 'text/plain; charset=utf-8';
        const customEntries = Object.entries(rule.headers ?? {});
        const hasCustomCt = customEntries.some(([k]) => k.toLowerCase() === 'content-type');
        const responseHeaders: Array<{ name: string; value: string }> = [];
        if (rule.contentType) {
          responseHeaders.push({ name: 'Content-Type', value: rule.contentType });
          for (const [name, value] of customEntries) {
            if (name.toLowerCase() !== 'content-type') responseHeaders.push({ name, value });
          }
        } else {
          if (!hasCustomCt) responseHeaders.push({ name: 'Content-Type', value: defaultCt });
          for (const [name, value] of customEntries) {
            responseHeaders.push({ name, value });
          }
        }
        void this.cdp(tabId, 'Fetch.fulfillRequest', {
          requestId,
          responseCode: rule.status ?? 200,
          responseHeaders,
          body: Buffer.from(bodyText, 'utf8').toString('base64'),
        }).catch(() => undefined);
        return;
      }
      void this.cdp(tabId, 'Fetch.continueRequest', { requestId }).catch(() => undefined);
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
        for (const fn of [...rt.responseListeners]) fn(existing, false);
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = String(params.requestId ?? '');
      rt.inFlightRequests.delete(requestId);
      const existing = rt.networkEntries.get(requestId);
      if (existing) {
        existing.durationMs = Date.now() - existing.ts;
        existing.finishedAt = Date.now();
        for (const fn of [...rt.responseListeners]) fn(existing, true);
      }
      return;
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId ?? '');
      rt.inFlightRequests.delete(requestId);
      const existing = rt.networkEntries.get(requestId);
      if (existing) {
        existing.failed = String(params.errorText ?? 'failed');
        existing.durationMs = Date.now() - existing.ts;
        existing.finishedAt = Date.now();
        for (const fn of [...rt.responseListeners]) fn(existing, true);
      }
    }
  }

  public async withTabLock<T>(tabId: number, fn: () => Promise<T>, operation = 'page'): Promise<T> {
    const prev = this.tabLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.tabLocks.set(tabId, chained);

    await prev;
    const rt = this.getRuntime(tabId);
    rt.operation = operation;
    let completed = false;
    try {
      const result = await fn();
      completed = true;
      return result;
    } finally {
      rt.operation = undefined;
      // A command can fail after Chrome has attached. Release before unlocking the tab.
      if (rt.permission && (!completed || !this.hasPersistentCdpHold(tabId))) {
        if (this.bridge.isConnected()) {
          await this.bridge.call('debugger.detach', { tabId, permission: rt.permission.id }, 2000).catch(() => undefined);
        }
        this.onTabDetached(tabId);
      }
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
    timeoutMs?: number,
  ): Promise<T> {
    const rt = this.getRuntime(tabId);
    // Fetch event handlers can run while a different tool is using this tab.
    const operation = method.startsWith('Fetch.') ? 'route' : rt.operation ?? rt.permission?.operation;
    if (!operation) throw new Error('Debugger blocked outside a scoped operation.');
    if (rt.permission && rt.permission.operation !== operation && !(rt.pendingDialog && operation === 'act dialog')) {
      throw new Error(`Stop ${rt.permission.operation} on tab #${tabId} before starting ${operation}.`);
    }
    if (!rt.permission) {
      const grant = await this.bridge.call<{ id: string; expiresAt: number }>('debugger.authorize', { tabId, operation });
      if (!grant?.id || !(grant.expiresAt > Date.now())) throw new Error('Debugger permission denied or expired.');
      rt.permission = { operation, id: grant.id, expiresAt: grant.expiresAt };
    }
    if (rt.permission.expiresAt <= Date.now()) throw new Error('Debugger permission expired.');
    rt.lastCdpAt = Date.now();
    const permission = rt.permission;
    const res = await this.bridge.call<T>('debugger.send', {
      tabId, method, params, operation: permission.operation, permission: permission.id,
    }, timeoutMs);
    if (rt.permission !== permission) throw new Error('Chrome detached during the operation. Check the result before retrying.');
    rt.cdpAttached = true;
    rt.lastCdpAt = Date.now();
    return res;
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

  private async ensureOopifAutoAttach(tabId: number): Promise<void> {
    const rt = this.getRuntime(tabId);
    if (rt.oopifEnabled) return;
    await this.ensurePageDomain(tabId).catch(() => undefined);
    try {
      // Attach ONLY to iframe targets (ignoring service workers/shared workers) with a tight 3s timeout
      await this.cdp(
        tabId,
        'Target.setAutoAttach',
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: false,
          filter: [{ type: 'iframe', exclude: false }, { exclude: true }],
        },
        3000,
      );
      rt.oopifEnabled = true;
    } catch {
      try {
        await this.cdp(
          tabId,
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: false },
          3000,
        );
        rt.oopifEnabled = true;
      } catch {
        // Unsupported or timed out — continue gracefully with main frame only
      }
    }
  }

  private async cdpOnOopif<T = Record<string, unknown>>(
    tabId: number,
    sessionId: string,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_OOPIF_TIMEOUT_MS,
  ): Promise<T> {
    const rt = this.getRuntime(tabId);
    const id = ++rt.oopifMsgSeq;
    const boundedMs = Math.max(200, timeoutMs);
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        rt.oopifPending.delete(id);
        reject(new Error(`Cross-origin iframe command "${method}" timed out after ${boundedMs}ms`));
      }, boundedMs);
      timer.unref();
      rt.oopifPending.set(id, {
        sessionId,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      void this.cdp(
        tabId,
        'Target.sendMessageToTarget',
        {
          sessionId,
          message: JSON.stringify({ id, method, params: params ?? {} }),
        },
        boundedMs,
      ).catch((err) => {
        if (rt.oopifPending.delete(id)) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });
  }

  private async ensureOopifIsolatedWorld(
    tabId: number,
    session: OopifSession,
    timeoutMs = DEFAULT_OOPIF_TIMEOUT_MS,
  ): Promise<number> {
    if (session.isolatedWorldId !== undefined) return session.isolatedWorldId;
    const created = await this.cdpOnOopif<{ executionContextId: number }>(
      tabId,
      session.sessionId,
      'Page.createIsolatedWorld',
      {
        frameId: session.frameId,
        worldName: '__t3b_iso',
        grantUniveralAccess: false,
      },
      timeoutMs,
    );
    session.isolatedWorldId = created.executionContextId;
    return created.executionContextId;
  }

  private async evalInOopif<T = unknown>(
    tabId: number,
    session: OopifSession,
    expression: string,
    opts?: { awaitPromise?: boolean; timeoutMs?: number },
  ): Promise<T> {
    const timeoutMs = Math.max(200, opts?.timeoutMs ?? DEFAULT_OOPIF_TIMEOUT_MS);
    const awaitPromise = opts?.awaitPromise ?? true;
    const deadline = Date.now() + timeoutMs;

    const run = async (retry: boolean): Promise<T> => {
      const rem = Math.max(200, deadline - Date.now());
      const contextId = await this.ensureOopifIsolatedWorld(tabId, session, rem);
      const evalRem = Math.max(200, deadline - Date.now());
      try {
        const res = await this.cdpOnOopif<{
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(
          tabId,
          session.sessionId,
          'Runtime.evaluate',
          {
            expression,
            contextId,
            returnByValue: true,
            awaitPromise,
          },
          evalRem,
        );
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Iframe eval error');
        }
        return res.result?.value as T;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (retry && LOST_CONTEXT_RE.test(msg) && Date.now() < deadline - 150) {
          session.isolatedWorldId = undefined;
          return run(false);
        }
        throw err;
      }
    };
    return run(true);
  }

  /**
   * Computes the top-level viewport content-box of a cross-origin iframe (including border + padding
   * and any enclosing same-origin ancestor iframes). Note: nested cross-origin-inside-cross-origin
   * OOPiFs are not recursively attached under `flatten: false`.
   */
  private async getOopifViewportBox(
    tabId: number,
    session: OopifSession,
    scrollIntoView = false,
    timeoutMs = DEFAULT_OOPIF_TIMEOUT_MS,
  ): Promise<{ visible: boolean; left: number; top: number; width: number; height: number } | null> {
    const deadline = Date.now() + Math.max(200, timeoutMs);
    const rem = () => Math.max(200, deadline - Date.now());

    try {
      const owner = await this.cdp<{ backendNodeId?: number }>(
        tabId,
        'DOM.getFrameOwner',
        { frameId: session.frameId },
        rem(),
      );
      if (!owner?.backendNodeId) return null;
      const resolved = await this.cdp<{ object?: { objectId?: string } }>(
        tabId,
        'DOM.resolveNode',
        { backendNodeId: owner.backendNodeId },
        rem(),
      );
      const objectId = resolved?.object?.objectId;
      if (!objectId) return null;
      try {
        const res = await this.cdp<{
          result?: { value?: { visible: boolean; left: number; top: number; width: number; height: number } };
        }>(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            arguments: [{ value: scrollIntoView }],
            returnByValue: true,
            functionDeclaration: `function(shouldScroll) {
              const ownWin = this.ownerDocument?.defaultView || window;
              const st = ownWin.getComputedStyle(this);
              if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') {
                return { visible: false, left: 0, top: 0, width: 0, height: 0 };
              }
              if (shouldScroll) {
                try {
                  let w = ownWin;
                  const ancFrames = [];
                  while (w && w !== window && w.frameElement) {
                    ancFrames.unshift(w.frameElement);
                    w = w.parent;
                  }
                  for (const af of ancFrames) {
                    af.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                  }
                  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                } catch {}
              }
              const r = this.getBoundingClientRect();
              let left = r.left + (this.clientLeft || 0) + (parseFloat(st.paddingLeft) || 0);
              let top = r.top + (this.clientTop || 0) + (parseFloat(st.paddingTop) || 0);
              let curWin = ownWin;
              while (curWin && curWin !== window && curWin.frameElement) {
                const fe = curWin.frameElement;
                const fr = fe.getBoundingClientRect();
                const fWin = fe.ownerDocument?.defaultView || window;
                const fst = fWin.getComputedStyle(fe);
                left += fr.left + (fe.clientLeft || 0) + (parseFloat(fst?.paddingLeft || '0') || 0);
                top += fr.top + (fe.clientTop || 0) + (parseFloat(fst?.paddingTop || '0') || 0);
                curWin = curWin.parent;
              }
              return {
                visible: r.width >= 1 && r.height >= 1,
                left,
                top,
                width: r.width,
                height: r.height,
              };
            }`,
          },
          rem(),
        );
        const v = res?.result?.value;
        if (!v || !v.visible) return null;
        return v;
      } finally {
        await this.cdp(tabId, 'Runtime.releaseObject', { objectId }, 1000).catch(() => undefined);
      }
    } catch {
      return null;
    }
  }

  private async ensureOopifsIfPageHasIframes(tabId: number): Promise<void> {
    const rt = this.getRuntime(tabId);
    if (rt.oopifEnabled) return;
    let hasIframe = false;
    if (this.useQuietScripting(tabId)) {
      const info = await this.bridge
        .call<{ hasCrossOriginIframes?: boolean }>('scripting.op', { tabId, op: 'pageInfo' })
        .catch(() => null);
      hasIframe = Boolean(info?.hasCrossOriginIframes);
    } else {
      hasIframe = await this.evalInTab<boolean>(
        tabId,
        `Array.from(document.querySelectorAll('iframe')).some((f) => {
          try { if (f.contentDocument && f.contentDocument.body) return false; } catch {}
          const r = f.getBoundingClientRect();
          return r.width >= 40 && r.height >= 40;
        })`,
      ).catch(() => false);
    }
    if (hasIframe) {
      await this.ensureOopifAutoAttach(tabId);
      if (rt.oopifSessions.size === 0) await sleep(50);
    }
  }

  private async getSubstantiveOopifs(
    tabId: number,
    maxFrames = MAX_OOPIF_FRAMES,
    timeoutMs = DEFAULT_OOPIF_TIMEOUT_MS,
  ): Promise<Array<{ session: OopifSession; box: { left: number; top: number; width: number; height: number } }>> {
    const rt = this.getRuntime(tabId);
    if (rt.oopifSessions.size === 0) return [];
    const results: Array<{ session: OopifSession; box: { left: number; top: number; width: number; height: number } }> = [];
    for (const session of rt.oopifSessions.values()) {
      if (results.length >= maxFrames) break;
      if (isNoiseIframeUrl(session.url)) continue;
      const box = await this.getOopifViewportBox(tabId, session, false, timeoutMs);
      if (!box || box.width < 40 || box.height < 40) continue;
      results.push({ session, box });
    }
    return results;
  }

  private async getSubstantiveQuietFrames(
    tabId: number,
    mainUrl: string,
    maxFrames = MAX_OOPIF_FRAMES,
  ): Promise<Array<{ frameId: number; url: string }>> {
    if (!this.bridge.hasScriptingFrames?.()) return [];
    const raw = await this.bridge
      .call<Array<{ frameId: number; parentFrameId: number; url: string }>>('scripting.listFrames', { tabId }, 2500)
      .catch(() => []);
    if (!Array.isArray(raw) || raw.length === 0) return [];
    let mainOrigin = '';
    try {
      mainOrigin = new URL(mainUrl).origin;
    } catch {
      mainOrigin = '';
    }
    const out: Array<{ frameId: number; url: string }> = [];
    for (const f of raw) {
      if (out.length >= maxFrames) break;
      if (isNoiseIframeUrl(f.url)) continue;
      // Same-origin iframes are already traversed inline via el.contentDocument in the main frame
      try {
        if (mainOrigin && new URL(f.url).origin === mainOrigin) continue;
      } catch {
        continue;
      }
      out.push({ frameId: f.frameId, url: f.url });
    }
    return out;
  }

  private async mergeOopifSnapshots(
    tabId: number,
    mainSnap: SnapshotPayload,
    opts: SnapshotOptions,
  ): Promise<SnapshotPayload> {
    const rt = this.getRuntime(tabId);
    rt.refFrames.clear();
    rt.detachedFrames.clear();
    rt.refScriptFrames.clear();
    if (opts.selector || opts.section) {
      return mainSnap;
    }

    // Quiet Mode fast path: inspect cross-origin iframes via chrome.scripting (ZERO debugging bar!)
    if (this.useQuietScripting(tabId) && this.bridge.hasScriptingFrames?.()) {
      if (!mainSnap.hasCrossOriginIframes && !opts.find) {
        return mainSnap;
      }
      const quietFrames = await this.getSubstantiveQuietFrames(tabId, mainSnap.url, MAX_OOPIF_FRAMES);
      if (quietFrames.length === 0) return mainSnap;
      return await this.mergeFrameSnapshotsCommon(
        mainSnap,
        opts,
        quietFrames,
        async (frame, snapOpts) =>
          await this.bridge.call<SnapshotPayload>(
            'scripting.op',
            { tabId, frameId: frame.frameId, op: 'snapshot', args: snapOpts },
            DEFAULT_OOPIF_TIMEOUT_MS,
          ),
        (ref, frame) => {
          rt.refScriptFrames.set(ref, { frameId: frame.frameId, url: frame.url });
        },
      );
    }

    // Legacy / CDP path: lazily enable OOPiF auto-attach ONLY when the page actually has a visible cross-origin iframe
    if (mainSnap.hasCrossOriginIframes && !rt.oopifEnabled) {
      await this.ensureOopifAutoAttach(tabId);
      if (rt.oopifSessions.size === 0) {
        await sleep(50);
      }
    }
    if (rt.oopifSessions.size === 0) {
      return mainSnap;
    }

    const candidates = await this.getSubstantiveOopifs(tabId, MAX_OOPIF_FRAMES, DEFAULT_OOPIF_TIMEOUT_MS);
    if (candidates.length === 0) return mainSnap;

    return await this.mergeFrameSnapshotsCommon(
      mainSnap,
      opts,
      candidates.map((c) => ({ session: c.session, url: c.session.url })),
      async (entry, snapOpts) =>
        await this.evalInOopif<SnapshotPayload>(tabId, entry.session, buildSnapshotExpression(snapOpts), {
          timeoutMs: DEFAULT_OOPIF_TIMEOUT_MS,
        }),
      (ref, entry) => {
        rt.refFrames.set(ref, entry.session.sessionId);
      },
    );
  }

  private async mergeFrameSnapshotsCommon<T extends { url: string }>(
    mainSnap: SnapshotPayload,
    opts: SnapshotOptions,
    candidates: T[],
    evalFrameSnap: (candidate: T, snapOpts: SnapshotOptions) => Promise<SnapshotPayload | null>,
    recordRef: (ref: string, candidate: T) => void,
  ): Promise<SnapshotPayload> {
    let runningRefEnd = mainSnap.refEnd ?? mainSnap.refCount;
    let combinedText = mainSnap.text;
    const maxTotal = Math.max(500, opts.maxChars ?? 10000);
    let remainingBudget = Math.max(0, maxTotal - combinedText.length);
    let addedOopifMatches = false;

    const findPlaceholderLine = (lines: string[], frameUrl: string, allowAny: boolean): { index: number; indent: string; length: number } | null => {
      let hostToken = '';
      try {
        hostToken = new URL(frameUrl).host;
      } catch {
        hostToken = compactDisplayUrl(frameUrl, 24);
      }
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.includes('<cross-origin-iframe') && (!hostToken || line.includes(hostToken))) {
          const m = line.match(/^([ \t]*)/);
          return { index: i, indent: m ? m[1]! : '', length: line.length };
        }
      }
      if (allowAny) {
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          if (line.includes('<cross-origin-iframe')) {
            const m = line.match(/^([ \t]*)/);
            return { index: i, indent: m ? m[1]! : '', length: line.length };
          }
        }
      }
      return null;
    };

    for (const candidate of candidates) {
      const label = compactDisplayUrl(candidate.url, 64);
      const lines = combinedText.split('\n');
      const placeholder = findPlaceholderLine(lines, candidate.url, candidates.length === 1);

      // In normal snapshot/diff mode, skip frames whose placeholder was excluded by scope:"auto"/<main> or truncation
      if (!placeholder && !opts.find) continue;

      const headerLine = `${placeholder?.indent ?? ''}<iframe ${JSON.stringify(label)}>`;
      const replacedLen = placeholder ? placeholder.length : 0;
      const availableForBody = remainingBudget + replacedLen - headerLine.length - 4;
      if (availableForBody < 200) break;

      const frameBudget = Math.min(MAX_OOPIF_CHARS, availableForBody);
      try {
        const sub = await evalFrameSnap(candidate, {
          find: opts.find,
          scope: 'full',
          interactiveOnly: opts.interactiveOnly,
          maxChars: frameBudget,
          startRefSeq: runningRefEnd,
        });
        if (!sub || !sub.bodyLines || sub.bodyLines.length === 0) continue;

        const baseIndent = placeholder?.indent ?? '';
        const keptLines: string[] = [headerLine];
        const maxBlockChars = Math.max(headerLine.length, remainingBudget + replacedLen - (placeholder ? 0 : 1));
        let blockChars = headerLine.length;

        for (const l of sub.bodyLines) {
          const indented = `${baseIndent}  ${l}`;
          if (blockChars + 1 + indented.length > maxBlockChars) break;
          keptLines.push(indented);
          blockChars += 1 + indented.length;
        }
        if (keptLines.length <= 1) continue;

        // Only record refs that actually survived the strict maxChars cap
        for (const kl of keptLines.slice(1)) {
          const refMatch = kl.match(/\[(e\d+)\]/);
          if (refMatch) {
            const ref = refMatch[1]!;
            recordRef(ref, candidate);
            const n = Number(ref.slice(1));
            if (Number.isFinite(n) && n > runningRefEnd) runningRefEnd = n;
          }
        }
        addedOopifMatches = true;

        const block = keptLines.join('\n');
        if (placeholder) {
          lines.splice(placeholder.index, 1, block);
          combinedText = lines.join('\n');
        } else if (opts.find) {
          const noMatchMarker = `(no matches for ${JSON.stringify(opts.find)})`;
          if (combinedText.endsWith(noMatchMarker)) {
            combinedText = combinedText.slice(0, -noMatchMarker.length) + block;
          } else {
            combinedText = `${combinedText}\n${block}`;
          }
        }
        remainingBudget = Math.max(0, maxTotal - combinedText.length);
      } catch {
        // Cross-origin frame may have navigated, timed out, or detached mid-snapshot
      }
    }

    if (addedOopifMatches) {
      combinedText = combinedText.replace(/(\|\s*refs:\s*)\d+/, `$1${runningRefEnd}`);
    }

    return {
      ...mainSnap,
      refCount: runningRefEnd,
      refEnd: runningRefEnd,
      text: combinedText,
    };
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
    const rt = this.getRuntime(tabId);
    const quiet = this.useQuietScripting(tabId) && state !== 'networkidle';
    if (!quiet) {
      await this.ensurePageDomain(tabId).catch(() => undefined);
    }
    const deadline = Date.now() + timeoutMs;
    let pollAttempt = 0;
    const nextLoadDelay = () => {
      const steps = [25, 40, 65, 100];
      return steps[Math.min(pollAttempt++, steps.length - 1)]!;
    };
    while (Date.now() < deadline) {
      if (rt.pendingDialog) return;
      try {
        const info = quiet
          ? await this.bridge.call<{ readyState?: string; url?: string }>('scripting.op', { tabId, op: 'pageInfo' }).then((r) => ({
              ready: r?.readyState ?? '',
              href: r?.url ?? '',
            }))
          : await this.evalInTab<{ ready: string; href: string }>(
              tabId,
              '({ ready: document.readyState, href: location.href })',
            );
        const ready = info?.ready;
        if (avoidBlank && info?.href === 'about:blank') {
          await sleep(nextLoadDelay());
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
      await sleep(nextLoadDelay());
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
        if (!this.useQuietScripting(tabId)) {
          await this.ensurePageDomain(tabId).catch(() => undefined);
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
        const rawSnap = await this.runDomOp<SnapshotPayload>(
          tabId,
          'snapshot',
          effectiveOpts as Record<string, unknown>,
          () => buildSnapshotExpression(effectiveOpts),
        );
        const snap = await this.mergeOopifSnapshots(tabId, rawSnap, effectiveOpts);
        const prev = rt.lastSnapshot;
        rt.lastSnapshot = snap.text;
        rt.lastSnapshotAt = Date.now();
        rt.lastSnapshotOptions = effectiveOpts;
        rt.refsDirty = false;

        const { bodyLines: _bodyLines, ...publicSnap } = snap;
        if (mode === 'diff') {
          const diffed = computeSnapshotDiff(prev, snap.text);
          return { text: diffed.text, tabId, data: { ...publicSnap, isDiff: diffed.isDiff } };
        }
        return { text: snap.text, tabId, data: publicSnap };
      }

      if (mode === 'outline') {
        if (rt.pendingDialog) {
          return {
            text: `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
            tabId,
            data: { pendingDialog: rt.pendingDialog },
          };
        }
        const res = await this.runDomOp<{ url: string; title: string; sectionCount: number; text: string }>(
          tabId,
          'outline',
          undefined,
          () => buildOutlineExpression(),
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
        if (!this.useQuietScripting(tabId)) {
          await this.ensurePageDomain(tabId).catch(() => undefined);
        }
        const needle = input.find ?? input.filter;
        if (!needle) throw new Error('view mode:"find" requires `find` (keyword or phrase to locate)');
        const findOpts: SnapshotOptions = {
          selector: input.selector,
          section: input.section,
          find: needle,
          scope: input.scope ?? 'full',
          interactiveOnly: input.interactiveOnly,
          maxChars: input.maxChars ?? 6000,
        };
        const rawSnap = await this.runDomOp<SnapshotPayload>(
          tabId,
          'snapshot',
          findOpts as Record<string, unknown>,
          () => buildSnapshotExpression(findOpts),
        );
        const snap = await this.mergeOopifSnapshots(tabId, rawSnap, findOpts);
        const { bodyLines: _bodyLines, ...publicSnap } = snap;
        return { text: snap.text, tabId, data: publicSnap };
      }

      if (mode === 'text') {
        const textOpts = {
          selector: input.selector,
          section: input.section,
          find: input.find ?? input.filter,
          offset: input.offset,
          maxChars: input.maxChars,
        };
        const res = await this.runDomOp<{
          ok: boolean;
          error?: string;
          url?: string;
          text?: string;
          totalChars?: number;
          offset?: number;
          nextOffset?: number | null;
          hasMore?: boolean;
          scanTruncated?: boolean;
        }>(tabId, 'text', textOpts, () => buildExtractTextExpression(textOpts));
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract page text');
        let finalText = res.text ?? '';
        if (
          this.useQuietScripting(tabId) &&
          this.bridge.hasScriptingFrames?.() &&
          !input.selector &&
          !input.section &&
          !input.offset &&
          !res.hasMore
        ) {
          const maxChars = Math.max(200, Math.min(input.maxChars ?? 12000, 100000));
          const remBudget = maxChars - finalText.length;
          if (remBudget > 350) {
            const pInfo = await this.bridge
              .call<{ hasCrossOriginIframes?: boolean; url?: string }>('scripting.op', { tabId, op: 'pageInfo' })
              .catch(() => null);
            if (pInfo?.hasCrossOriginIframes) {
              const frames = await this.getSubstantiveQuietFrames(tabId, pInfo.url || res.url || '', 2);
              let left = remBudget;
              for (const f of frames) {
                if (left < 300) break;
                const sub = await this.bridge
                  .call<{ ok?: boolean; text?: string }>(
                    'scripting.op',
                    { tabId, frameId: f.frameId, op: 'text', args: { find: textOpts.find, maxChars: Math.min(2000, left - 60) } },
                    DEFAULT_OOPIF_TIMEOUT_MS,
                  )
                  .catch(() => null);
                const body = sub?.ok && sub.text ? sub.text.replace(/^# [^\n]+\n\n/, '').trim() : '';
                if (body && !body.startsWith('(no text matching')) {
                  const block = `\n\n--- iframe: ${shortIframeHost(f.url)} ---\n${body}`;
                  finalText += block;
                  left -= block.length;
                }
              }
            }
          }
        }
        return {
          text: finalText,
          tabId,
          data: {
            totalChars: res.totalChars,
            offset: res.offset,
            nextOffset: res.nextOffset,
            hasMore: res.hasMore,
            ...(res.scanTruncated ? { scanTruncated: true } : {}),
          },
        };
      }

      if (mode === 'markdown') {
        const mdOpts = {
          selector: input.selector,
          section: input.section,
          offset: input.offset,
          maxChars: input.maxChars,
        };
        const res = await this.runDomOp<{
          ok: boolean;
          error?: string;
          url?: string;
          text?: string;
          totalChars?: number;
          offset?: number;
          nextOffset?: number | null;
          hasMore?: boolean;
          scanTruncated?: boolean;
        }>(tabId, 'markdown', mdOpts, () => buildExtractMarkdownExpression(mdOpts));
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract markdown');
        let finalText = res.text ?? '';
        if (
          this.useQuietScripting(tabId) &&
          this.bridge.hasScriptingFrames?.() &&
          !input.selector &&
          !input.section &&
          !input.offset &&
          !res.hasMore
        ) {
          const maxChars = Math.max(200, Math.min(input.maxChars ?? 12000, 100000));
          const remBudget = maxChars - finalText.length;
          if (remBudget > 350) {
            const pInfo = await this.bridge
              .call<{ hasCrossOriginIframes?: boolean; url?: string }>('scripting.op', { tabId, op: 'pageInfo' })
              .catch(() => null);
            if (pInfo?.hasCrossOriginIframes) {
              const frames = await this.getSubstantiveQuietFrames(tabId, pInfo.url || res.url || '', 2);
              let left = remBudget;
              for (const f of frames) {
                if (left < 300) break;
                const sub = await this.bridge
                  .call<{ ok?: boolean; text?: string }>(
                    'scripting.op',
                    { tabId, frameId: f.frameId, op: 'markdown', args: { maxChars: Math.min(2000, left - 60) } },
                    DEFAULT_OOPIF_TIMEOUT_MS,
                  )
                  .catch(() => null);
                const body = sub?.ok && sub.text ? sub.text.replace(/^# [^\n]+\n\n/, '').trim() : '';
                if (body) {
                  const block = `\n\n--- iframe: ${shortIframeHost(f.url)} ---\n${body}`;
                  finalText += block;
                  left -= block.length;
                }
              }
            }
          }
        }
        return {
          text: finalText,
          tabId,
          data: {
            totalChars: res.totalChars,
            offset: res.offset,
            nextOffset: res.nextOffset,
            hasMore: res.hasMore,
            ...(res.scanTruncated ? { scanTruncated: true } : {}),
          },
        };
      }

      if (mode === 'html') {
        const htmlOpts = {
          selector: input.selector,
          section: input.section,
          rawHtml: input.rawHtml,
          offset: input.offset,
          maxChars: input.maxChars,
        };
        const res = await this.runDomOp<{
          ok: boolean;
          error?: string;
          text?: string;
          totalChars?: number;
          offset?: number;
          nextOffset?: number | null;
          hasMore?: boolean;
        }>(tabId, 'html', htmlOpts, () => buildCleanHtmlExpression(htmlOpts));
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract HTML');
        return {
          text: res.text ?? '',
          tabId,
          data: { totalChars: res.totalChars, offset: res.offset, nextOffset: res.nextOffset, hasMore: res.hasMore },
        };
      }

      if (mode === 'extract') {
        if (!input.schema || typeof input.schema !== 'object') {
          throw new Error('view mode:"extract" requires `schema` (e.g. { title: "h1", rows: { selector: "tbody tr", fields: { name: "td:nth-child(1)" } } })');
        }
        const extOpts = {
          schema: input.schema,
          selector: input.selector,
          section: input.section,
          limit: input.limit,
          maxChars: input.maxChars,
        };
        const res = await this.runDomOp<{ ok: boolean; error?: string; data?: unknown; text?: string }>(
          tabId,
          'extract',
          extOpts,
          () => buildExtractStructuredExpression(extOpts),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract structured data');
        return { text: res.text ?? 'null', tabId, data: res.data };
      }

      if (mode === 'tables') {
        const tblOpts = {
          selector: input.selector,
          section: input.section,
          limit: input.limit,
          maxChars: input.maxChars,
        };
        const res = await this.runDomOp<{ ok: boolean; error?: string; text?: string }>(
          tabId,
          'tables',
          tblOpts,
          () => buildExtractTablesExpression(tblOpts),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract tables');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'links') {
        const lnkOpts = {
          selector: input.selector,
          section: input.section,
          find: input.find ?? input.filter,
          limit: input.limit,
        };
        const res = await this.runDomOp<{ ok: boolean; error?: string; text?: string }>(
          tabId,
          'links',
          lnkOpts,
          () => buildExtractLinksExpression(lnkOpts),
        );
        if (!res?.ok) throw new Error(res?.error ?? 'Failed to extract links');
        return { text: res.text ?? '', tabId };
      }

      if (mode === 'screenshot') {
        return await this.captureScreenshot(tabId, input);
      }

      if (mode === 'downloads') {
        return await this.viewDownloads({ filter: input.filter, limit: input.limit });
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
        const level = input.level ?? 'all';
        const filter = input.filter?.toLowerCase();
        const limit = input.limit ?? 50;
        let items = rt.consoleEntries;
        if (level !== 'all') items = items.filter((e) => e.level === level);
        if (filter) items = items.filter((e) => e.text.toLowerCase().includes(filter));
        const sliced = items.slice(-limit);
        if (input.clear) rt.consoleEntries = [];
        if (sliced.length === 0) {
          return { text: rt.consoleEnabled ? 'No console messages captured.' : 'No console messages. Use capture_start to record them.', tabId, data: [] };
        }
        const lines = sliced.map((e) => `[${e.level}] ${e.text}${e.url ? ` (${e.url}:${e.line ?? 0})` : ''}`);
        return { text: lines.join('\n'), tabId, data: sliced };
      }

      if (mode === 'network') {
        const filter = input.filter?.toLowerCase();
        const limit = input.limit ?? 40;
        let items = rt.networkOrder
          .map((id) => rt.networkEntries.get(id)!)
          .filter(Boolean);
        if (filter) {
          const exactId = items.find((e) => e.requestId.toLowerCase() === filter);
          items = exactId
            ? [exactId]
            : items.filter(
                (e) =>
                  e.url.toLowerCase().includes(filter) ||
                  e.method.toLowerCase().includes(filter),
              );
        }
        const sliced = items.slice(-limit);
        if (input.clear) {
          rt.networkEntries.clear();
          rt.networkOrder = [];
        }
        if (sliced.length === 0) {
          return { text: rt.networkEnabled ? 'No network requests captured.' : 'No network requests. Use capture_start to record them.', tabId, data: [] };
        }
        const expandSingle = Boolean(filter && sliced.length === 1);
        const lines: string[] = [];
        for (const e of sliced) {
          const idTag = input.includeBodies ? ` [id=${e.requestId}]` : '';
          let line = `${e.method} ${e.status ?? (e.failed ? `ERR:${e.failed}` : 'pending')} ${e.resourceType ?? ''} ${e.durationMs ?? '-'}ms${idTag} ${e.url}`;
          const isApiPayload =
            e.resourceType === 'Fetch' ||
            e.resourceType === 'XHR' ||
            /json|xml|urlencoded/i.test(e.mimeType ?? '');
          if (
            rt.networkEnabled && input.includeBodies &&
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
                const formatted = formatNetworkBodyDigest(bodyRes.body, {
                  requestId: e.requestId,
                  expanded: expandSingle,
                  maxChars: input.maxChars,
                });
                line += `\n  body: ${formatted}`;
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
    }, input.mode === 'network' ? 'capture' : 'view ' + (input.mode ?? 'snapshot'));
  }

  private async captureScreenshot(tabId: number, input: ViewToolInput): Promise<ToolResult> {
    const format = input.format ?? 'jpeg';
    const quality = format === 'png' ? undefined : Math.max(10, Math.min(input.quality ?? 80, 100));
    const maxDim = input.maxDim ?? 1280;
    const quiet = this.useQuietScripting(tabId);
    const hasElementTarget = Boolean(input.ref || input.selector || input.section);

    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;

    if (hasElementTarget) {
      const targetOpts = { ref: input.ref, selector: input.selector, section: input.section };
      const target = await this.runDomOp<ResolvedElementInfo>(
        tabId,
        'resolveTarget',
        targetOpts,
        () => buildResolveTargetExpression(targetOpts),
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
      const vp = quiet
        ? await this.bridge
            .call<{ viewport?: { w: number; h: number; sx: number; sy: number } }>('scripting.op', { tabId, op: 'pageInfo' })
            .then((r) => r?.viewport)
            .catch(() => undefined)
        : await this.evalInTab<{ w: number; h: number; sx: number; sy: number }>(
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
    if (input.fullPage || (clip && hasElementTarget)) {
      params.captureBeyondViewport = true;
    }

    let annotateLegend = '';
    let annotateCount = 0;
    if (input.annotate) {
      const rt = this.getRuntime(tabId);
      const liveRefCount = quiet
        ? await this.bridge
            .call<{ liveRefCount?: number }>('scripting.op', { tabId, op: 'pageInfo' })
            .then((r) => r?.liveRefCount ?? 0)
            .catch(() => 0)
        : await this.evalInTab<number>(
            tabId,
            `(() => { const s = globalThis.__t3bRefs; if (!s) return 0; let n = 0; for (const el of s.values()) if (el && el.isConnected) n++; return n; })()`,
          ).catch(() => 0);
      if (rt.refsDirty || typeof liveRefCount !== 'number' || liveRefCount === 0) {
        rt.refFrames.clear();
        const autoOpts: SnapshotOptions = {
          selector: input.selector,
          section: input.section,
          scope: input.scope ?? 'full',
          interactiveOnly: true,
          maxChars: 12000,
        };
        const rawSnap = await this.runDomOp<SnapshotPayload>(
          tabId,
          'snapshot',
          autoOpts as Record<string, unknown>,
          () => buildSnapshotExpression(autoOpts),
        ).catch(() => null);
        if (rawSnap) {
          const merged = await this.mergeOopifSnapshots(tabId, rawSnap, autoOpts).catch(() => rawSnap);
          rt.lastSnapshot = merged.text;
          rt.lastSnapshotAt = Date.now();
          rt.lastSnapshotOptions = autoOpts;
          rt.refsDirty = false;
        }
      }
      const overlayOpts = {
        fullPage: input.fullPage,
        scale: clip?.scale ?? 1,
        clip: clip && (input.fullPage || hasElementTarget) ? { x: clip.x, y: clip.y, width: clip.width, height: clip.height } : undefined,
      };
      const overlayRes = await this.runDomOp<{ count: number; legend: string[] }>(
        tabId,
        'annotateOverlay',
        overlayOpts,
        () => buildAnnotateOverlayExpression(overlayOpts),
      ).catch(() => ({ count: 0, legend: [] }));
      annotateCount = overlayRes?.count ?? 0;
      if (overlayRes?.legend?.length) {
        const joined = overlayRes.legend.join(' | ');
        annotateLegend = '\nrefs: ' + (joined.length > 1500 ? joined.slice(0, 1500) + '…' : joined);
      }
    }

    let shotData: string | undefined;
    try {
      // Quiet Mode fast path: active-tab viewport screenshot via chrome.tabs.captureVisibleTab (ZERO debugging bar!)
      if (quiet && !input.fullPage && !hasElementTarget && format !== 'webp') {
        const vis = await this.bridge
          .call<{ ok?: boolean; base64?: string }>('tabs.captureVisible', {
            tabId,
            format,
            quality,
            maxDim,
          })
          .catch(() => null);
        if (vis?.ok && vis.base64) {
          shotData = vis.base64;
        }
      }
      if (!shotData) {
        const shot = await this.cdp<{ data: string }>(tabId, 'Page.captureScreenshot', params);
        shotData = shot.data;
      }
    } finally {
      if (input.annotate) {
        await this.runDomOp(tabId, 'removeAnnotateOverlay', undefined, () => buildRemoveAnnotateOverlayExpression()).catch(
          () => undefined,
        );
      }
    }
    const shot = { data: shotData };
    const mimeType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';

    let savedNote = '';
    if (input.savePath) {
      const outPath = path.resolve(input.savePath);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      savedNote = ` (saved to ${outPath})`;
    }

    const kb = Math.round((shot.data.length * 3) / 4 / 1024);
    const somNote = input.annotate ? `, ${annotateCount} labeled refs` : '';
    return {
      text: `Captured ${input.annotate ? 'annotated ' : ''}${format.toUpperCase()} screenshot (~${kb} KB${somNote})${savedNote}${annotateLegend}`,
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
    const batchStartedAt = Date.now();
    const needsResponseWait = steps.some((s) => s.action === 'wait' && Boolean(s.responseUrl));

    await this.withTabLock(tabId, async () => {
      const rt = this.getRuntime(tabId);
      let tempNetworkEnabled = false;
      if (needsResponseWait && !rt.networkEnabled) {
        await this.cdp(tabId, 'Network.enable');
        rt.networkEnabled = true;
        tempNetworkEnabled = true;
      }
      if (!this.useQuietScripting(tabId)) {
        await this.ensurePageDomain(tabId);
      }
      try {
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i]!;
          const nextStep = steps[i + 1];

          if (step.ref && rt.detachedFrames.has(step.ref)) {
            const previous = rt.detachedFrames.get(step.ref)!;
            await this.ensureOopifAutoAttach(tabId);
            if (!rt.oopifSessions.size) await sleep(50);
            const frame = [...rt.oopifSessions.values()].find(
              (session) => session.frameId === previous.frameId && session.url === previous.url,
            );
            if (!frame) throw new Error('Cross-origin iframe changed. Take a new snapshot.');
            rt.detachedFrames.delete(step.ref);
            rt.refFrames.set(step.ref, frame.sessionId);
          }
          // Support Playwright-style `[dialog, ..., click]` pre-arming in addition to `[click, dialog]`
          if (step.action === 'dialog' && !rt.pendingDialog && i < steps.length - 1) {
            await this.ensurePageDomain(tabId);
            rt.preArmedDialog = {
              accept: step.accept !== false,
              promptText: step.promptText,
            };
            stepOutputs.push(`dialog pre-armed (${step.accept !== false ? 'accept' : 'dismiss'})`);
            continue;
          }

          const armedBeforeStep = rt.preArmedDialog;
          const armedFromNext = !armedBeforeStep && step.action !== 'dialog' && nextStep?.action === 'dialog';
          const expectDialog = Boolean(armedBeforeStep) || armedFromNext;
          // Pre-arm dialog handler if the immediately following step is `dialog`, preventing click deadlock!
          if (armedFromNext && nextStep) {
            await this.ensurePageDomain(tabId);
            rt.preArmedDialog = {
              accept: nextStep.accept !== false,
              promptText: nextStep.promptText,
            };
          }
          const summary = await this.runSingleStep(tabId, step, expectDialog, batchStartedAt);
          stepOutputs.push(summary);

          if (armedBeforeStep && rt.preArmedDialog === undefined) {
            stepOutputs.push(`dialog ${armedBeforeStep.accept ? 'accepted' : 'dismissed'} (handled inline)`);
            continue;
          }
          if (armedFromNext && nextStep && rt.preArmedDialog === undefined) {
            // Pre-armed handler already fired and handled the dialog during `step`!
            stepOutputs.push(`dialog ${nextStep.accept !== false ? 'accepted' : 'dismissed'} (handled inline)`);
            i++;
            continue;
          }
          if (armedFromNext) {
            rt.preArmedDialog = undefined;
          }

          if (rt.pendingDialog && nextStep?.action !== 'dialog') {
            stepOutputs.push(
              `⚠ JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}" — call act({ action: "dialog", accept: true|false }) to answer it.`,
            );
            break;
          }
        }
      } finally {
        rt.preArmedDialog = undefined;
        if (tempNetworkEnabled) {
          await this.cdp(tabId, 'Network.disable').catch(() => undefined);
          rt.networkEnabled = false;
        }
      }
    }, 'act ' + steps.map((step) => step.action).join(', '));

    const summaryHeader = stepOutputs.join('\n');
    const rtAfter = this.getRuntime(tabId);
    rtAfter.refsDirty = true;

    if (returnView === 'none' || rtAfter.pendingDialog) {
      return { text: summaryHeader, tabId };
    }

    // Smart settle: 0ms for scroll/hover/wait, 16-18ms (1 frame) for SPA flushes,
    // and automatic domcontentloaded wait if a click/press triggered a full navigation.
    await this.settleAfterAct(tabId, steps);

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

  private async settleAfterAct(tabId: number, steps: ActStep[]): Promise<void> {
    const onlyPassive = steps.every(
      (s) => s.action === 'scroll' || s.action === 'hover' || s.action === 'wait',
    );
    if (onlyPassive) return;

    const hadNavAction = steps.some(
      (s) => s.action === 'goto' || s.action === 'back' || s.action === 'forward' || s.action === 'reload',
    );
    if (hadNavAction) {
      await sleep(25);
      return;
    }

    await sleep(18);

    const mayTriggerNav = steps.some(
      (s) => s.action === 'click' || s.action === 'dblclick' || s.action === 'press',
    );
    if (!mayTriggerNav) return;

    try {
      const ready = this.useQuietScripting(tabId)
        ? (await this.bridge.call<{ readyState?: string }>('scripting.op', { tabId, op: 'pageInfo' }, 500))?.readyState
        : await this.evalInTab<string>(tabId, 'document.readyState');
      if (ready === 'loading') {
        await this.waitForLoadState(tabId, 'domcontentloaded', 1500, false).catch(() => undefined);
      }
    } catch {
      // Transient navigation/context swap in progress — briefly wait for new document
      await this.waitForLoadState(tabId, 'domcontentloaded', 1500, false).catch(() => undefined);
    }
  }

  private async resolvePointOnce(
    tabId: number,
    step: ActStep,
    checkOcclusion: boolean,
    allowTextAsTarget: boolean,
    opts: { allowOopifFallback: boolean; oopifTimeoutMs: number },
  ): Promise<
    | { ok: true; x: number; y: number; info: ResolvedElementInfo; iframeHost?: string }
    | { ok: false; reason?: ResolveFailureReason; error: string }
  > {
    const rt = this.getRuntime(tabId);
    const exprOpts = {
      ref: step.ref,
      selector: step.selector,
      label: step.label,
      text: allowTextAsTarget ? step.text : undefined,
      role: step.role,
      forInput: !allowTextAsTarget,
      checkOcclusion,
    };

    // 1. Direct route if ref belongs to an OOPiF cross-origin iframe
    if (step.ref && rt.refFrames.has(step.ref)) {
      const sid = rt.refFrames.get(step.ref)!;
      const session = rt.oopifSessions.get(sid);
      if (!session) {
        return {
          ok: false,
          reason: 'stale_ref',
          error: `Ref ${step.ref} belonged to a detached cross-origin iframe. Take a fresh snapshot.`,
        };
      }
      const opDeadline = Date.now() + Math.max(200, opts.oopifTimeoutMs);
      const frameBox = await this.getOopifViewportBox(tabId, session, true, Math.max(200, opDeadline - Date.now()));
      if (!frameBox) {
        return { ok: false, reason: 'hidden', error: `Cross-origin iframe for ${step.ref} is not visible.` };
      }
      const info: ResolvedElementInfo = await this.evalInOopif<ResolvedElementInfo>(
        tabId,
        session,
        buildResolveTargetExpression(exprOpts),
        { timeoutMs: Math.max(200, opDeadline - Date.now()) },
      ).catch((e) => ({
        ok: false,
        reason: 'stale_ref' as const,
        error: e instanceof Error ? e.message : String(e),
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        tagName: '',
      }));
      if (!info?.ok) {
        return { ok: false, reason: info?.reason, error: info?.error ?? 'Failed to locate element in iframe' };
      }
      const freshBox =
        (await this.getOopifViewportBox(tabId, session, false, Math.max(200, opDeadline - Date.now()))) ?? frameBox;
      return {
        ok: true,
        x: Math.round(freshBox.left + info.x),
        y: Math.round(freshBox.top + info.y),
        info,
        iframeHost: shortIframeHost(session.url),
      };
    }

    // 2. Main frame resolution (0ms extra cost when found in main frame; quiet when scriptingOps available)
    const info = await this.runDomOp<ResolvedElementInfo>(
      tabId,
      'resolveTarget',
      exprOpts,
      () => buildResolveTargetExpression(exprOpts),
    );
    if (info?.ok) {
      return { ok: true, x: info.x, y: info.y, info };
    }

    // 3. Fallback: search substantive visible OOPiFs ONLY once main-frame polling has yielded its turn
    if (opts.allowOopifFallback && info?.reason === 'not_found' && !step.ref) {
      const opDeadline = Date.now() + Math.max(200, opts.oopifTimeoutMs);
      await this.ensureOopifsIfPageHasIframes(tabId);
      if (rt.oopifSessions.size > 0 && Date.now() < opDeadline) {
        const oopifs = await this.getSubstantiveOopifs(tabId, MAX_OOPIF_FRAMES, Math.max(200, opDeadline - Date.now()));
        for (const { session } of oopifs) {
          if (Date.now() >= opDeadline) break;
          const sub = await this.evalInOopif<ResolvedElementInfo>(
            tabId,
            session,
            buildResolveTargetExpression(exprOpts),
            { timeoutMs: Math.max(200, opDeadline - Date.now()) },
          ).catch(() => null);
          if (sub?.ok) {
            const frameBox = await this.getOopifViewportBox(
              tabId,
              session,
              true,
              Math.max(200, opDeadline - Date.now()),
            );
            if (!frameBox) continue;
            return {
              ok: true,
              x: Math.round(frameBox.left + sub.x),
              y: Math.round(frameBox.top + sub.y),
              info: sub,
              iframeHost: shortIframeHost(session.url),
            };
          }
        }
      }
    }

    return {
      ok: false,
      reason: info?.reason,
      error: info?.error ?? 'Failed to locate target element',
    };
  }

  private async resolvePoint(
    tabId: number,
    step: ActStep,
    checkOcclusion = false,
    allowTextAsTarget = true,
    requireEnabled = false,
  ): Promise<{ x: number; y: number; info?: ResolvedElementInfo; iframeHost?: string }> {
    if (typeof step.x === 'number' && typeof step.y === 'number') {
      return { x: Math.round(step.x), y: Math.round(step.y) };
    }

    const rt = this.getRuntime(tabId);
    const timeoutMs =
      step.timeoutMs !== undefined
        ? Math.max(0, Math.min(step.timeoutMs, 30_000))
        : DEFAULT_ACTION_TIMEOUT_MS;
    const startTime = Date.now();
    const deadline = startTime + timeoutMs;
    const oopifPassAt = timeoutMs === 0 ? startTime : startTime + Math.floor(timeoutMs * 0.75);
    let oopifChecked = false;
    let attempt = 0;
    let firstOccludedAt: number | undefined;
    let lastErr = 'Failed to locate target element';

    while (true) {
      if (rt.pendingDialog) {
        throw new Error(`JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}"`);
      }

      const now = Date.now();
      const shouldTryOopif = !oopifChecked && now >= oopifPassAt;
      if (shouldTryOopif) oopifChecked = true;
      const oopifTimeoutMs =
        timeoutMs === 0
          ? DEFAULT_OOPIF_TIMEOUT_MS
          : Math.max(200, Math.min(DEFAULT_OOPIF_TIMEOUT_MS, deadline - now));

      const res = await this.resolvePointOnce(tabId, step, checkOcclusion, allowTextAsTarget, {
        allowOopifFallback: shouldTryOopif,
        oopifTimeoutMs,
      });
      if (res.ok) {
        if (requireEnabled && res.info.disabled) {
          const desc = step.ref ?? step.selector ?? step.label ?? step.text ?? res.info.name ?? 'element';
          lastErr = `Element ${JSON.stringify(desc)} remained disabled`;
        } else if (checkOcclusion && res.info.occludedBy) {
          firstOccludedAt ??= Date.now();
          const occLimit = Math.min(deadline, firstOccludedAt + 350);
          if (Date.now() >= occLimit) {
            return { x: res.x, y: res.y, info: res.info, iframeHost: res.iframeHost };
          }
          lastErr = `Element overlapped by ${res.info.occludedBy}`;
        } else {
          return { x: res.x, y: res.y, info: res.info, iframeHost: res.iframeHost };
        }
      } else {
        lastErr = res.error;
        if (!isTransientReason(res.reason)) {
          throw new Error(lastErr);
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${lastErr}` : lastErr);
      }
      attempt++;
      await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
    }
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

  private async runQuietClick(
    tabId: number,
    step: ActStep,
    clickCount: 1 | 2,
  ): Promise<
    | { ok: true; text: string }
    | { ok: false; fallbackToCdp: boolean }
  > {
    const rt = this.getRuntime(tabId);
    const timeoutMs =
      step.timeoutMs !== undefined
        ? Math.max(0, Math.min(step.timeoutMs, 30_000))
        : DEFAULT_ACTION_TIMEOUT_MS;
    const startTime = Date.now();
    const deadline = startTime + timeoutMs;
    const oopifPassAt = timeoutMs === 0 ? startTime : startTime + Math.floor(timeoutMs * 0.75);
    let oopifChecked = false;
    let attempt = 0;
    let firstOccludedAt: number | undefined;
    let lastErr = 'Failed to click target element';

    while (true) {
      if (rt.pendingDialog) {
        throw new Error(`JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}"`);
      }
      const now = Date.now();
      const allowOccluded = firstOccludedAt !== undefined && now >= Math.min(deadline, firstOccludedAt + 350);
      type DomClickRes = {
        ok: boolean;
        reason?: ResolveFailureReason | 'needs_cdp_dialog' | 'needs_cdp_trusted';
        error?: string;
        x?: number;
        y?: number;
        occludedBy?: string;
      };

      const directScriptFrame = step.ref ? rt.refScriptFrames.get(step.ref) : undefined;
      let iframeHost = directScriptFrame ? shortIframeHost(directScriptFrame.url) : undefined;
      let timedOutForDialog = false;
      const clickArgs = {
        ref: step.ref,
        selector: step.selector,
        label: step.label,
        text: step.text,
        role: step.role,
        x: step.x,
        y: step.y,
        button: 'left',
        clickCount,
        requireEnabled: true,
        checkOcclusion: true,
        allowOccluded,
      };
      let res = await this.bridge
        .call<DomClickRes>(
          'scripting.op',
          { tabId, ...(directScriptFrame ? { frameId: directScriptFrame.frameId } : {}), op: 'domClick', args: clickArgs },
          2000,
        )
        .catch((err) => {
          if (err instanceof Error && /timed out/i.test(err.message)) {
            timedOutForDialog = true;
            return null;
          }
          throw err;
        });

      // Quiet Mode cross-origin iframe fallback (ZERO debugging bar!) once main frame has yielded
      if (
        !timedOutForDialog &&
        res &&
        !res.ok &&
        res.reason === 'not_found' &&
        !step.ref &&
        !directScriptFrame &&
        !oopifChecked &&
        now >= oopifPassAt &&
        this.bridge.hasScriptingFrames?.()
      ) {
        oopifChecked = true;
        const pInfo = await this.bridge
          .call<{ hasCrossOriginIframes?: boolean; url?: string }>('scripting.op', { tabId, op: 'pageInfo' })
          .catch(() => null);
        if (pInfo?.hasCrossOriginIframes) {
          const frames = await this.getSubstantiveQuietFrames(tabId, pInfo.url || '', MAX_OOPIF_FRAMES);
          for (const f of frames) {
            const sub = await this.bridge
              .call<DomClickRes>('scripting.op', { tabId, frameId: f.frameId, op: 'domClick', args: clickArgs }, 2000)
              .catch(() => null);
            if (sub?.ok || (sub && sub.reason !== 'not_found')) {
              res = sub;
              iframeHost = shortIframeHost(f.url);
              break;
            }
          }
        }
      }

      if (timedOutForDialog) {
        throw new Error('Click timed out. Check the page for a dialog or completed action before retrying.');
      }

      if (res?.ok) {
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        const warn = res.occludedBy ? ` (note: overlapped by ${res.occludedBy})` : '';
        const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${res.x},${res.y})`;
        return { ok: true, text: `${step.action} ${targetDesc}${iframeNote}${warn}` };
      }

      if (res?.reason === 'needs_cdp_dialog' || res?.reason === 'needs_cdp_trusted') {
        return { ok: false, fallbackToCdp: true };
      }

      if (res?.reason === 'occluded') {
        firstOccludedAt ??= Date.now();
        lastErr = res.error ?? `Element overlapped by ${res.occludedBy}`;
      } else {
        lastErr = res?.error ?? 'Failed to click target element';
        if (res?.reason === 'not_found' && !step.ref && !oopifChecked && now >= oopifPassAt) {
          oopifChecked = true;
          await this.ensureOopifsIfPageHasIframes(tabId);
          if (rt.oopifSessions.size > 0) {
            return { ok: false, fallbackToCdp: true };
          }
        }
        if (!isTransientReason(res?.reason)) {
          throw new Error(lastErr);
        }
      }

      if (Date.now() >= deadline) {
        throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${lastErr}` : lastErr);
      }
      attempt++;
      await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
    }
  }

  private async waitForResponseMatch(
    tabId: number,
    opts: { urlPart: string; status?: number; method?: string; includeBody?: boolean; sinceTs: number; timeoutMs: number },
  ): Promise<string> {
    const rt = this.getRuntime(tabId);
    const needle = opts.urlPart.toLowerCase();
    const wantMethod = opts.method?.toUpperCase();
    const matches = (e: NetworkEntry, finished: boolean): boolean => {
      if (e.ts < opts.sinceTs - 500) return false;
      if (!e.url.toLowerCase().includes(needle)) return false;
      if (wantMethod && e.method.toUpperCase() !== wantMethod) return false;
      if (opts.status !== undefined && e.status !== opts.status) return false;
      if (e.failed) return true;
      if (opts.includeBody) return Boolean(finished || e.finishedAt !== undefined);
      return e.status !== undefined;
    };

    let matched: NetworkEntry | undefined;
    for (let i = rt.networkOrder.length - 1; i >= 0; i--) {
      const e = rt.networkEntries.get(rt.networkOrder[i]!);
      if (e && matches(e, e.finishedAt !== undefined)) {
        matched = e;
        break;
      }
    }

    if (!matched) {
      matched = await new Promise<NetworkEntry>((resolve, reject) => {
        const onEvent = (entry: NetworkEntry, finished: boolean) => {
          if (matches(entry, finished)) {
            cleanup();
            resolve(entry);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Timed out after ${opts.timeoutMs}ms waiting for response matching "${opts.urlPart}"${opts.status ? ` (status ${opts.status})` : ''}`,
            ),
          );
        }, opts.timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          const idx = rt.responseListeners.indexOf(onEvent);
          if (idx !== -1) rt.responseListeners.splice(idx, 1);
        };
        rt.responseListeners.push(onEvent);
      });
    }

    const dur = matched.durationMs !== undefined ? ` ${matched.durationMs}ms` : '';
    let line = `wait response ${matched.method} ${matched.status ?? matched.failed ?? 'pending'}${dur} [id=${matched.requestId}] ${compactDisplayUrl(matched.url, 110)}`;
    if (opts.includeBody && !matched.failed) {
      try {
        const bodyRes = await this.cdp<{ body: string; base64Encoded?: boolean }>(tabId, 'Network.getResponseBody', {
          requestId: matched.requestId,
        });
        if (bodyRes.body && !bodyRes.base64Encoded) {
          line += `\n  body: ${formatNetworkBodyDigest(bodyRes.body, { requestId: matched.requestId, expanded: true })}`;
        }
      } catch {
        // body may be empty or evicted
      }
    }
    return line;
  }

  private async waitForDownloadMatch(opts: {
    filter?: string;
    sinceTs: number;
    timeoutMs: number;
  }): Promise<string> {
    const needle = opts.filter?.toLowerCase();
    const matches = (d: DownloadInfo & { observedAt: number }): boolean => {
      if (d.observedAt < opts.sinceTs - 1500) return false;
      if (d.state !== 'complete' && d.state !== 'interrupted') return false;
      if (needle) {
        return (
          (d.filename || '').toLowerCase().includes(needle) ||
          (d.url || '').toLowerCase().includes(needle)
        );
      }
      return true;
    };

    let matched: (DownloadInfo & { observedAt: number }) | undefined;
    for (const d of this.downloads.values()) {
      if (matches(d)) {
        matched = d;
        break;
      }
    }

    if (!matched) {
      matched = await new Promise<DownloadInfo & { observedAt: number }>((resolve, reject) => {
        const onDl = (d: DownloadInfo & { observedAt: number }) => {
          if (matches(d)) {
            cleanup();
            resolve(d);
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Timed out after ${opts.timeoutMs}ms waiting for Chrome download${opts.filter ? ` matching "${opts.filter}"` : ''}`,
            ),
          );
        }, opts.timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          const idx = this.downloadListeners.indexOf(onDl);
          if (idx !== -1) this.downloadListeners.splice(idx, 1);
        };
        this.downloadListeners.push(onDl);
      });
    }

    if (matched.state === 'interrupted') {
      throw new Error(`Download #${matched.id} interrupted: ${matched.error ?? 'unknown error'}`);
    }
    const base = matched.filename ? path.basename(matched.filename) : '(unnamed)';
    const size = formatBytes(matched.totalBytes ?? matched.bytesReceived);
    return `download complete #${matched.id}: ${base} (${size}) -> ${matched.filename}`;
  }

  private async runSingleStep(tabId: number, step: ActStep, expectDialog = false, batchStartedAt = Date.now()): Promise<string> {
    const rt = this.getRuntime(tabId);
    const quiet = this.useQuietScripting(tabId);

    switch (step.action) {
      case 'goto': {
        if (!step.url) throw new Error('goto requires url');
        const url = normalizeNavigateUrl(step.url);
        if (isRestrictedChromeUrl(url)) {
          throw new Error(`Cannot navigate agent tab to restricted Chrome internal page (${url}).`);
        }
        rt.isolatedWorldId = undefined;
        rt.refFrames.clear();
        rt.detachedFrames.clear();
        rt.refScriptFrames.clear();
        if (quiet && step.waitUntil !== 'networkidle' && !expectDialog) {
          await this.bridge.call('tabs.navigate', {
            tabId,
            url,
            waitForLoad: true,
            timeoutMs: step.timeoutMs ?? 20_000,
          });
          await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 20_000);
          return `goto ${url}`;
        }
        await this.ensurePageDomain(tabId);
        await this.cdp(tabId, 'Page.navigate', { url });
        await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 20_000);
        return `goto ${url}`;
      }

      case 'back': {
        if (quiet && !expectDialog) {
          rt.isolatedWorldId = undefined;
          rt.refFrames.clear();
          const bres = await this.bridge.call<{ unchanged?: boolean }>('tabs.goBack', { tabId });
          if (bres?.unchanged) return 'back (already at start of history)';
          await this.waitForLoadState(tabId, 'domcontentloaded', step.timeoutMs ?? 15_000);
          const url = await this.getTabUrl(tabId).catch(() => '');
          return `back -> ${url}`;
        }
        await this.ensurePageDomain(tabId);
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
        if (quiet && !expectDialog) {
          rt.isolatedWorldId = undefined;
          rt.refFrames.clear();
          const fres = await this.bridge.call<{ unchanged?: boolean }>('tabs.goForward', { tabId });
          if (fres?.unchanged) return 'forward (already at end of history)';
          await this.waitForLoadState(tabId, 'domcontentloaded', step.timeoutMs ?? 15_000);
          const url = await this.getTabUrl(tabId).catch(() => '');
          return `forward -> ${url}`;
        }
        await this.ensurePageDomain(tabId);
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
        rt.refFrames.clear();
        rt.detachedFrames.clear();
        rt.refScriptFrames.clear();
        if (quiet && step.waitUntil !== 'networkidle' && !expectDialog) {
          await this.bridge.call('tabs.reload', { tabId, timeoutMs: step.timeoutMs ?? 15_000 });
          await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 15_000);
          return 'reload';
        }
        await this.ensurePageDomain(tabId);
        await this.cdp(tabId, 'Page.reload', { ignoreCache: false });
        await this.waitForLoadState(tabId, step.waitUntil ?? 'domcontentloaded', step.timeoutMs ?? 15_000);
        return 'reload';
      }

      case 'click':
      case 'dblclick':
      case 'rightclick': {
        const canQuietClick =
          quiet &&
          !step.trusted &&
          !expectDialog &&
          step.action !== 'rightclick' &&
          !(step.modifiers && step.modifiers.length > 0) &&
          !(step.ref && rt.refFrames.has(step.ref));
        if (canQuietClick) {
          const qres = await this.runQuietClick(tabId, step, step.action === 'dblclick' ? 2 : 1);
          if (qres.ok) return qres.text;
        }
        await this.ensurePageDomain(tabId);
        const { x, y, info, iframeHost } = await this.resolvePoint(tabId, step, true, true, true);
        const button = step.action === 'rightclick' ? 'right' : 'left';
        const clickCount = step.action === 'dblclick' ? 2 : 1;
        await this.dispatchMouseClick(tabId, x, y, button, clickCount, modifierBitmask(step.modifiers));
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        const warn = info?.occludedBy ? ` (note: overlapped by ${info.occludedBy})` : '';
        const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`;
        return `${step.action} ${targetDesc}${iframeNote}${warn}`;
      }

      case 'hover': {
        if (quiet && !step.trusted && !(step.ref && rt.refFrames.has(step.ref)) && step.x === undefined) {
          const timeoutMs =
            step.timeoutMs !== undefined ? Math.max(0, Math.min(step.timeoutMs, 30_000)) : DEFAULT_ACTION_TIMEOUT_MS;
          const deadline = Date.now() + timeoutMs;
          let attempt = 0;
          let fellBackToOopif = false;
          const sf = step.ref ? rt.refScriptFrames.get(step.ref) : undefined;
          while (true) {
            const hres = await this.bridge.call<{ ok?: boolean; reason?: ResolveFailureReason; x?: number; y?: number; error?: string }>(
              'scripting.op',
              {
                tabId,
                ...(sf ? { frameId: sf.frameId } : {}),
                op: 'domHover',
                args: { ref: step.ref, selector: step.selector, label: step.label, text: step.text, role: step.role },
              },
            );
            if (hres?.ok) {
              const iframeNote = sf ? ` (in iframe ${shortIframeHost(sf.url)})` : '';
              const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${hres.x},${hres.y})`;
              return `hover ${targetDesc}${iframeNote}`;
            }
            if (hres?.reason === 'not_found' && !step.ref && Date.now() >= deadline) {
              await this.ensureOopifsIfPageHasIframes(tabId);
              if (rt.oopifSessions.size > 0) {
                fellBackToOopif = true;
                break;
              }
            }
            if (!isTransientReason(hres?.reason) || Date.now() >= deadline) {
              throw new Error(hres?.error ?? 'Failed to hover target element');
            }
            attempt++;
            await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
          }
          if (!fellBackToOopif) return 'hover';
        }
        const { x, y, iframeHost } = await this.resolvePoint(tabId, step, false, true, false);
        await this.cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        const targetDesc = step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`;
        return `hover ${targetDesc}${iframeNote}`;
      }

      case 'fill': {
        const val = step.value ?? step.text ?? '';
        const fillArgs = {
          ref: step.ref,
          selector: step.selector,
          label: step.label,
          role: step.role,
          value: val,
          clear: step.clear,
        };
        const fillExpr = buildFillExpression(fillArgs);
        type FillRes = {
          ok: boolean;
          reason?: ResolveFailureReason;
          error?: string;
          needsInsertText?: boolean;
          clearSelected?: boolean;
        };
        const timeoutMs =
          step.timeoutMs !== undefined
            ? Math.max(0, Math.min(step.timeoutMs, 30_000))
            : DEFAULT_ACTION_TIMEOUT_MS;
        const startTime = Date.now();
        const deadline = startTime + timeoutMs;
        const oopifPassAt = timeoutMs === 0 ? startTime : startTime + Math.floor(timeoutMs * 0.75);
        let oopifChecked = false;
        let attempt = 0;
        let lastErr = 'Failed to fill element';
        let res: FillRes | null = null;
        let iframeHost: string | undefined;

        while (true) {
          if (rt.pendingDialog) {
            throw new Error(`JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}"`);
          }
          const now = Date.now();
          const remMs =
            timeoutMs === 0
              ? DEFAULT_OOPIF_TIMEOUT_MS
              : Math.max(200, Math.min(DEFAULT_OOPIF_TIMEOUT_MS, deadline - now));
          if (step.ref && rt.refScriptFrames.has(step.ref)) {
            const sf = rt.refScriptFrames.get(step.ref)!;
            iframeHost = shortIframeHost(sf.url);
            res = await this.bridge.call<FillRes>(
              'scripting.op',
              { tabId, frameId: sf.frameId, op: 'fill', args: fillArgs },
              remMs,
            );
          } else if (step.ref && rt.refFrames.has(step.ref)) {
            const session = rt.oopifSessions.get(rt.refFrames.get(step.ref)!);
            if (!session) throw new Error(`Ref ${step.ref} belonged to a detached cross-origin iframe. Take a fresh snapshot.`);
            iframeHost = shortIframeHost(session.url);
            res = await this.evalInOopif<FillRes>(tabId, session, fillExpr, { timeoutMs: remMs });
          } else {
            res = await this.runDomOp<FillRes>(tabId, 'fill', fillArgs, () => fillExpr);
            if (res && !res.ok && res.reason === 'not_found' && !step.ref && !oopifChecked && now >= oopifPassAt) {
              oopifChecked = true;
              if (quiet && this.bridge.hasScriptingFrames?.()) {
                const pInfo = await this.bridge
                  .call<{ hasCrossOriginIframes?: boolean; url?: string }>('scripting.op', { tabId, op: 'pageInfo' })
                  .catch(() => null);
                if (pInfo?.hasCrossOriginIframes) {
                  const frames = await this.getSubstantiveQuietFrames(tabId, pInfo.url || '', MAX_OOPIF_FRAMES);
                  for (const f of frames) {
                    const sub = await this.bridge
                      .call<FillRes>('scripting.op', { tabId, frameId: f.frameId, op: 'fill', args: fillArgs }, remMs)
                      .catch(() => null);
                    if (sub?.ok || (sub && sub.reason !== 'not_found')) {
                      res = sub;
                      iframeHost = shortIframeHost(f.url);
                      break;
                    }
                  }
                }
              } else {
                const opDeadline = Date.now() + remMs;
                await this.ensureOopifsIfPageHasIframes(tabId);
                if (rt.oopifSessions.size > 0 && Date.now() < opDeadline) {
                  const oopifs = await this.getSubstantiveOopifs(tabId, MAX_OOPIF_FRAMES, Math.max(200, opDeadline - Date.now()));
                  for (const { session } of oopifs) {
                    if (Date.now() >= opDeadline) break;
                    const sub = await this.evalInOopif<FillRes>(tabId, session, fillExpr, {
                      timeoutMs: Math.max(200, opDeadline - Date.now()),
                    }).catch(() => null);
                    if (sub?.ok || (sub && sub.reason !== 'not_found')) {
                      res = sub;
                      iframeHost = shortIframeHost(session.url);
                      break;
                    }
                  }
                }
              }
            }
          }
          if (res?.ok) break;
          lastErr = res?.error ?? 'Failed to fill element';
          if (!isTransientReason(res?.reason) || Date.now() >= deadline) {
            throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${lastErr}` : lastErr);
          }
          attempt++;
          await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
        }

        if (res.needsInsertText) {
          if (res.clearSelected) {
            await this.pressKey(tabId, 'Backspace');
          }
          if (val.length > 0) {
            await this.cdp(tabId, 'Input.insertText', { text: val });
          }
        }
        if (step.submit) {
          if (quiet && !res.needsInsertText && !iframeHost && !expectDialog) {
            const pr = await this.bridge
              .call<{ needsCdp?: boolean }>('scripting.op', { tabId, op: 'domPressKey', args: { key: 'Enter' } })
              .catch(() => ({ needsCdp: true }));
            if (pr?.needsCdp) await this.pressKey(tabId, 'Enter');
          } else {
            await this.pressKey(tabId, 'Enter');
          }
        }
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        return `fill ${step.ref ?? step.selector ?? step.label ?? 'active'} (${val.length} chars)${step.submit ? ' + Enter' : ''}${iframeNote}`;
      }

      case 'type': {
        const text = step.text ?? step.value ?? '';
        const delayMs = step.delayMs ?? 0;
        if (
          quiet &&
          !step.trusted &&
          delayMs === 0 &&
          !step.clear &&
          !(step.ref && rt.refFrames.has(step.ref)) &&
          step.x === undefined &&
          !expectDialog
        ) {
          const tres = await this.bridge
            .call<{ ok?: boolean; needsCdp?: boolean; error?: string }>('scripting.op', {
              tabId,
              op: 'domType',
              args: { ref: step.ref, selector: step.selector, label: step.label, role: step.role, text },
            })
            .catch(() => ({ ok: false, needsCdp: true }));
          if (tres?.ok && !tres.needsCdp) {
            if (step.submit) {
              const pr = await this.bridge
                .call<{ needsCdp?: boolean }>('scripting.op', { tabId, op: 'domPressKey', args: { key: 'Enter' } })
                .catch(() => ({ needsCdp: true }));
              if (pr?.needsCdp) await this.pressKey(tabId, 'Enter');
            }
            return `type (${text.length} chars)${step.submit ? ' + Enter' : ''}`;
          }
        }
        await this.ensurePageDomain(tabId);
        if (step.ref || step.selector || step.label || (step.x !== undefined && step.y !== undefined)) {
          const { x, y } = await this.resolvePoint(tabId, step, false, false, true);
          await this.dispatchMouseClick(tabId, x, y);
        }
        if (step.clear) {
          await this.pressKey(tabId, 'Control+a');
          await this.pressKey(tabId, 'Backspace');
        }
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
        const hasModChord = key.includes('+') || Boolean(step.modifiers && step.modifiers.length > 0);
        if (quiet && !step.trusted && !hasModChord && !expectDialog && !(step.ref && rt.refFrames.has(step.ref))) {
          if (step.ref || step.selector || step.label) {
            await this.runQuietClick(tabId, step, 1);
          }
          const pr = await this.bridge
            .call<{ ok?: boolean; needsCdp?: boolean }>('scripting.op', { tabId, op: 'domPressKey', args: { key } })
            .catch(() => ({ ok: false, needsCdp: true }));
          if (pr?.ok && !pr.needsCdp) {
            return `press ${key}`;
          }
        }
        await this.ensurePageDomain(tabId);
        if (step.ref || step.selector || step.label) {
          const { x, y } = await this.resolvePoint(tabId, step, false, false, false);
          await this.dispatchMouseClick(tabId, x, y);
        }
        await this.pressKey(tabId, key, step.modifiers);
        return `press ${key}`;
      }

      case 'select': {
        const value = step.value ?? step.text;
        if (value === undefined) throw new Error('select requires value');
        const selectArgs = { ref: step.ref, selector: step.selector, label: step.label, value };
        const selectExpr = buildSelectExpression(selectArgs);
        type SelectRes = { ok: boolean; reason?: ResolveFailureReason; error?: string; selectedText?: string };
        const timeoutMs =
          step.timeoutMs !== undefined
            ? Math.max(0, Math.min(step.timeoutMs, 30_000))
            : DEFAULT_ACTION_TIMEOUT_MS;
        const startTime = Date.now();
        const deadline = startTime + timeoutMs;
        const oopifPassAt = timeoutMs === 0 ? startTime : startTime + Math.floor(timeoutMs * 0.75);
        let oopifChecked = false;
        let attempt = 0;
        let lastErr = 'Failed to select option';
        let res: SelectRes | null = null;
        let iframeHost: string | undefined;

        while (true) {
          if (rt.pendingDialog) {
            throw new Error(`JavaScript ${rt.pendingDialog.type} dialog open: "${rt.pendingDialog.message}"`);
          }
          const now = Date.now();
          const remMs =
            timeoutMs === 0
              ? DEFAULT_OOPIF_TIMEOUT_MS
              : Math.max(200, Math.min(DEFAULT_OOPIF_TIMEOUT_MS, deadline - now));
          if (step.ref && rt.refScriptFrames.has(step.ref)) {
            const sf = rt.refScriptFrames.get(step.ref)!;
            iframeHost = shortIframeHost(sf.url);
            res = await this.bridge.call<SelectRes>(
              'scripting.op',
              { tabId, frameId: sf.frameId, op: 'select', args: selectArgs },
              remMs,
            );
          } else if (step.ref && rt.refFrames.has(step.ref)) {
            const session = rt.oopifSessions.get(rt.refFrames.get(step.ref)!);
            if (!session) throw new Error(`Ref ${step.ref} belonged to a detached cross-origin iframe. Take a fresh snapshot.`);
            iframeHost = shortIframeHost(session.url);
            res = await this.evalInOopif<SelectRes>(tabId, session, selectExpr, { timeoutMs: remMs });
          } else {
            res = await this.runDomOp<SelectRes>(tabId, 'select', selectArgs, () => selectExpr);
            if (res && !res.ok && res.reason === 'not_found' && !step.ref && !oopifChecked && now >= oopifPassAt) {
              oopifChecked = true;
              if (quiet && this.bridge.hasScriptingFrames?.()) {
                const pInfo = await this.bridge
                  .call<{ hasCrossOriginIframes?: boolean; url?: string }>('scripting.op', { tabId, op: 'pageInfo' })
                  .catch(() => null);
                if (pInfo?.hasCrossOriginIframes) {
                  const frames = await this.getSubstantiveQuietFrames(tabId, pInfo.url || '', MAX_OOPIF_FRAMES);
                  for (const f of frames) {
                    const sub = await this.bridge
                      .call<SelectRes>('scripting.op', { tabId, frameId: f.frameId, op: 'select', args: selectArgs }, remMs)
                      .catch(() => null);
                    if (sub?.ok || (sub && sub.reason !== 'not_found')) {
                      res = sub;
                      iframeHost = shortIframeHost(f.url);
                      break;
                    }
                  }
                }
              } else {
                const opDeadline = Date.now() + remMs;
                await this.ensureOopifsIfPageHasIframes(tabId);
                if (rt.oopifSessions.size > 0 && Date.now() < opDeadline) {
                  const oopifs = await this.getSubstantiveOopifs(tabId, MAX_OOPIF_FRAMES, Math.max(200, opDeadline - Date.now()));
                  for (const { session } of oopifs) {
                    if (Date.now() >= opDeadline) break;
                    const sub = await this.evalInOopif<SelectRes>(tabId, session, selectExpr, {
                      timeoutMs: Math.max(200, opDeadline - Date.now()),
                    }).catch(() => null);
                    if (sub?.ok || (sub && sub.reason !== 'not_found')) {
                      res = sub;
                      iframeHost = shortIframeHost(session.url);
                      break;
                    }
                  }
                }
              }
            }
          }
          if (res?.ok) break;
          lastErr = res?.error ?? 'Failed to select option';
          if (!isTransientReason(res?.reason) || Date.now() >= deadline) {
            throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${lastErr}` : lastErr);
          }
          attempt++;
          await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
        }
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        return `select ${step.ref ?? step.selector ?? step.label} -> "${res.selectedText}"${iframeNote}`;
      }

      case 'check':
      case 'uncheck': {
        const wantChecked = step.action === 'check';
        if (quiet && !step.trusted && !(step.ref && rt.refFrames.has(step.ref)) && step.x === undefined) {
          const timeoutMs =
            step.timeoutMs !== undefined ? Math.max(0, Math.min(step.timeoutMs, 30_000)) : DEFAULT_ACTION_TIMEOUT_MS;
          const deadline = Date.now() + timeoutMs;
          let attempt = 0;
          let lastErr = `Failed to ${step.action} element`;
          let fellBackToOopif = false;
          const sf = step.ref ? rt.refScriptFrames.get(step.ref) : undefined;
          while (true) {
            const cres = await this.bridge.call<{ ok?: boolean; reason?: ResolveFailureReason; error?: string }>('scripting.op', {
              tabId,
              ...(sf ? { frameId: sf.frameId } : {}),
              op: 'check',
              args: { ref: step.ref, selector: step.selector, label: step.label, text: step.text, role: step.role, checked: wantChecked },
            });
            if (cres?.ok) {
              const iframeNote = sf ? ` (in iframe ${shortIframeHost(sf.url)})` : '';
              return `${step.action} ${step.ref ?? step.selector ?? step.label ?? step.text}${iframeNote}`;
            }
            lastErr = cres?.error ?? lastErr;
            if (cres?.reason === 'not_found' && !step.ref && Date.now() >= deadline) {
              await this.ensureOopifsIfPageHasIframes(tabId);
              if (rt.oopifSessions.size > 0) {
                fellBackToOopif = true;
                break;
              }
            }
            if (!isTransientReason(cres?.reason) || Date.now() >= deadline) {
              throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${lastErr}` : lastErr);
            }
            attempt++;
            await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
          }
          if (!fellBackToOopif) return `${step.action}`;
        }
        const { x, y, info, iframeHost } = await this.resolvePoint(tabId, step, false, true, true);
        if (info?.checked !== wantChecked) {
          await this.dispatchMouseClick(tabId, x, y);
        }
        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        return `${step.action} ${step.ref ?? step.selector ?? step.label ?? step.text ?? `(${x},${y})`}${iframeNote}`;
      }

      case 'drag': {
        if (
          quiet &&
          !step.trusted &&
          !(step.ref && rt.refFrames.has(step.ref)) &&
          !(step.toRef && rt.refFrames.has(step.toRef))
        ) {
          const dres = await this.bridge.call<{ ok?: boolean; from?: [number, number]; to?: [number, number]; error?: string }>(
            'scripting.op',
            {
              tabId,
              op: 'domDrag',
              args: {
                ref: step.ref,
                selector: step.selector,
                label: step.label,
                text: step.text,
                role: step.role,
                x: step.x,
                y: step.y,
                toRef: step.toRef,
                toSelector: step.toSelector,
                toX: step.toX,
                toY: step.toY,
              },
            },
          );
          if (dres?.ok && dres.from && dres.to) {
            return `drag (${dres.from[0]},${dres.from[1]}) -> (${dres.to[0]},${dres.to[1]})`;
          }
        }
        await this.ensurePageDomain(tabId);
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
        if (typeof step.x === 'number' && typeof step.y === 'number') {
          const dx = step.deltaX ?? (step.direction === 'left' ? -450 : step.direction === 'right' ? 450 : 0);
          const dy = step.deltaY ?? (step.direction === 'up' ? -600 : 600);
          await this.cdp(tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: step.x,
            y: step.y,
            deltaX: dx,
            deltaY: dy,
          });
          return `scroll wheel (${dx}, ${dy}) at (${step.x},${step.y})`;
        }

        const scrollArgs = {
          ref: step.ref,
          selector: step.selector,
          label: step.label,
          text: step.text,
          role: step.role,
          direction: step.direction,
          deltaX: step.deltaX,
          deltaY: step.deltaY,
        };
        const scrollExpr = buildScrollExpression(scrollArgs);
        const hasTarget = Boolean(step.ref || step.selector || step.label || step.text);
        const timeoutMs = hasTarget
          ? step.timeoutMs !== undefined
            ? Math.max(0, Math.min(step.timeoutMs, 30_000))
            : DEFAULT_ACTION_TIMEOUT_MS
          : 0;
        const deadline = Date.now() + timeoutMs;
        let attempt = 0;
        let res: ScrollResultInfo | null = null;
        let iframeHost: string | undefined;

        while (true) {
          if (step.ref && rt.refScriptFrames.has(step.ref)) {
            const sf = rt.refScriptFrames.get(step.ref)!;
            iframeHost = shortIframeHost(sf.url);
            res = await this.bridge.call<ScrollResultInfo>(
              'scripting.op',
              { tabId, frameId: sf.frameId, op: 'scroll', args: scrollArgs },
              DEFAULT_OOPIF_TIMEOUT_MS,
            );
          } else if (step.ref && rt.refFrames.has(step.ref)) {
            const session = rt.oopifSessions.get(rt.refFrames.get(step.ref)!);
            if (!session) throw new Error(`Ref ${step.ref} belonged to a detached cross-origin iframe. Take a fresh snapshot.`);
            const remMs = Math.max(200, Math.min(DEFAULT_OOPIF_TIMEOUT_MS, deadline - Date.now() || DEFAULT_OOPIF_TIMEOUT_MS));
            await this.getOopifViewportBox(tabId, session, true, remMs);
            iframeHost = shortIframeHost(session.url);
            res = await this.evalInOopif<ScrollResultInfo>(tabId, session, scrollExpr, { timeoutMs: remMs });
          } else {
            res = await this.runDomOp<ScrollResultInfo>(tabId, 'scroll', scrollArgs, () => scrollExpr);
          }
          if (res?.ok) break;
          const errMsg = res?.error ?? 'Scroll failed';
          if (!isTransientReason(res?.reason) || Date.now() >= deadline) {
            throw new Error(attempt > 0 && timeoutMs > 0 ? `Timed out after ${timeoutMs}ms: ${errMsg}` : errMsg);
          }
          attempt++;
          await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
        }

        const iframeNote = iframeHost ? ` (in iframe ${iframeHost})` : '';
        if (res.mode === 'intoView') {
          return `scroll to ${step.ref ?? step.selector ?? step.label ?? step.text} (${res.target})${iframeNote}`;
        }
        const dirLabel = step.direction ?? `(${res.dx},${res.dy})`;
        const edgeNote = res.atEdge ? ` — at ${res.atEdge}` : '';
        return `scroll ${dirLabel} ${res.target} (${res.pct}%${edgeNote}, ${res.scrollPos}/${res.maxScroll}px)${iframeNote}`;
      }

      case 'wait': {
        const timeoutMs = step.timeoutMs ?? 15_000;
        if (step.responseUrl) {
          return await this.waitForResponseMatch(tabId, {
            urlPart: step.responseUrl,
            status: step.status,
            method: step.method,
            includeBody: step.includeBody,
            sinceTs: batchStartedAt,
            timeoutMs,
          });
        }
        if (step.download) {
          return await this.waitForDownloadMatch({
            filter: typeof step.download === 'string' ? step.download : undefined,
            sinceTs: batchStartedAt,
            timeoutMs,
          });
        }
        if (typeof step.ms === 'number' && !step.selector && !step.text && !step.url) {
          await sleep(Math.min(step.ms, 30_000));
          return `wait ${step.ms}ms`;
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const matched = quiet
            ? await this.bridge
                .call<{ matched?: boolean }>('scripting.op', {
                  tabId,
                  op: 'waitCheck',
                  args: { selector: step.selector, text: step.text, url: step.url },
                })
                .then((r) => Boolean(r?.matched))
                .catch(() => false)
            : await this.evalInTab<boolean>(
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
        const timeoutMs =
          step.timeoutMs !== undefined
            ? Math.max(0, Math.min(step.timeoutMs, 30_000))
            : DEFAULT_ACTION_TIMEOUT_MS;
        const deadline = Date.now() + timeoutMs;

        // Route OOPiF refs directly to their cross-origin iframe session
        if (step.ref && rt.refFrames.has(step.ref)) {
          const session = rt.oopifSessions.get(rt.refFrames.get(step.ref)!);
          if (!session) throw new Error(`Ref ${step.ref} belonged to a detached cross-origin iframe. Take a fresh snapshot.`);
          const remMs = Math.max(200, Math.min(DEFAULT_OOPIF_TIMEOUT_MS, deadline - Date.now() || DEFAULT_OOPIF_TIMEOUT_MS));
          await this.cdpOnOopif(tabId, session.sessionId, 'DOM.getDocument', { depth: 1 }, remMs);
          const contextId = await this.ensureOopifIsolatedWorld(tabId, session, remMs);
          const expr = `(() => { const el = globalThis.__t3bRefs?.get(${JSON.stringify(step.ref)}); return el && el.isConnected ? el : null; })()`;
          const evalRes = await this.cdpOnOopif<{ result?: { objectId?: string; subtype?: string } }>(
            tabId,
            session.sessionId,
            'Runtime.evaluate',
            { expression: expr, contextId, returnByValue: false },
            remMs,
          );
          const objectId = evalRes.result?.objectId;
          if (!objectId || evalRes.result?.subtype === 'null') {
            throw new Error(`Ref ${step.ref} is stale or not found in iframe. Take a fresh snapshot.`);
          }
          try {
            const { nodeId } = await this.cdpOnOopif<{ nodeId: number }>(
              tabId,
              session.sessionId,
              'DOM.requestNode',
              { objectId },
              remMs,
            );
            await this.cdpOnOopif(
              tabId,
              session.sessionId,
              'DOM.setFileInputFiles',
              { nodeId, files: resolvedFiles },
              remMs,
            );
          } finally {
            await this.cdpOnOopif(tabId, session.sessionId, 'Runtime.releaseObject', { objectId }, 1000).catch(() => undefined);
          }
          return `upload ${resolvedFiles.length} file(s) (in iframe ${shortIframeHost(session.url)})`;
        }

        // Bridge chrome.scripting ISOLATED world refs/selectors (including Shadow DOM & same-origin iframes) to CDP DOM.setFileInputFiles
        let uploadMarker: string | undefined;
        if (quiet) {
          let markAttempt = 0;
          while (true) {
            const mres = await this.bridge.call<{ ok?: boolean; token?: string; reason?: ResolveFailureReason; error?: string }>(
              'scripting.op',
              {
                tabId,
                op: 'markUploadTarget',
                args: { ref: step.ref, selector: step.selector ?? (!step.ref && !step.label && !step.text && !step.role ? 'input[type="file"]' : undefined), label: step.label, text: step.text, role: step.role },
              },
            );
            if (mres?.ok && mres.token) {
              uploadMarker = mres.token;
              break;
            }
            if (!isTransientReason(mres?.reason) || Date.now() >= deadline) {
              throw new Error(mres?.error ?? 'File input element not found');
            }
            markAttempt++;
            await sleep(Math.min(nextPollDelayMs(markAttempt), Math.max(10, deadline - Date.now())));
          }
        }

        await this.cdp(tabId, 'DOM.getDocument', { depth: 1 });
        let attempt = 0;
        let objectId: string | undefined;

        try {
          while (true) {
            const contextId = await this.ensureIsolatedWorld(tabId);
            const expr = uploadMarker
              ? `(() => { const sel = '[data-t3b-upload=' + ${JSON.stringify(JSON.stringify(uploadMarker))} + ']'; const search = (doc) => { const direct = doc.querySelector(sel); if (direct) return direct; const stack = [doc.documentElement]; while (stack.length) { const c = stack.pop(); if (!c) continue; if (c.shadowRoot) { const h = c.shadowRoot.querySelector(sel); if (h) return h; for (const ch of c.shadowRoot.children) stack.push(ch); } if (c.tagName === 'IFRAME') { try { if (c.contentDocument) { const h = search(c.contentDocument); if (h) return h; } } catch {} } for (const ch of c.children) stack.push(ch); } return null; }; return search(document); })()`
              : step.ref
                ? `(() => { const el = globalThis.__t3bRefs?.get(${JSON.stringify(step.ref)}); return el && el.isConnected ? el : null; })()`
                : `document.querySelector(${JSON.stringify(step.selector ?? 'input[type="file"]')})`;
            const evalRes = await this.cdp<{ result?: { objectId?: string; subtype?: string } }>(tabId, 'Runtime.evaluate', {
              expression: expr,
              contextId,
              returnByValue: false,
            });
            if (evalRes.result?.objectId && evalRes.result.subtype !== 'null') {
              objectId = evalRes.result.objectId;
              break;
            }
            if (step.ref || uploadMarker || Date.now() >= deadline) {
              throw new Error(
                step.ref
                  ? `Ref ${step.ref} is stale or not found. Take a fresh snapshot.`
                  : `File input element not found (${step.selector ?? 'input[type="file"]'})`,
              );
            }
            attempt++;
            await sleep(Math.min(nextPollDelayMs(attempt), Math.max(10, deadline - Date.now())));
          }

          try {
            const { nodeId } = await this.cdp<{ nodeId: number }>(tabId, 'DOM.requestNode', { objectId });
            await this.cdp(tabId, 'DOM.setFileInputFiles', { nodeId, files: resolvedFiles });
          } finally {
            await this.cdp(tabId, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
          }
        } finally {
          if (uploadMarker) {
            await this.bridge.call('scripting.op', { tabId, op: 'unmarkUploadTarget', args: { token: uploadMarker } }).catch(() => undefined);
          }
        }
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
        if (!rt.emulated) return { text: 'No emulation was active.', tabId };
        await this.cdp(tabId, 'Emulation.clearDeviceMetricsOverride');
        await this.cdp(tabId, 'Emulation.setEmulatedMedia', { features: [] }).catch(() => undefined);
        await this.cdp(tabId, 'Emulation.clearGeolocationOverride').catch(() => undefined);
        rt.emulated = false;
        return { text: 'Reset viewport and device emulation overrides.', tabId };
      }

      if (input.action === 'capture_start') {
        const enabled: string[] = [];
        if (input.console !== false) {
          await this.cdp(tabId, 'Log.enable');
          await this.cdp(tabId, 'Runtime.enable');
          rt.consoleEnabled = true;
          enabled.push('console');
        }
        if (input.network !== false) {
          await this.cdp(tabId, 'Network.enable');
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

      if (input.action === 'storage') {
        const storageOp = input.storageOp ?? 'read';
        const storageType = input.storageType ?? 'all';
        const filter = input.filter?.toLowerCase();
        const keyTarget = input.key;
        const sections: string[] = [];
        const data: Record<string, unknown> = {};

        if (storageOp === 'set') {
          if (!keyTarget) throw new Error('manage storage set requires `key`');
          const rawVal = input.value ?? '';
          if (storageType === 'cookies') {
            const tabUrl = await this.getTabUrl(tabId);
            if (!tabUrl) throw new Error('Cannot set cookie: unable to determine current tab URL');
            const cookieRes = await this.cdp<{ success?: boolean }>(tabId, 'Network.setCookie', {
              name: keyTarget,
              value: rawVal,
              url: tabUrl,
            });
            if (cookieRes && cookieRes.success === false) {
              throw new Error(`Browser rejected cookie "${keyTarget}" for ${tabUrl}`);
            }
            const safeVal = redactStorageValue(keyTarget, rawVal);
            return { text: `cookies: set ${keyTarget} = ${safeVal}`, tabId, data: { setCookie: keyTarget } };
          }
          const targetStore = storageType === 'sessionStorage' ? 'sessionStorage' : 'localStorage';
          const setArgs = { storageOp: 'set' as const, storageType: targetStore as 'localStorage' | 'sessionStorage', key: keyTarget, value: rawVal };
          const setRes = await this.runDomOp<{ ok: boolean; error?: string }>(
            tabId,
            'storage',
            setArgs,
            () => buildStorageExpression(setArgs),
          );
          if (!setRes?.ok) throw new Error(setRes?.error ?? 'Failed to set storage key');
          const safeVal = redactStorageValue(keyTarget, rawVal);
          return { text: `${targetStore}: set ${keyTarget} = ${safeVal}`, tabId, data: { [targetStore]: keyTarget } };
        }

        const wantsWebStorage =
          storageType === 'all' || storageType === 'localStorage' || storageType === 'sessionStorage';
        if (wantsWebStorage) {
          const storageArgs = { storageOp, storageType, filter: input.filter, key: keyTarget };
          const webRes = await this.runDomOp<{
            ok: boolean;
            origin?: string;
            localStorage?: Array<{ key: string; value: string; length: number }>;
            sessionStorage?: Array<{ key: string; value: string; length: number }>;
            clearedLocal?: number;
            clearedSession?: number;
          }>(tabId, 'storage', storageArgs, () => buildStorageExpression(storageArgs));

          if (storageOp === 'clear') {
            if (webRes?.clearedLocal !== undefined) {
              sections.push(`localStorage: cleared ${webRes.clearedLocal} key(s)`);
              data.clearedLocal = webRes.clearedLocal;
            }
            if (webRes?.clearedSession !== undefined) {
              sections.push(`sessionStorage: cleared ${webRes.clearedSession} key(s)`);
              data.clearedSession = webRes.clearedSession;
            }
          } else {
            if (webRes?.localStorage) {
              const safe = webRes.localStorage.map((e) => ({ key: e.key, value: redactStorageValue(e.key, e.value) }));
              data.localStorage = safe;
              sections.push(
                safe.length
                  ? `localStorage (${safe.length}):\n` + safe.map((e) => `  ${e.key} = ${e.value}`).join('\n')
                  : 'localStorage: (empty)',
              );
            }
            if (webRes?.sessionStorage) {
              const safe = webRes.sessionStorage.map((e) => ({ key: e.key, value: redactStorageValue(e.key, e.value) }));
              data.sessionStorage = safe;
              sections.push(
                safe.length
                  ? `sessionStorage (${safe.length}):\n` + safe.map((e) => `  ${e.key} = ${e.value}`).join('\n')
                  : 'sessionStorage: (empty)',
              );
            }
          }
        }

        if (storageType === 'all' || storageType === 'cookies') {
          const tabUrl = await this.getTabUrl(tabId);
          const cookieRes = await this.cdp<{
            cookies?: Array<{
              name: string;
              value: string;
              domain: string;
              path: string;
              httpOnly?: boolean;
              secure?: boolean;
              sameSite?: string;
            }>;
          }>(tabId, 'Network.getCookies', tabUrl ? { urls: [tabUrl] } : {});
          let cookies = cookieRes.cookies ?? [];
          if (keyTarget) cookies = cookies.filter((c) => c.name === keyTarget);
          else if (filter) cookies = cookies.filter((c) => c.name.toLowerCase().includes(filter) || c.domain.toLowerCase().includes(filter));

          if (storageOp === 'clear') {
            let deleted = 0;
            for (const c of cookies) {
              await this.cdp(tabId, 'Network.deleteCookies', {
                name: c.name,
                url: tabUrl || undefined,
                domain: c.domain,
                path: c.path,
              }).catch(() => undefined);
              deleted++;
            }
            data.clearedCookies = deleted;
            sections.push(`cookies: cleared ${deleted} cookie(s)`);
          } else {
            const safeCookies = cookies.slice(0, 60).map((c) => ({
              name: c.name,
              value: redactStorageValue(c.name, c.value),
              domain: c.domain,
              path: c.path,
              httpOnly: Boolean(c.httpOnly),
              secure: Boolean(c.secure),
              sameSite: c.sameSite,
            }));
            data.cookies = safeCookies;
            sections.push(
              safeCookies.length
                ? `cookies (${safeCookies.length}${cookies.length > 60 ? ` of ${cookies.length}` : ''}):\n` +
                    safeCookies
                      .map((c) => {
                        const flags = [c.httpOnly ? 'HttpOnly' : '', c.secure ? 'Secure' : '', c.sameSite ? `SameSite=${c.sameSite}` : '']
                          .filter(Boolean)
                          .join(',');
                        return `  ${c.name} = ${c.value}${flags ? ` [${flags}]` : ''}`;
                      })
                      .join('\n')
                : 'cookies: (none)',
            );
          }
        }

        return { text: sections.join('\n\n') || '(no storage data)', tabId, data };
      }

      if (input.action === 'route') {
        const routeOp = input.routeOp ?? (input.urlPattern ? 'add' : 'list');
        const summarizeRoutes = (routes: NetworkRouteRule[]) =>
          routes.map((r) => ({ urlPattern: r.urlPattern, block: Boolean(r.block), status: r.status, hits: r.hits }));

        if (routeOp === 'list') {
          if (rt.routes.length === 0) return { text: '(no active request routes)', tabId, data: [] };
          const text = rt.routes
            .map((r, i) => {
              const mode = r.block ? 'BLOCK' : `MOCK ${r.status ?? 200}`;
              return `${i + 1}. [${mode}] ${r.urlPattern} (hits: ${r.hits})`;
            })
            .join('\n');
          return { text, tabId, data: summarizeRoutes(rt.routes) };
        }

        if (routeOp === 'clear') {
          const prevCount = rt.routes.length;
          const nextRoutes = input.urlPattern
            ? rt.routes.filter((r) => r.urlPattern !== input.urlPattern)
            : [];
          if (nextRoutes.length === 0) {
            await this.cdp(tabId, 'Fetch.disable').catch(() => undefined);
          } else {
            await this.cdp(tabId, 'Fetch.enable', {
              patterns: nextRoutes.map((r) => ({ urlPattern: r.cdpPattern })),
            });
          }
          rt.routes = nextRoutes;
          const removed = prevCount - rt.routes.length;
          return { text: `Cleared ${removed} route(s) (${rt.routes.length} remaining).`, tabId, data: summarizeRoutes(rt.routes) };
        }

        if (!input.urlPattern) {
          throw new Error('manage route add requires `urlPattern` (e.g. "/api/users" or "*://ads.*/*")');
        }
        if (!input.block && input.status === undefined && input.body === undefined) {
          throw new Error('manage route add requires either `block: true` or a mock `status`/`body`');
        }
        const cdpPattern = input.urlPattern.includes('*') ? input.urlPattern : `*${input.urlPattern}*`;
        const rule: NetworkRouteRule = {
          urlPattern: input.urlPattern,
          cdpPattern,
          block: Boolean(input.block),
          status: input.status,
          body: input.body,
          contentType: input.contentType,
          headers: input.headers,
          hits: 0,
        };
        const nextRoutes = [...rt.routes.filter((r) => r.urlPattern !== rule.urlPattern), rule].slice(-20);
        await this.cdp(tabId, 'Fetch.enable', {
          patterns: nextRoutes.map((r) => ({ urlPattern: r.cdpPattern })),
        });
        rt.routes = nextRoutes;
        const mode = rule.block ? 'block' : `mock status=${rule.status ?? 200}`;
        return {
          text: `Route active [${mode}]: ${rule.urlPattern} (${rt.routes.length} total)`,
          tabId,
          data: { urlPattern: rule.urlPattern, block: Boolean(rule.block), status: rule.status, hits: rule.hits },
        };
      }

      throw new Error(`Unsupported manage action for tab: ${String(input.action)}`);
    }, input.action === 'capture_start' || input.action === 'capture_stop' ? 'capture'
      : ['resize', 'emulate', 'reset_emulation'].includes(input.action) ? 'emulate'
      : input.action === 'storage' ? 'storage ' + (input.storageOp ?? 'read')
      : input.action);
  }

  public filterTabs(tabs: ChromeTabInfo[], query?: string): ChromeTabInfo[] {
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

    return filtered;
  }

  public formatTabList(tabs: ChromeTabInfo[], query?: string): string {
    const filtered = this.filterTabs(tabs, query);
    if (filtered.length === 0) return '(no matching Chrome tabs)';

    return filtered
      .map((t) => {
        const flags: string[] = [];
        if (t.active) flags.push('active');
        if (t.ownership === 'owned') flags.push(`owned:${t.task ?? 'Agent'}`);
        else if (t.ownership === 'borrowed') flags.push('user-tab:attached');
        if (t.ownership === 'owned') flags.push(t.keepOpen ? 'kept' : 'temporary');
        if (t.groupId >= 0) {
          const title = t.groupTitle && t.groupTitle !== t.task ? ` "${t.groupTitle}"` : '';
          flags.push(`group #${t.groupId}${title}${t.groupCollapsed ? ' collapsed' : ''}`);
        } else if (t.ownership === 'owned') flags.push('ungrouped');
        if (t.attached && t.ownership === 'user') flags.push('attached');
        if (t.protected) flags.push('protected');
        const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
        const title = (t.title || '(untitled)').replace(/\s+/g, ' ').slice(0, 70);
        return `#${t.tabId}${flagStr} ${title} — ${compactDisplayUrl(t.url)}`;
      })
      .join('\n');
  }
}
