import { normalizeUrlForDiff } from '../shared/url-match.js';

declare const __T3BROWSE_CONTENT_OPS_JS__: string | undefined;

/**
 * Compiled IIFE bundle of `src/shared/dom-ops.ts` (injected at build time by `scripts/build.mjs`).
 * Ensures BOTH Hybrid Quiet Mode (`chrome.scripting`) and CDP / OOPiF isolated-world fallbacks
 * run the exact same single-source-of-truth DOM engine with zero duplication or drift.
 */
export const CONTENT_OPS_BUNDLE: string =
  typeof __T3BROWSE_CONTENT_OPS_JS__ === 'string' ? __T3BROWSE_CONTENT_OPS_JS__ : '';

export interface SnapshotOptions {
  selector?: string;
  section?: string;
  find?: string;
  scope?: 'auto' | 'main' | 'full';
  interactiveOnly?: boolean;
  maxChars?: number;
  startRefSeq?: number;
}

export interface SnapshotPayload {
  url: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; scrollHeight: number };
  refStart?: number;
  refEnd?: number;
  refCount: number;
  truncated: boolean;
  hasCrossOriginIframes?: boolean;
  scopedTo?: string;
  omittedSummary?: string;
  text: string;
  bodyLines?: string[];
}

export type ResolveFailureReason =
  | 'stale_ref'
  | 'not_found'
  | 'invalid_selector'
  | 'invalid_target'
  | 'hidden'
  | 'disabled'
  | 'occluded'
  | 'not_select'
  | 'option_not_found'
  | 'not_editable';

export interface ResolvedElementInfo {
  ok: boolean;
  reason?: ResolveFailureReason;
  error?: string;
  x: number;
  y: number;
  docX?: number;
  docY?: number;
  width: number;
  height: number;
  tagName: string;
  type?: string;
  role?: string;
  name?: string;
  disabled?: boolean;
  checked?: boolean;
  isContentEditable?: boolean;
  occludedBy?: string;
}

export interface ScrollResultInfo {
  ok: boolean;
  reason?: ResolveFailureReason;
  error?: string;
  mode: 'intoView' | 'container' | 'window';
  target: string;
  dx: number;
  dy: number;
  scrollPos: number;
  maxScroll: number;
  pct: number;
  atEdge: 'top' | 'bottom' | 'left' | 'right' | null;
}

/**
 * Generates an isolated-world expression that lazily initializes `globalThis.__t3bRunOp` from
 * the single-source-of-truth compiled `dom-ops.ts` bundle (once per execution context) and invokes `op`.
 */
export function buildDomOpExpression(op: string, cfg?: Record<string, unknown>): string {
  const opJson = JSON.stringify(op);
  const cfgJson = cfg === undefined ? 'undefined' : JSON.stringify(cfg);
  return `(() => {
    if (typeof globalThis.__t3bRunOp !== 'function') {
      ${CONTENT_OPS_BUNDLE}
    }
    return globalThis.__t3bRunOp(${opJson}, ${cfgJson});
  })()`;
}

export function buildOutlineExpression(): string {
  return buildDomOpExpression('outline');
}

export function buildSnapshotExpression(opts: SnapshotOptions): string {
  return buildDomOpExpression('snapshot', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    scope: opts.scope ?? 'auto',
    interactiveOnly: Boolean(opts.interactiveOnly),
    maxChars: Math.max(500, Math.min(opts.maxChars ?? 10000, 80000)),
    startRefSeq: Math.max(0, Math.floor(opts.startRefSeq ?? 0)),
  });
}

export function buildResolveTargetExpression(target: {
  ref?: string;
  selector?: string;
  section?: string;
  label?: string;
  text?: string;
  role?: string;
  forInput?: boolean;
  checkOcclusion?: boolean;
}): string {
  return buildDomOpExpression('resolveTarget', {
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    section: target.section ?? null,
    label: target.label ?? null,
    text: target.text ?? null,
    role: target.role ?? null,
    forInput: Boolean(target.forInput),
    checkOcclusion: Boolean(target.checkOcclusion),
  });
}

export function buildFillExpression(target: {
  ref?: string;
  selector?: string;
  label?: string;
  text?: string;
  role?: string;
  value: string;
  clear?: boolean;
}): string {
  return buildDomOpExpression('fill', {
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    label: target.label ?? null,
    text: target.text ?? null,
    role: target.role ?? null,
    value: target.value,
    clear: target.clear !== false,
  });
}

export function buildSelectExpression(target: {
  ref?: string;
  selector?: string;
  label?: string;
  role?: string;
  value: string;
}): string {
  return buildDomOpExpression('select', {
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    label: target.label ?? null,
    role: target.role ?? null,
    value: target.value,
  });
}

export function buildScrollExpression(opts: {
  ref?: string;
  selector?: string;
  label?: string;
  text?: string;
  role?: string;
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom';
  deltaX?: number;
  deltaY?: number;
}): string {
  return buildDomOpExpression('scroll', {
    ref: opts.ref ?? null,
    selector: opts.selector ?? null,
    label: opts.label ?? null,
    text: opts.text ?? null,
    role: opts.role ?? null,
    direction: opts.direction ?? null,
    deltaX: typeof opts.deltaX === 'number' ? opts.deltaX : null,
    deltaY: typeof opts.deltaY === 'number' ? opts.deltaY : null,
  });
}

export function buildExtractTextExpression(opts: {
  selector?: string;
  section?: string;
  find?: string;
  offset?: number;
  maxChars?: number;
}): string {
  return buildDomOpExpression('text', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    offset: Math.max(0, Math.floor(opts.offset ?? 0)),
    maxChars: Math.max(200, Math.min(opts.maxChars ?? 12000, 100000)),
  });
}

export function buildExtractMarkdownExpression(opts: {
  selector?: string;
  section?: string;
  offset?: number;
  maxChars?: number;
}): string {
  return buildDomOpExpression('markdown', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    offset: Math.max(0, Math.floor(opts.offset ?? 0)),
    maxChars: Math.max(200, Math.min(opts.maxChars ?? 12000, 100000)),
  });
}

export function buildCleanHtmlExpression(opts: {
  selector?: string;
  section?: string;
  rawHtml?: boolean;
  offset?: number;
  maxChars?: number;
}): string {
  return buildDomOpExpression('html', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    rawHtml: Boolean(opts.rawHtml),
    offset: Math.max(0, Math.floor(opts.offset ?? 0)),
    maxChars: Math.max(200, Math.min(opts.maxChars ?? 12000, 100000)),
  });
}

export function buildExtractStructuredExpression(opts: {
  schema: Record<string, unknown>;
  selector?: string;
  section?: string;
  limit?: number;
  maxChars?: number;
}): string {
  return buildDomOpExpression('extract', {
    schema: opts.schema,
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    limit: Math.max(1, Math.min(opts.limit ?? 50, 200)),
    maxChars: Math.max(500, Math.min(opts.maxChars ?? 8000, 100000)),
  });
}

export function buildAnnotateOverlayExpression(opts?: {
  fullPage?: boolean;
  scale?: number;
  maxLabels?: number;
  clip?: { x: number; y: number; width: number; height: number };
}): string {
  return buildDomOpExpression('annotateOverlay', {
    fullPage: Boolean(opts?.fullPage),
    scale: Math.max(0.25, Math.min(opts?.scale ?? 1, 2)),
    maxLabels: Math.max(1, Math.min(opts?.maxLabels ?? 60, 120)),
    clip: opts?.clip ?? null,
  });
}

export function buildRemoveAnnotateOverlayExpression(): string {
  return buildDomOpExpression('removeAnnotateOverlay');
}

export function buildExtractTablesExpression(opts: {
  selector?: string;
  section?: string;
  limit?: number;
  maxChars?: number;
}): string {
  return buildDomOpExpression('tables', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    limit: Math.max(1, Math.min(opts.limit ?? 30, 200)),
    maxChars: Math.max(1000, Math.min(opts.maxChars ?? 12000, 100000)),
  });
}

export function buildExtractLinksExpression(opts: {
  selector?: string;
  section?: string;
  find?: string;
  limit?: number;
}): string {
  return buildDomOpExpression('links', {
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    limit: Math.max(1, Math.min(opts.limit ?? 60, 200)),
  });
}

export function buildStorageExpression(opts: {
  storageOp?: 'read' | 'clear' | 'set';
  storageType?: 'all' | 'localStorage' | 'sessionStorage' | 'cookies';
  filter?: string;
  key?: string;
  value?: string;
}): string {
  return buildDomOpExpression('storage', opts as Record<string, unknown>);
}

/**
 * Computes a token-efficient diff between two snapshots.
 * Normalizes URLs (ignoring volatile #hash and playback/tracking query params like YouTube &t=)
 * so small in-page changes stay compact diffs instead of resetting to full snapshots.
 */
export function computeSnapshotDiff(prev: string | undefined, next: string): { isDiff: boolean; text: string } {
  if (!prev) {
    return { isDiff: false, text: next };
  }
  if (prev === next) {
    return { isDiff: true, text: '(no changes since last snapshot)' };
  }

  const prevLines = prev.split('\n');
  const nextLines = next.split('\n');

  const extractUrl = (headerLine: string | undefined) => {
    if (!headerLine) return '';
    const idx = headerLine.lastIndexOf(' — ');
    return idx >= 0 ? headerLine.slice(idx + 3).trim() : headerLine;
  };

  if (normalizeUrlForDiff(extractUrl(prevLines[0])) !== normalizeUrlForDiff(extractUrl(nextLines[0]))) {
    return { isDiff: false, text: next };
  }

  const normalizeRef = (l: string) => l.replace(/\[e\d+\]/, '[e*]');

  const prevCounts = new Map<string, number>();
  for (const l of prevLines.slice(2)) {
    const k = normalizeRef(l);
    prevCounts.set(k, (prevCounts.get(k) ?? 0) + 1);
  }

  const nextCounts = new Map<string, number>();
  for (const l of nextLines.slice(2)) {
    const k = normalizeRef(l);
    nextCounts.set(k, (nextCounts.get(k) ?? 0) + 1);
  }

  const added: string[] = [];
  const removed: string[] = [];

  const consumedPrev = new Map(prevCounts);
  for (const l of nextLines.slice(2)) {
    const k = normalizeRef(l);
    const rem = consumedPrev.get(k) ?? 0;
    if (rem > 0) {
      consumedPrev.set(k, rem - 1);
    } else if (l.trim()) {
      added.push('+ ' + l);
    }
  }

  const consumedNext = new Map(nextCounts);
  for (const l of prevLines.slice(2)) {
    const k = normalizeRef(l);
    const rem = consumedNext.get(k) ?? 0;
    if (rem > 0) {
      consumedNext.set(k, rem - 1);
    } else if (l.trim()) {
      removed.push('- ' + l);
    }
  }

  const totalNext = Math.max(1, nextLines.length - 2);
  const changeRatio = (added.length + removed.length) / totalNext;
  if (changeRatio > 0.65) {
    return { isDiff: false, text: next };
  }

  if (added.length === 0 && removed.length === 0) {
    return {
      isDiff: true,
      text: `${nextLines[0]}\n${nextLines[1]}\n(content unchanged; refs/scroll updated)`,
    };
  }

  const out = [
    nextLines[0]!,
    `${nextLines[1]} | diff: +${added.length} -${removed.length}`,
    ...removed.slice(0, 60),
    ...added.slice(0, 100),
  ];
  if (removed.length > 60) out.push(`… (${removed.length - 60} more removed lines)`);
  if (added.length > 100) out.push(`… (${added.length - 100} more added lines)`);

  return { isDiff: true, text: out.join('\n') };
}
