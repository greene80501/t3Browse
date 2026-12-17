/**
 * Pure, CSP-safe, zero-eval DOM operations shared between:
 *  - Chrome MV3 `chrome.scripting.executeScript` (`content-ops.js`) for Hybrid Quiet Mode (NO debugging bar!)
 *  - Unit tests in Node VM / JSDOM-like mocks
 *
 * Every sensitive-field mask, pagination boundary, Shadow DOM traversal, top-layer Set-of-Marks overlay,
 * inner scroll-container heuristic, and structured extractor rule matches `snapshot-script.ts`.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

declare global {
  // Stored in the extension's persistent per-document ISOLATED world
  // eslint-disable-next-line no-var
  var __t3bRefs: Map<string, Element> | undefined;
  // eslint-disable-next-line no-var
  var __t3bSections: Map<string, Element> | undefined;
  // eslint-disable-next-line no-var
  var __t3bSectionMeta: Array<[string, string]> | undefined;
  // eslint-disable-next-line no-var
  var __t3bRunOp: ((op: string, cfg?: Record<string, unknown>) => unknown) | undefined;
}

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'PATH',
  'META',
  'LINK',
  'HEAD',
  'BR',
  'HR',
  'WBR',
]);
const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION']);
const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
]);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'DIALOG', 'ARTICLE', 'SECTION']);
const TRACKING_RE =
  /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|sca_esv|rlz|sxsrf|ved|ei|gs_lp|uact|oq|biw|bih|dpr|sclient|ref_src|ref_url|si|pp|feature|trk|trkInfo|lipi|licu)$/i;

function clean(s: unknown, max = 140): string {
  if (!s) return '';
  const collapsed = String(s).replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed;
}

function compactUrl(raw: string | null | undefined, max = 96, stripSameOrigin = false): string {
  if (!raw) return '';
  try {
    const u = new URL(raw, location.href);
    const sameOrigin = stripSameOrigin && u.origin === location.origin;
    const base = sameOrigin ? u.pathname : u.origin + u.pathname;
    let qs = '';
    if (u.search) {
      const kept = new URLSearchParams();
      for (const [k, v] of u.searchParams.entries()) {
        if (!TRACKING_RE.test(k)) kept.append(k, v.length > 28 ? v.slice(0, 25) + '…' : v);
      }
      qs = kept.toString();
    }
    const out = base + (qs ? '?' + qs : '') + (u.hash && u.hash.length <= 24 ? u.hash : '');
    return out.length > max ? out.slice(0, max - 1) + '…' : out;
  } catch {
    return clean(raw, max);
  }
}

const compactHref = (raw: string | null | undefined, max = 64): string => compactUrl(raw, max, true);
const compactPageUrl = (raw: string | null | undefined, max = 96): string => compactUrl(raw, max, false);

function isVisible(el: any): boolean {
  if (!el || el.nodeType !== 1) return false;
  if (SKIP_TAGS.has(el.tagName)) return false;
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
  if (typeof el.checkVisibility === 'function') {
    try {
      if (el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
      const win = el.ownerDocument?.defaultView || window;
      const style = win.getComputedStyle(el);
      return style?.display === 'contents' && style.visibility !== 'hidden' && style.opacity !== '0';
    } catch {
      // fall through
    }
  }
  const win = el.ownerDocument?.defaultView || window;
  const style = win.getComputedStyle(el);
  if (!style) return false;
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  if (style.display === 'contents') return true;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && style.overflow === 'hidden') return false;
  return true;
}

function isActionableVisible(el: any): boolean {
  if (!el || el.nodeType !== 1) return false;
  if (SKIP_TAGS.has(el.tagName)) return false;
  if (el.hidden) return false;
  if (typeof el.checkVisibility === 'function') {
    try {
      if (el.checkVisibility({ visibilityProperty: true })) {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      const win = el.ownerDocument?.defaultView || window;
      const style = win.getComputedStyle(el);
      return style?.display === 'contents' && style.visibility !== 'hidden';
    } catch {
      // fall through
    }
  }
  const win = el.ownerDocument?.defaultView || window;
  const style = win.getComputedStyle(el);
  if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
  if (style.display === 'contents') return true;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function hasOwnRect(el: Element): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 0.5 && r.height > 0.5;
}

function getAccessibleName(el: any): string {
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) return clean(ariaLabel);
  const doc = el.ownerDocument || document;
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = String(labelledBy)
      .split(/\s+/)
      .map((id) => {
        const t = doc.getElementById(id);
        return t ? clean(t.innerText || t.textContent || '') : '';
      })
      .filter(Boolean);
    if (parts.length) return clean(parts.join(' '));
  }
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
    if (el.id) {
      try {
        const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (lbl) return clean(lbl.innerText || lbl.textContent || '');
      } catch {
        // ignore
      }
    }
    const parentLbl = el.closest?.('label');
    if (parentLbl) {
      const cloneText = clean(parentLbl.innerText || parentLbl.textContent || '');
      if (cloneText) return cloneText;
    }
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return clean(placeholder);
    const nameAttr = el.getAttribute('name');
    if (nameAttr) return clean(nameAttr);
  }
  if (el.tagName === 'IMG') {
    return clean(el.getAttribute('alt') || el.getAttribute('title') || '');
  }
  const title = el.getAttribute('title');
  const text = clean(el.innerText || el.textContent || '');
  return text || clean(title || '');
}

function isInteractive(el: any): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
  if (INTERACTIVE_TAGS.has(tag)) {
    if (tag === 'A' && !el.hasAttribute('href') && !el.hasAttribute('onclick') && el.tabIndex < 0) return false;
    return hasOwnRect(el);
  }
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (INTERACTIVE_ROLES.has(role)) return hasOwnRect(el);
  if (el.isContentEditable) return hasOwnRect(el);
  if (el.hasAttribute('onclick')) return hasOwnRect(el);
  const tabIndex = el.getAttribute('tabindex');
  if (tabIndex !== null && tabIndex !== '-1' && hasOwnRect(el)) {
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (style.cursor === 'pointer' || role) return true;
  }
  return false;
}

function isSensitiveInput(el: any): boolean {
  if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
  const t = (el.getAttribute('type') || '').toLowerCase();
  if (el.tagName === 'INPUT' && t === 'password') return true;
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
  if (/password|one-time-code|cc-(number|csc|exp)/.test(ac)) return true;
  const nm = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '')).toLowerCase();
  return /(passwd|password|secret|otp|token|card.?num|cardnumber|cvc|cvv|csc|ccnum|private.?key|api.?key|csrf|xsrf)/.test(
    nm,
  );
}

function isSensitiveMeta(el: any): boolean {
  if (!el || el.tagName !== 'META') return false;
  const nm = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('property') || '')).toLowerCase();
  return /(csrf|xsrf|token|secret|api.?key)/.test(nm);
}

function paginateText(
  full: string,
  offset: number,
  maxChars: number,
  scanCapped: boolean,
  scanCapLimit: number,
  snapChar: string,
  isFiltered: boolean,
) {
  const total = full.length;
  if (offset > 0 && offset >= total) {
    const capNote = scanCapped ? ` [scan capped at ${scanCapLimit} chars]` : '';
    return {
      slice: `(offset ${offset} >= totalChars ${total}; nothing remaining)${capNote}`,
      totalChars: total,
      offset,
      nextOffset: null as number | null,
      hasMore: false,
      scanTruncated: Boolean(scanCapped),
      paginated: true,
    };
  }
  let end = Math.min(total, offset + maxChars);
  if (end < total && snapChar) {
    const lookbackStart = Math.max(offset + Math.floor(maxChars * 0.7), end - 140);
    const snapIdx = full.lastIndexOf(snapChar, end);
    if (snapIdx > lookbackStart) {
      end = snapIdx + 1;
    }
  }
  const hasMore = end < total;
  const slice = full.slice(offset, end);
  const paginated = offset > 0 || hasMore || scanCapped;
  let footer = '';
  if (paginated) {
    const parts = [`chars ${offset}-${end} / ${total}${scanCapped && !isFiltered ? '+' : ''}`];
    if (hasMore) parts.push(`nextOffset: ${end}`);
    else parts.push('end');
    if (scanCapped) parts.push(`scan capped at ${scanCapLimit} chars`);
    footer = `\n\n[${parts.join(' | ')}]`;
  }
  return {
    slice: slice + footer,
    totalChars: total,
    offset,
    nextOffset: hasMore ? end : null,
    hasMore,
    scanTruncated: Boolean(scanCapped),
    paginated,
  };
}

function findDeepSelector(sel: string, doc: Document = document): any {
  const direct = doc.querySelector(sel);
  if (direct) return direct;
  const stack: any[] = [doc.documentElement];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.shadowRoot) {
      const hit = cur.shadowRoot.querySelector(sel);
      if (hit) return hit;
      for (const c of cur.shadowRoot.children) stack.push(c);
    }
    if (cur.tagName === 'IFRAME') {
      try {
        if (cur.contentDocument) {
          const hit = findDeepSelector(sel, cur.contentDocument);
          if (hit) return hit;
        }
      } catch {
        // cross-origin
      }
    }
    for (const c of cur.children) stack.push(c);
  }
  return null;
}

function resolveSectionElement(sectionQuery: string): any {
  if (!sectionQuery) return null;
  const q = String(sectionQuery).trim();
  const store = globalThis.__t3bSections;
  if (store && store.has(q)) {
    const el = store.get(q);
    if (el && el.isConnected) return el;
  }
  const lower = q.toLowerCase();
  if (store) {
    for (const [key, entry] of globalThis.__t3bSectionMeta || []) {
      if (entry.toLowerCase().includes(lower)) {
        const el = store.get(key);
        if (el && el.isConnected) return el;
      }
    }
  }
  const headings = Array.from(
    document.querySelectorAll('h1, h2, h3, h4, section[aria-label], form[aria-label], table, [role="dialog"]'),
  ).filter(isVisible);
  for (const h of headings as any[]) {
    const label = clean(h.getAttribute('aria-label') || h.innerText || '', 120).toLowerCase();
    if (!label || !label.includes(lower)) continue;
    if (/^H[1-4]$/.test(h.tagName)) {
      const container = h.closest('section, article, form, [role="dialog"], [role="region"]');
      if (container && container !== document.body && container !== document.documentElement) return container;
      return h.parentElement || h;
    }
    return h;
  }
  return null;
}

function findBySemanticTarget(queryText: string | null | undefined, wantedRole: string | null | undefined, forInput = false): any {
  const q = String(queryText || '').trim().toLowerCase();
  const roleWanted = wantedRole ? String(wantedRole).trim().toLowerCase() : null;
  if (!q && !roleWanted) return null;

  let best: any = null;
  let bestScore = -1;

  const visit = (root: any) => {
    if (!root) return;
    const stack: any[] = [root];
    let guard = 0;
    while (stack.length && guard++ < 12000) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (!isVisible(el)) continue;

      if (isInteractive(el)) {
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const effRole =
          role ||
          (tag === 'a'
            ? 'link'
            : tag === 'input'
              ? (el.getAttribute('type') || 'textbox').toLowerCase()
              : tag === 'textarea'
                ? 'textbox'
                : el.isContentEditable
                  ? 'textbox'
                  : tag);
        const isInputLike =
          tag === 'input' ||
          tag === 'textarea' ||
          tag === 'select' ||
          el.isContentEditable ||
          role === 'textbox' ||
          role === 'combobox' ||
          role === 'searchbox';

        if (!roleWanted || effRole === roleWanted || tag === roleWanted) {
          const name = getAccessibleName(el).toLowerCase();
          const ph = (el.getAttribute('placeholder') || '').toLowerCase();
          const nm = (el.getAttribute('name') || '').toLowerCase();
          let score = 0;
          if (!q) score = 10;
          else if (name === q) score = 500;
          else if (ph === q || nm === q) score = 450;
          else if (name.startsWith(q)) score = 350;
          else if (name.includes(q)) score = 260 - Math.min(80, Math.max(0, name.length - q.length));
          else if (ph.includes(q) || nm.includes(q)) score = 200;

          if (score > 0) {
            if (forInput && isInputLike) score += 120;
            if (!forInput && !isInputLike) score += 20;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') score -= 150;
            if (score > bestScore) {
              bestScore = score;
              best = el;
            }
          }
        }
      }

      if (el.shadowRoot) {
        for (const c of el.shadowRoot.children) stack.push(c);
      }
      if (el.tagName === 'IFRAME') {
        try {
          if (el.contentDocument?.body) stack.push(el.contentDocument.body);
        } catch {
          // ignore
        }
      }
      for (const c of el.children) stack.push(c);
    }
  };

  visit(document.body || document.documentElement);
  return best;
}

function isComposedDescendant(ancestor: any, node: any): boolean {
  let cur = node;
  while (cur) {
    if (cur === ancestor) return true;
    if (cur.parentNode) cur = cur.parentNode;
    else if (cur.host) cur = cur.host;
    else cur = null;
  }
  return false;
}

function deepElementFromPoint(doc: Document, x: number, y: number): any {
  let el: any = doc.elementFromPoint(x, y);
  let guard = 0;
  while (el && el.shadowRoot && guard++ < 8) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

function scrollElementIntoView(el: any): void {
  try {
    let win = el.ownerDocument?.defaultView;
    const frames: Element[] = [];
    while (win && win !== window && win.frameElement) {
      frames.unshift(win.frameElement);
      win = win.parent;
    }
    for (const f of frames) {
      f.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
    }
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  } catch {
    try {
      el.scrollIntoView();
    } catch {
      // ignore
    }
  }
}

function resolveElement(cfg: any): { ok: true; el: any } | { ok: false; reason: string; error: string } {
  let el: any = null;
  if (cfg.ref) {
    const store = globalThis.__t3bRefs;
    el = store ? store.get(cfg.ref) : null;
    if (!el || !el.isConnected) {
      return {
        ok: false,
        reason: 'stale_ref',
        error: `Ref ${cfg.ref} is stale or not found. Take a fresh snapshot.`,
      };
    }
  } else if (cfg.section) {
    el = resolveSectionElement(cfg.section);
    if (!el) return { ok: false, reason: 'not_found', error: `Section not found: ${cfg.section}` };
  } else if (cfg.selector) {
    try {
      el = findDeepSelector(cfg.selector);
    } catch (err: any) {
      return {
        ok: false,
        reason: 'invalid_selector',
        error: `Invalid selector "${cfg.selector}": ${err?.message || err}`,
      };
    }
    if (!el) return { ok: false, reason: 'not_found', error: `Element not found for selector: ${cfg.selector}` };
  } else if (cfg.label || cfg.text || cfg.role) {
    el = findBySemanticTarget(cfg.label || cfg.text, cfg.role, Boolean(cfg.forInput));
    if (!el) {
      return {
        ok: false,
        reason: 'not_found',
        error: `No visible element matched ${JSON.stringify({ label: cfg.label, text: cfg.text, role: cfg.role })}`,
      };
    }
  } else {
    return { ok: false, reason: 'invalid_target', error: 'Provide ref, selector, label/text, or x/y coordinates.' };
  }
  return { ok: true, el };
}

function describeEl(el: any): string {
  return (
    el.tagName.toLowerCase() +
    (el.id ? '#' + el.id : '') +
    (typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '')
  );
}

// ── Individual Operations ────────────────────────────────────────────────────

export function runPageInfo(): Record<string, unknown> {
  const store = globalThis.__t3bRefs;
  let liveRefCount = 0;
  if (store) {
    for (const el of store.values()) {
      if (el && el.isConnected) liveRefCount++;
    }
  }
  const hasCrossOriginIframes = Array.from(document.querySelectorAll('iframe')).some((f) => {
    try {
      if (f.contentDocument && f.contentDocument.body) return false;
    } catch {
      // cross-origin
    }
    const r = f.getBoundingClientRect();
    return r.width >= 40 && r.height >= 40;
  });
  return {
    readyState: document.readyState,
    url: location.href,
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight, sx: window.scrollX, sy: window.scrollY },
    liveRefCount,
    hasCrossOriginIframes,
  };
}

export function runWaitCheck(cfg: any = {}): Record<string, unknown> {
  if (cfg.url && !location.href.includes(String(cfg.url))) {
    return { matched: false, href: location.href };
  }
  if (cfg.selector) {
    const el = findDeepSelector(cfg.selector);
    if (!el || !isVisible(el)) return { matched: false, href: location.href };
  }
  if (cfg.text && !(document.body?.innerText || '').includes(String(cfg.text))) {
    return { matched: false, href: location.href };
  }
  return { matched: true, ready: document.readyState, href: location.href };
}

export function runOutline(): Record<string, unknown> {
  const store = (globalThis.__t3bSections = new Map());
  const meta: Array<[string, string]> = (globalThis.__t3bSectionMeta = []);
  let seq = 0;
  const candidates: string[] = [];
  const seen = new Set<Element>();
  const seenSignatures = new Set<string>();

  const addCandidate = (el: any, kind: string, label: string) => {
    if (!el || seen.has(el) || !isVisible(el)) return;
    if (el.tagName === 'FOOTER' || el.getAttribute('role') === 'contentinfo') return;
    if (el.tagName === 'NAV' && !label) return;
    const text = clean(el.innerText || '', 8000);
    const words = text ? text.split(/\s+/).length : 0;
    const controls = el.querySelectorAll('a[href], button, input, select, textarea, [contenteditable="true"]').length;
    if (words < 3 && controls === 0) return;
    const sig = `${words}:${controls}:${text.slice(0, 60)}`;
    if (seenSignatures.has(sig)) return;
    seen.add(el);
    seenSignatures.add(sig);
    seq++;
    const id = 's' + seq;
    store.set(id, el);
    const cleanLabel = clean(label || '', 90);
    meta.push([id, cleanLabel || kind]);

    let detail = `${words}w, ${controls} ctrls`;
    if (el.tagName === 'TABLE') {
      const rows = el.querySelectorAll('tr').length;
      const cols = el.querySelector('tr')?.children?.length || 0;
      detail = `${rows} rows x ${cols} cols`;
    } else if (el.tagName === 'FORM') {
      const fields = el.querySelectorAll('input:not([type="hidden"]), textarea, select').length;
      detail = `${fields} fields, ${controls} ctrls`;
    }
    candidates.push(`[${id}] ${kind}${cleanLabel ? ' ' + JSON.stringify(cleanLabel) : ''} (${detail})`);
  };

  const root: any = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
  for (const el of root.querySelectorAll('section, article, form, table, [role="dialog"], [role="region"]')) {
    if (seq >= 40) break;
    const tag = (el.getAttribute('role') || el.tagName).toLowerCase();
    const heading = el.querySelector('h1, h2, h3, h4, caption, legend');
    const label = el.getAttribute('aria-label') || (heading ? heading.innerText : '');
    if (tag === 'section' && !label) continue;
    addCandidate(el, tag, label);
  }
  if (candidates.length < 3) {
    for (const h of root.querySelectorAll('h1, h2, h3')) {
      if (seq >= 35) break;
      const txt = clean(h.innerText || '', 90);
      if (!txt) continue;
      const box = h.closest('section, article, form, [role="region"]') || h.parentElement || h;
      if (box === document.body || box === document.documentElement || box === root) {
        addCandidate(h, h.tagName.toLowerCase(), txt);
      } else {
        addCandidate(box, h.tagName.toLowerCase(), txt);
      }
    }
  }
  if (candidates.length === 0 && root) {
    addCandidate(root, 'main', document.title);
  }

  const metaDesc = clean(
    document.querySelector('meta[name="description"]')?.getAttribute('content') ||
      document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
      '',
    140,
  );
  const totalTables = root ? root.querySelectorAll('table, [role="table"], [role="grid"]').length : 0;
  const totalForms = root ? root.querySelectorAll('form').length : 0;
  const totalLinks = root ? root.querySelectorAll('a[href]').length : 0;
  const header = [
    `# Outline: ${clean(document.title || '(untitled)', 120)} — ${compactPageUrl(location.href, 96)}`,
    `sections: ${seq} | tables: ${totalTables} | forms: ${totalForms} | links: ${totalLinks} (pass section:"s1" or "<heading>" to view text|markdown|html|snapshot|tables|screenshot)`,
  ];
  if (metaDesc) header.push('summary: ' + metaDesc);
  return {
    url: location.href,
    title: document.title,
    sectionCount: seq,
    text: header.join('\n') + '\n\n' + candidates.join('\n'),
  };
}

export function runSnapshot(cfg: any = {}): Record<string, unknown> {
  const maxChars = Math.max(500, Math.min(Number(cfg.maxChars) || 10000, 80000));
  const startRefSeq = Math.max(0, Math.floor(Number(cfg.startRefSeq) || 0));
  const scope = cfg.scope ?? 'auto';
  const interactiveOnly = Boolean(cfg.interactiveOnly);
  const findNeedle = cfg.find ? String(cfg.find).trim().toLowerCase() : null;

  const store = (globalThis.__t3bRefs = new Map());
  let refSeq = startRefSeq;
  let totalChars = 0;
  let truncated = false;
  let visitedNodes = 0;
  const MAX_VISITED = 25000;
  const lines: string[] = [];

  const pushLine = (line: string): boolean => {
    if (!line) return true;
    if (findNeedle && !line.toLowerCase().includes(findNeedle)) return true;
    if (totalChars + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    totalChars += line.length + 1;
    return true;
  };

  const getDirectText = (el: Element): string => {
    let buf = '';
    for (const n of el.childNodes) {
      if (n.nodeType === 3) buf += ' ' + (n.textContent || '');
    }
    return clean(buf, 160);
  };

  const formatInteractive = (el: any, ref: string): string => {
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    let kind = role || tag;
    if (tag === 'a') kind = 'link';
    else if (tag === 'input') {
      const t = type || 'text';
      kind =
        t === 'text' || t === 'email' || t === 'search' || t === 'url' || t === 'tel' || t === 'number'
          ? t === 'text'
            ? 'input'
            : `input:${t}`
          : t;
    }
    else if (tag === 'textarea') kind = 'textarea';
    else if (tag === 'select') kind = 'select';
    else if (el.isContentEditable) kind = 'editable';

    const name = getAccessibleName(el);
    const parts = [`[${ref}] ${kind}`];
    if (name) parts.push(JSON.stringify(name));

    if (tag === 'input' || tag === 'textarea') {
      if (type === 'checkbox' || type === 'radio') {
        if (el.checked) parts.push('[checked]');
      } else if (isSensitiveInput(el)) {
        if (el.value) parts.push('val="••••"');
      } else if (el.value) {
        parts.push(`val=${JSON.stringify(clean(el.value, 60))}`);
      }
      const ph = el.getAttribute('placeholder');
      if (ph && !el.value && ph !== name) parts.push(`ph=${JSON.stringify(clean(ph, 45))}`);
    } else if (tag === 'select') {
      const selected = el.options?.[el.selectedIndex];
      if (selected) parts.push(`val=${JSON.stringify(clean(selected.text, 40))}`);
      const opts = Array.from(el.options || [])
        .slice(0, 6)
        .map((o: any) => clean(o.text, 24))
        .filter(Boolean);
      if (opts.length) parts.push(`opts=[${opts.join(', ')}${el.options.length > 6 ? ', …' : ''}]`);
    } else if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('javascript:') && href !== '#') {
        parts.push(`-> ${compactHref(href, 56)}`);
      }
    } else if (el.isContentEditable) {
      const val = clean(el.innerText || '', 60);
      if (val && val !== name) parts.push(`val=${JSON.stringify(val)}`);
    }

    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('[disabled]');
    if (el.getAttribute('aria-expanded') === 'true') parts.push('[expanded]');
    if (el.getAttribute('aria-selected') === 'true') parts.push('[selected]');
    if (el.getAttribute('aria-checked') === 'true' && tag !== 'input') parts.push('[checked]');
    return parts.join(' ');
  };

  let root: any = null;
  let scopedTo: string | null = null;
  let omittedSummary: string | null = null;

  if (cfg.section) {
    root = resolveSectionElement(cfg.section);
    if (!root) {
      return {
        url: location.href,
        title: document.title,
        viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), scrollHeight: document.documentElement.scrollHeight },
        refStart: startRefSeq + 1,
        refEnd: startRefSeq,
        refCount: 0,
        truncated: false,
        hasCrossOriginIframes: false,
        bodyLines: [],
        text: `# ${clean(document.title || '(untitled)')} — ${compactPageUrl(location.href)}\n\n(section not found: ${cfg.section})`,
      };
    }
    scopedTo = 'section:' + cfg.section;
  } else if (cfg.selector) {
    root = findDeepSelector(cfg.selector);
    if (!root) {
      return {
        url: location.href,
        title: document.title,
        viewport: { width: innerWidth, height: innerHeight, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), scrollHeight: document.documentElement.scrollHeight },
        refStart: startRefSeq + 1,
        refEnd: startRefSeq,
        refCount: 0,
        truncated: false,
        hasCrossOriginIframes: false,
        bodyLines: [],
        text: `# ${clean(document.title || '(untitled)')} — ${compactPageUrl(location.href)}\n\n(selector not found: ${cfg.selector})`,
      };
    }
    scopedTo = cfg.selector;
  } else if (scope === 'main' || (scope === 'auto' && !findNeedle)) {
    const mainEl: any = document.querySelector('main, [role="main"]');
    if (mainEl && isVisible(mainEl)) {
      const mainTextLen = (mainEl.innerText || '').trim().length;
      if (scope === 'main' || mainTextLen > 120) {
        root = mainEl;
        scopedTo = 'main';
        const navLinks = Array.from(document.querySelectorAll('header a[href], nav a[href]')).filter(
          (a) => isVisible(a) && !mainEl.contains(a),
        );
        const dialogs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"]')).filter(
          (d) => isVisible(d) && !mainEl.contains(d),
        );
        if (dialogs.length > 0) {
          root = document.body || document.documentElement;
          scopedTo = null;
        } else if (navLinks.length > 0) {
          const topNav = navLinks
            .slice(0, 6)
            .map((a) => clean(getAccessibleName(a), 24))
            .filter(Boolean);
          omittedSummary = `Scoped to <main>; omitted ${navLinks.length} header/nav links${topNav.length ? ` (${topNav.join(', ')})` : ''} — pass scope:"full" if needed`;
        }
      }
    }
  }
  if (!root) root = document.body || document.documentElement;

  let omittedFooter = false;
  let hasCrossOriginIframes = false;

  const walk = (node: any, depth: number, frameDepth = 0) => {
    if (!node || truncated) return;
    if (++visitedNodes > MAX_VISITED) {
      truncated = true;
      return;
    }
    if (node.nodeType === 1) {
      const el = node;
      if (!isVisible(el)) return;
      const tag = el.tagName;
      const role = (el.getAttribute('role') || '').toLowerCase();

      if (scope !== 'full' && !cfg.selector && !cfg.section && (tag === 'FOOTER' || role === 'contentinfo')) {
        omittedFooter = true;
        return;
      }

      if (tag === 'TBODY' && el.children.length > 25 && !findNeedle) {
        const indent = '  '.repeat(Math.min(depth, 5));
        let shown = 0;
        for (const ch of el.children) {
          if (truncated) return;
          if (shown >= 20) {
            pushLine(`${indent}… (+${el.children.length - shown} more rows; use view mode:"tables" or find:"...")`);
            return;
          }
          walk(ch, depth, frameDepth);
          shown++;
        }
        return;
      }

      const indent = '  '.repeat(Math.min(depth, 5));

      if (tag === 'IFRAME' && frameDepth < 3) {
        const src = compactHref(el.getAttribute('src') || el.getAttribute('title') || '', 60);
        let doc: Document | null = null;
        try {
          doc = el.contentDocument;
        } catch {
          doc = null;
        }
        if (doc && doc.body) {
          pushLine(`${indent}<iframe${src ? ' ' + JSON.stringify(src) : ''}>`);
          walk(doc.body, depth + 1, frameDepth + 1);
          return;
        }
        const ir = el.getBoundingClientRect();
        if (ir.width >= 40 && ir.height >= 40) hasCrossOriginIframes = true;
        pushLine(`${indent}<cross-origin-iframe${src ? ' ' + JSON.stringify(src) : ''}>`);
        return;
      }

      if (isInteractive(el)) {
        refSeq++;
        const ref = 'e' + refSeq;
        store.set(ref, el);
        if (!pushLine(indent + formatInteractive(el, ref))) return;
        if (el.shadowRoot) {
          for (const ch of el.shadowRoot.children) {
            if (truncated) return;
            walk(ch, depth + 1, frameDepth);
          }
        }
        return;
      }

      if (!interactiveOnly) {
        if (HEADING_TAGS.has(tag)) {
          const txt = clean(el.innerText || el.textContent || '', 160);
          if (txt && !pushLine(`${indent}${tag.toLowerCase()} ${JSON.stringify(txt)}`)) return;
          for (const il of el.querySelectorAll('a[href], button')) {
            if (truncated) return;
            if (isVisible(il) && isInteractive(il)) {
              refSeq++;
              const ref = 'e' + refSeq;
              store.set(ref, il);
              pushLine(`${indent}  ${formatInteractive(il, ref)}`);
            }
          }
          return;
        }
        if (tag === 'IMG') {
          const alt = clean(el.getAttribute('alt') || '', 100);
          if (alt && hasOwnRect(el)) pushLine(`${indent}img ${JSON.stringify(alt)}`);
          return;
        }
        let nextDepth = depth;
        if (
          LANDMARK_TAGS.has(tag) ||
          role === 'dialog' ||
          role === 'alert' ||
          role === 'navigation' ||
          role === 'banner'
        ) {
          const label = clean(el.getAttribute('aria-label') || '', 60);
          const landmarkName = role || tag.toLowerCase();
          if (landmarkName !== 'section' || label) {
            if (!findNeedle && !pushLine(`${indent}<${landmarkName}${label ? ' ' + JSON.stringify(label) : ''}>`)) {
              return;
            }
            nextDepth = depth + 1;
          }
        }
        const direct = getDirectText(el);
        if (direct && direct.length >= 2) {
          if (!pushLine('  '.repeat(Math.min(nextDepth, 5)) + direct)) return;
        }
        if (el.shadowRoot) {
          for (const ch of el.shadowRoot.children) {
            if (truncated) return;
            walk(ch, nextDepth, frameDepth);
          }
        }
        for (const ch of el.children) {
          if (truncated) return;
          walk(ch, nextDepth, frameDepth);
        }
        return;
      }

      if (el.shadowRoot) {
        for (const ch of el.shadowRoot.children) {
          if (truncated) return;
          walk(ch, depth, frameDepth);
        }
      }
      for (const ch of el.children) {
        if (truncated) return;
        walk(ch, depth, frameDepth);
      }
    }
  };

  if (root) walk(root, 0, 0);
  if (omittedFooter && !omittedSummary) omittedSummary = 'Footer omitted (pass scope:"full" if needed)';

  const header = [
    `# ${clean(document.title || '(untitled)', 120)} — ${compactPageUrl(location.href, 96)}`,
    `viewport: ${innerWidth}x${innerHeight} | scroll: ${Math.round(scrollY)}/${Math.max(0, document.documentElement.scrollHeight - innerHeight)} | refs: ${refSeq - startRefSeq}${findNeedle ? ' | find: ' + JSON.stringify(cfg.find) : ''}`,
  ];
  if (omittedSummary) header.push('note: ' + omittedSummary);
  if (truncated) header.push(`truncated: output reached maxChars=${maxChars} (pass section/selector/find or raise maxChars)`);

  return {
    url: location.href,
    title: document.title,
    viewport: {
      width: innerWidth,
      height: innerHeight,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
      scrollHeight: document.documentElement.scrollHeight,
    },
    refStart: startRefSeq + 1,
    refEnd: refSeq,
    refCount: refSeq - startRefSeq,
    truncated,
    hasCrossOriginIframes,
    scopedTo,
    omittedSummary,
    bodyLines: lines,
    text:
      header.join('\n') +
      '\n\n' +
      (lines.length ? lines.join('\n') : findNeedle ? `(no matches for ${JSON.stringify(cfg.find)})` : ''),
  };
}

export function runResolveTarget(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement(cfg);
  if (!found.ok) return found;
  const el = found.el;

  if (!cfg.section && !isActionableVisible(el)) {
    return { ok: false, reason: 'hidden', error: 'Target element is not visible.' };
  }

  scrollElementIntoView(el);
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    return { ok: false, reason: 'hidden', error: 'Target element has zero size (hidden or collapsed).' };
  }

  let offsetX = 0;
  let offsetY = 0;
  let curWin = el.ownerDocument?.defaultView;
  while (curWin && curWin !== window && curWin.frameElement) {
    const fr = curWin.frameElement.getBoundingClientRect();
    offsetX += fr.left;
    offsetY += fr.top;
    curWin = curWin.parent;
  }

  const localX = rect.left + rect.width / 2;
  const localY = rect.top + rect.height / 2;
  const x = Math.round(localX + offsetX);
  const y = Math.round(localY + offsetY);

  let occludedBy: string | undefined;
  if (cfg.checkOcclusion) {
    const ownerDoc = el.ownerDocument || document;
    const topEl = deepElementFromPoint(ownerDoc, localX, localY);
    if (topEl && topEl !== el && !isComposedDescendant(el, topEl) && !isComposedDescendant(topEl, el)) {
      occludedBy = describeEl(topEl);
    }
  }

  return {
    ok: true,
    x,
    y,
    docX: Math.max(0, Math.round(rect.left + offsetX + window.scrollX)),
    docY: Math.max(0, Math.round(rect.top + offsetY + window.scrollY)),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    tagName: el.tagName,
    type: el.getAttribute('type') || undefined,
    role: el.getAttribute('role') || undefined,
    name: getAccessibleName(el).slice(0, 80),
    disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
    checked: typeof el.checked === 'boolean' ? el.checked : undefined,
    isContentEditable: Boolean(el.isContentEditable),
    occludedBy,
  };
}

export function runDomClick(cfg: any = {}): Record<string, unknown> {
  let el: any = null;
  let localX = 0;
  let localY = 0;
  let absX = 0;
  let absY = 0;
  let occludedBy: string | undefined;

  if (typeof cfg.x === 'number' && typeof cfg.y === 'number' && !cfg.ref && !cfg.selector && !cfg.label && !cfg.text && !cfg.role) {
    absX = Math.round(cfg.x);
    absY = Math.round(cfg.y);
    localX = absX;
    localY = absY;
    el = deepElementFromPoint(document, absX, absY);
    if (!el) return { ok: false, reason: 'not_found', error: `No element at (${absX},${absY})` };
  } else {
    const found = resolveElement(cfg);
    if (!found.ok) return found;
    el = found.el;
    if (!isActionableVisible(el)) {
      return { ok: false, reason: 'hidden', error: 'Target element is not visible.' };
    }
    scrollElementIntoView(el);
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return { ok: false, reason: 'hidden', error: 'Target element has zero size (hidden or collapsed).' };
    }
    if (cfg.requireEnabled && (el.disabled || el.getAttribute('aria-disabled') === 'true')) {
      return { ok: false, reason: 'disabled', error: `Element ${JSON.stringify(getAccessibleName(el) || el.tagName)} is disabled.` };
    }
    let offsetX = 0;
    let offsetY = 0;
    let curWin = el.ownerDocument?.defaultView;
    while (curWin && curWin !== window && curWin.frameElement) {
      const fr = curWin.frameElement.getBoundingClientRect();
      offsetX += fr.left;
      offsetY += fr.top;
      curWin = curWin.parent;
    }
    localX = rect.left + rect.width / 2;
    localY = rect.top + rect.height / 2;
    absX = Math.round(localX + offsetX);
    absY = Math.round(localY + offsetY);

    if (cfg.checkOcclusion) {
      const ownerDoc = el.ownerDocument || document;
      const topEl = deepElementFromPoint(ownerDoc, localX, localY);
      if (topEl && topEl !== el && !isComposedDescendant(el, topEl) && !isComposedDescendant(topEl, el)) {
        occludedBy = describeEl(topEl);
        if (!cfg.allowOccluded) {
          return { ok: false, reason: 'occluded', occludedBy, error: `Element overlapped by ${occludedBy}` };
        }
      }
    }
  }

  const ownerWin = el.ownerDocument?.defaultView || window;
  const inlineOnclick = String(el.getAttribute?.('onclick') || '');
  if (/\b(?:alert|confirm|prompt)\s*\(/.test(inlineOnclick)) {
    return { ok: false, reason: 'needs_cdp_dialog', error: 'Element invokes a synchronous JS dialog (routing via CDP)' };
  }
  if (
    el.tagName === 'CANVAS' ||
    el.isContentEditable ||
    String(el.getAttribute?.('target') || '').toLowerCase() === '_blank' ||
    /\b(?:window\.)?open\s*\(/.test(inlineOnclick)
  ) {
    return { ok: false, reason: 'needs_cdp_trusted', error: 'Element requires native trusted CDP click (canvas/contentEditable/popup)' };
  }
  try {
    el.focus?.({ preventScroll: true });
  } catch {
    try { el.focus?.(); } catch {}
  }

  const button = cfg.button === 'right' ? 2 : 0;
  const clickCount = cfg.clickCount === 2 ? 2 : 1;
  const commonMouse = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: ownerWin,
    clientX: localX,
    clientY: localY,
    button,
    buttons: button === 2 ? 2 : 1,
    detail: 1,
  };
  const fireDownUp = (detail: number) => {
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...commonMouse, detail, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    } catch {}
    el.dispatchEvent(new MouseEvent('mousedown', { ...commonMouse, detail }));
    try {
      el.dispatchEvent(new PointerEvent('pointerup', { ...commonMouse, buttons: 0, detail, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    } catch {}
    el.dispatchEvent(new MouseEvent('mouseup', { ...commonMouse, buttons: 0, detail }));
  };

  if (button === 2) {
    fireDownUp(1);
    el.dispatchEvent(new MouseEvent('contextmenu', { ...commonMouse, buttons: 0 }));
  } else if (clickCount === 2) {
    fireDownUp(1);
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0, detail: 1 }));
    fireDownUp(2);
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0, detail: 2 }));
    el.dispatchEvent(new MouseEvent('dblclick', { ...commonMouse, buttons: 0, detail: 2 }));
  } else {
    fireDownUp(1);
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', { ...commonMouse, buttons: 0, detail: 1 }));
  }

  return {
    ok: true,
    x: absX,
    y: absY,
    tagName: el.tagName,
    name: getAccessibleName(el).slice(0, 80),
    occludedBy,
  };
}

export function runDomHover(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement(cfg);
  if (!found.ok) return found;
  const el = found.el;
  if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Target element is not visible.' };
  scrollElementIntoView(el);
  const rect = el.getBoundingClientRect();
  const localX = rect.left + rect.width / 2;
  const localY = rect.top + rect.height / 2;
  const ownerWin = el.ownerDocument?.defaultView || window;
  const opts = { bubbles: true, cancelable: true, composed: true, view: ownerWin, clientX: localX, clientY: localY };
  try {
    el.dispatchEvent(new PointerEvent('pointerover', { ...opts, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false, pointerId: 1, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...opts, pointerId: 1, pointerType: 'mouse' }));
  } catch {}
  el.dispatchEvent(new MouseEvent('mouseover', opts));
  el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
  el.dispatchEvent(new MouseEvent('mousemove', opts));
  return { ok: true, x: Math.round(localX), y: Math.round(localY), tagName: el.tagName };
}

export function runFill(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement({ ...cfg, forInput: true });
  if (!found.ok) return found;
  const el = found.el;
  if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Input element is not visible.' };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return { ok: false, reason: 'disabled', error: 'Input element is disabled.' };
  }
  scrollElementIntoView(el);
  el.focus?.();

  if (el.isContentEditable) {
    if (cfg.clear !== false) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    return { ok: true, needsInsertText: true, clearSelected: cfg.clear !== false, tagName: el.tagName };
  }

  const tag = el.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
    return { ok: false, reason: 'not_editable', error: `Target <${tag.toLowerCase()}> is not a text input or contenteditable element.` };
  }

  const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  const nextVal = cfg.clear !== false ? String(cfg.value ?? '') : String(el.value ?? '') + String(cfg.value ?? '');
  if (setter) setter.call(el, nextVal);
  else el.value = nextVal;

  el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, needsInsertText: false, tagName: tag };
}

export function runDomType(cfg: any = {}): Record<string, unknown> {
  let el: any = null;
  if (cfg.ref || cfg.selector || cfg.label || cfg.role) {
    const found = resolveElement({ ...cfg, forInput: true });
    if (!found.ok) return found;
    el = found.el;
    if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Input element is not visible.' };
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', error: 'Input element is disabled.' };
    }
    scrollElementIntoView(el);
    el.focus?.();
  } else {
    el = document.activeElement;
    if (el && (el as any).shadowRoot?.activeElement) el = (el as any).shadowRoot.activeElement;
  }

  if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) {
    return { ok: true, needsCdp: true };
  }

  const text = String(cfg.text ?? '');
  const cur = String(el.value ?? '');
  const start = typeof el.selectionStart === 'number' ? el.selectionStart : cur.length;
  const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : cur.length;
  const nextVal = cur.slice(0, start) + text + cur.slice(end);
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, nextVal);
  else el.value = nextVal;
  try {
    el.setSelectionRange?.(start + text.length, start + text.length);
  } catch {}
  try {
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }));
  } catch {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, needsCdp: false, tagName: el.tagName };
}

export function runDomPressKey(cfg: any = {}): Record<string, unknown> {
  const key = String(cfg.key ?? 'Enter');
  const lower = key.toLowerCase();
  if (cfg.modifiers?.length || lower === 'tab') {
    return { ok: true, needsCdp: true };
  }
  let el: any = document.activeElement || document.body;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (el?.isContentEditable && lower !== 'escape' && lower !== 'esc') {
    return { ok: true, needsCdp: true };
  }
  const keyMap: Record<string, { key: string; code: string; keyCode: number }> = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    space: { key: ' ', code: 'Space', keyCode: 32 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  };
  const info = keyMap[lower] ?? { key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0 };
  const evInit = { key: info.key, code: info.code, keyCode: info.keyCode, which: info.keyCode, bubbles: true, cancelable: true, composed: true };
  const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', evInit));
  if (notCancelled) {
    if (info.key === 'Enter') {
      el.dispatchEvent(new KeyboardEvent('keypress', evInit));
      if (el.tagName === 'INPUT' && el.form) {
        if (typeof el.form.requestSubmit === 'function') {
          try { el.form.requestSubmit(); } catch { el.form.submit?.(); }
        } else {
          el.form.submit?.();
        }
      } else if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute?.('role') === 'button') {
        el.click?.();
      }
    } else if (info.key === 'Escape') {
      const dlg: any = document.querySelector('dialog[open]');
      if (dlg && typeof dlg.close === 'function') dlg.close();
    } else if (info.key === ' ') {
      if (el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio'))) {
        el.click?.();
      }
    }
  }
  el.dispatchEvent(new KeyboardEvent('keyup', evInit));
  return { ok: true, needsCdp: false };
}

export function runSelect(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement({ ...cfg, forInput: true });
  if (!found.ok) return found;
  const el = found.el;
  if (el.tagName !== 'SELECT') return { ok: false, reason: 'not_select', error: `Target <${el.tagName.toLowerCase()}> is not a <select> element.` };
  if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Select element is not visible.' };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'disabled', error: 'Select element is disabled.' };

  const target = String(cfg.value ?? '').trim();
  const targetLower = target.toLowerCase();
  let matched: HTMLOptionElement | null = null;
  for (const opt of Array.from(el.options) as HTMLOptionElement[]) {
    if (opt.value === target || opt.text.trim() === target) {
      matched = opt;
      break;
    }
  }
  if (!matched) {
    for (const opt of Array.from(el.options) as HTMLOptionElement[]) {
      if (opt.value.toLowerCase() === targetLower || opt.text.trim().toLowerCase().includes(targetLower)) {
        matched = opt;
        break;
      }
    }
  }
  if (!matched) {
    return {
      ok: false,
      reason: 'option_not_found',
      error: `Option "${target}" not found. Available: ${Array.from(el.options)
        .slice(0, 10)
        .map((o: any) => o.text.trim())
        .join(', ')}`,
    };
  }
  scrollElementIntoView(el);
  el.value = matched.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, selectedValue: matched.value, selectedText: matched.text.trim() };
}

export function runCheck(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement({ ...cfg, forInput: true });
  if (!found.ok) return found;
  const el = found.el;
  if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Checkbox/radio element is not visible.' };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return { ok: false, reason: 'disabled', error: 'Checkbox/radio element is disabled.' };
  }
  scrollElementIntoView(el);
  const want = Boolean(cfg.checked);
  if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
    if (Boolean(el.checked) !== want) el.click();
    return { ok: true, checked: Boolean(el.checked) };
  }
  const aria = el.getAttribute('aria-checked');
  if (aria !== null) {
    if ((aria === 'true') !== want) el.click();
    return { ok: true, checked: el.getAttribute('aria-checked') === 'true' };
  }
  el.click();
  return { ok: true, checked: want };
}

export function runDomDrag(cfg: any = {}): Record<string, unknown> {
  let srcEl: any = null;
  let sx = 0;
  let sy = 0;
  if (typeof cfg.x === 'number' && typeof cfg.y === 'number' && !cfg.ref && !cfg.selector) {
    sx = cfg.x;
    sy = cfg.y;
    srcEl = deepElementFromPoint(document, sx, sy);
  } else {
    const f = resolveElement({ ref: cfg.ref, selector: cfg.selector, label: cfg.label, text: cfg.text, role: cfg.role });
    if (!f.ok) return f;
    srcEl = f.el;
    scrollElementIntoView(srcEl);
    const r = srcEl.getBoundingClientRect();
    sx = r.left + r.width / 2;
    sy = r.top + r.height / 2;
  }

  let dstEl: any = null;
  let tx = 0;
  let ty = 0;
  if (typeof cfg.toX === 'number' && typeof cfg.toY === 'number' && !cfg.toRef && !cfg.toSelector) {
    tx = cfg.toX;
    ty = cfg.toY;
    dstEl = deepElementFromPoint(document, tx, ty) || document.body;
  } else {
    const f = resolveElement({ ref: cfg.toRef, selector: cfg.toSelector });
    if (!f.ok) return f;
    dstEl = f.el;
    scrollElementIntoView(dstEl);
    const r = dstEl.getBoundingClientRect();
    tx = r.left + r.width / 2;
    ty = r.top + r.height / 2;
  }
  if (!srcEl || !dstEl) return { ok: false, reason: 'not_found', error: 'Drag source or target not found' };

  // 1. HTML5 DragEvent sequence (if draggable)
  let dt: DataTransfer | undefined;
  try {
    dt = new DataTransfer();
  } catch {}
  try {
    srcEl.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: sx, clientY: sy }));
    dstEl.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: tx, clientY: ty }));
    dstEl.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: tx, clientY: ty }));
    dstEl.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: tx, clientY: ty }));
    srcEl.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt, clientX: tx, clientY: ty }));
  } catch {}

  // 2. Pointer + Mouse drag sequence for custom JS sliders/boards
  try {
    srcEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: sx, clientY: sy }));
    srcEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, buttons: 1, clientX: sx, clientY: sy }));
    for (let i = 1; i <= 4; i++) {
      const mx = sx + ((tx - sx) * i) / 4;
      const my = sy + ((ty - sy) * i) / 4;
      const under = deepElementFromPoint(document, mx, my) || dstEl;
      under.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: mx, clientY: my }));
      under.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, buttons: 1, clientX: mx, clientY: my }));
    }
    dstEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: tx, clientY: ty }));
    dstEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, buttons: 0, clientX: tx, clientY: ty }));
  } catch {}

  return { ok: true, from: [Math.round(sx), Math.round(sy)], to: [Math.round(tx), Math.round(ty)] };
}

export function runMarkUploadTarget(cfg: any = {}): Record<string, unknown> {
  const found = resolveElement({ ...cfg, forInput: true });
  if (!found.ok) return found;
  let el = found.el;
  if (!(el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file')) {
    const inner = el.querySelector?.('input[type="file"]');
    if (inner) el = inner;
  }
  const token = String(cfg.token || 't3b-' + Math.random().toString(36).slice(2));
  el.setAttribute('data-t3b-upload', token);
  return { ok: true, token };
}

export function runUnmarkUploadTarget(cfg: any = {}): Record<string, unknown> {
  const token = String(cfg.token || '');
  if (!token) return { ok: true };
  const el = findDeepSelector(`[data-t3b-upload="${token}"]`);
  if (el) el.removeAttribute('data-t3b-upload');
  return { ok: true };
}

export function runScroll(cfg: any = {}): Record<string, unknown> {
  const isHorizontal = cfg.direction === 'left' || cfg.direction === 'right' || (typeof cfg.deltaX === 'number' && cfg.deltaX !== 0 && !cfg.deltaY && !cfg.direction);
  const deltaY =
    typeof cfg.deltaY === 'number'
      ? cfg.deltaY
      : cfg.direction === 'up'
        ? -Math.round(window.innerHeight * 0.75)
        : cfg.direction === 'down'
          ? Math.round(window.innerHeight * 0.75)
          : cfg.direction === 'top' || cfg.direction === 'bottom' || cfg.direction === 'left' || cfg.direction === 'right'
            ? 0
            : isHorizontal
              ? 0
              : Math.round(window.innerHeight * 0.75);
  const deltaX =
    typeof cfg.deltaX === 'number'
      ? cfg.deltaX
      : cfg.direction === 'left'
        ? -Math.round(window.innerWidth * 0.6)
        : cfg.direction === 'right'
          ? Math.round(window.innerWidth * 0.6)
          : 0;

  const isScrollableEl = (el: any): boolean => {
    if (!el || el.nodeType !== 1) return false;
    const style = (el.ownerDocument?.defaultView || window).getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    const ov = isHorizontal ? style.overflowX || style.overflow : style.overflowY || style.overflow;
    if (!/(auto|scroll|overlay)/.test(ov)) return false;
    if (isHorizontal) return el.scrollWidth - el.clientWidth > 16;
    return el.scrollHeight - el.clientHeight > 16;
  };

  const canWindowScroll = (): boolean => {
    const htmlStyle = window.getComputedStyle(document.documentElement);
    const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;
    const htmlOv = isHorizontal ? htmlStyle.overflowX || htmlStyle.overflow : htmlStyle.overflowY || htmlStyle.overflow;
    const bodyOv = bodyStyle ? (isHorizontal ? bodyStyle.overflowX || bodyStyle.overflow : bodyStyle.overflowY || bodyStyle.overflow) : 'visible';
    if (htmlOv === 'hidden' || (htmlOv === 'visible' && bodyOv === 'hidden')) return false;
    const docEl = document.scrollingElement || document.documentElement;
    return isHorizontal ? docEl.scrollWidth - window.innerWidth > 16 : docEl.scrollHeight - window.innerHeight > 16;
  };

  const findScrollableAncestor = (el: any): any => {
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isScrollableEl(cur)) return cur;
      cur = cur.parentElement || cur.getRootNode?.()?.host || null;
    }
    return null;
  };

  const findBestInnerScroller = (root: any): any => {
    let best: any = null;
    let bestScore = -1;
    const stack: any[] = [root];
    let guard = 0;
    while (stack.length && guard++ < 4000) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (SKIP_TAGS.has(el.tagName) || el.hidden) continue;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if ((rect.width === 0 || rect.height === 0) && st.overflow === 'hidden') continue;

      if (el !== document.documentElement && isScrollableEl(el)) {
        const vw = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
        const vh = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
        if (vw >= 120 && vh >= 100) {
          const area = vw * vh;
          const range = isHorizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
          const score = area * (1 + Math.min(range / 2000, 1.5));
          if (score > bestScore) {
            bestScore = score;
            best = el;
          }
        }
      }
      if (el.shadowRoot) for (const c of el.shadowRoot.children) stack.push(c);
      for (const c of el.children) stack.push(c);
    }
    return best;
  };

  let scroller: any = null;
  if (cfg.ref || cfg.selector || cfg.section || cfg.label || cfg.text || cfg.role) {
    const f = resolveElement(cfg);
    if (!f.ok) return f;
    scroller = findScrollableAncestor(f.el);
    if (!scroller) {
      scrollElementIntoView(f.el);
      return {
        ok: true,
        mode: 'intoView',
        target: describeEl(f.el),
        dx: 0,
        dy: 0,
        scrollPos: Math.round(window.scrollY),
        maxScroll: Math.max(0, (document.scrollingElement || document.documentElement).scrollHeight - window.innerHeight),
        pct: 0,
        atEdge: null,
      };
    }
  } else {
    const dialogs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"], [aria-modal="true"]')).filter((d: any) => {
      if (!isVisible(d)) return false;
      if (d.tagName === 'DIALOG') {
        try { if (d.matches(':modal')) return true; } catch {}
      }
      if (d.getAttribute('aria-modal') === 'true') return true;
      return false;
    });
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const dlgScroller = isScrollableEl(dialogs[i]) ? dialogs[i] : findBestInnerScroller(dialogs[i]);
      if (dlgScroller) {
        scroller = dlgScroller;
        break;
      }
    }
    if (!scroller && !canWindowScroll()) {
      scroller = document.body && isScrollableEl(document.body) ? document.body : findBestInnerScroller(document.body || document.documentElement);
    }
  }

  if (!scroller) {
    const docEl = document.scrollingElement || document.documentElement;
    const beforeX = window.scrollX;
    const beforeY = window.scrollY;
    if (cfg.direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    else if (cfg.direction === 'bottom') window.scrollTo({ top: docEl.scrollHeight, behavior: 'instant' as ScrollBehavior });
    else window.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' as ScrollBehavior });

    const max = Math.max(0, isHorizontal ? docEl.scrollWidth - window.innerWidth : docEl.scrollHeight - window.innerHeight);
    const pos = Math.round(isHorizontal ? window.scrollX : window.scrollY);
    const pct = max > 0 ? Math.min(100, Math.round((pos / max) * 100)) : 100;
    const atEdge = pos <= 1 ? (isHorizontal ? 'left' : 'top') : max > 0 && pos >= max - 2 ? (isHorizontal ? 'right' : 'bottom') : null;
    return { ok: true, mode: 'window', target: 'window', dx: Math.round(window.scrollX - beforeX), dy: Math.round(window.scrollY - beforeY), scrollPos: pos, maxScroll: max, pct, atEdge };
  }

  const beforeX = scroller.scrollLeft;
  const beforeY = scroller.scrollTop;
  if (cfg.direction === 'top') scroller.scrollTop = 0;
  else if (cfg.direction === 'bottom') scroller.scrollTop = scroller.scrollHeight;
  else if (typeof scroller.scrollBy === 'function') scroller.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
  else {
    scroller.scrollLeft += deltaX;
    scroller.scrollTop += deltaY;
  }
  const max = Math.max(0, isHorizontal ? scroller.scrollWidth - scroller.clientWidth : scroller.scrollHeight - scroller.clientHeight);
  const pos = Math.round(isHorizontal ? scroller.scrollLeft : scroller.scrollTop);
  const pct = max > 0 ? Math.min(100, Math.round((pos / max) * 100)) : 100;
  const atEdge = pos <= 1 ? (isHorizontal ? 'left' : 'top') : max > 0 && pos >= max - 2 ? (isHorizontal ? 'right' : 'bottom') : null;
  return { ok: true, mode: 'container', target: describeEl(scroller), dx: Math.round(scroller.scrollLeft - beforeX), dy: Math.round(scroller.scrollTop - beforeY), scrollPos: pos, maxScroll: max, pct, atEdge };
}

export function runExtractText(cfg: any = {}): Record<string, unknown> {
  const offset = Math.max(0, Math.floor(Number(cfg.offset) || 0));
  const maxChars = Math.max(200, Math.min(Number(cfg.maxChars) || 12000, 100000));
  const scanCap = cfg.find ? 400_000 : Math.min(Math.max(offset + maxChars + 4000, 120_000), 400_000);

  let root: any = null;
  let explicitTarget = false;
  if (cfg.section) {
    root = resolveSectionElement(cfg.section);
    explicitTarget = true;
    if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
  } else if (cfg.selector) {
    root = findDeepSelector(cfg.selector);
    explicitTarget = true;
    if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
  } else {
    root = document.querySelector('main, [role="main"], article') || document.body || document.documentElement;
  }

  const BLOCK_TAGS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'DD', 'DT']);
  const STRIP_CHROME = new Set(['NAV', 'FOOTER', 'ASIDE', 'SELECT', 'OPTION', 'DATALIST']);
  const chunks: string[] = [];
  let len = 0;
  let scanCapped = false;

  const walkText = (node: any) => {
    if (!node || scanCapped) return;
    if (node.nodeType === 3) {
      const t = node.textContent?.replace(/\s+/g, ' ').trim();
      if (t) {
        if (len + t.length + 1 > scanCap) {
          chunks.push(t.slice(0, Math.max(0, scanCap - len)));
          scanCapped = true;
          return;
        }
        chunks.push(t);
        len += t.length + 1;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    if (!isVisible(node)) return;
    const role = (node.getAttribute('role') || '').toLowerCase();
    if (!explicitTarget && (STRIP_CHROME.has(node.tagName) || role === 'navigation' || role === 'contentinfo' || role === 'complementary')) return;
    if (node.tagName === 'SELECT') return;
    const isBlock = BLOCK_TAGS.has(node.tagName);
    if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== '\n') chunks.push('\n');
    for (const ch of node.childNodes) {
      if (scanCapped) break;
      walkText(ch);
    }
    if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== '\n') chunks.push('\n');
  };

  walkText(root);
  let body = chunks.join(' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (cfg.find) {
    const needle = String(cfg.find).trim().toLowerCase();
    const paras = body.split(/\n+/).filter((p) => p.toLowerCase().includes(needle));
    body = paras.length ? paras.join('\n\n') : `(no text matching ${JSON.stringify(cfg.find)})`;
  }
  const page = paginateText(body, offset, maxChars, scanCapped, scanCap, '\n', Boolean(cfg.find));
  return {
    ok: true,
    url: location.href,
    title: document.title,
    truncated: page.hasMore || page.scanTruncated,
    totalChars: page.totalChars,
    offset: page.offset,
    nextOffset: page.nextOffset,
    hasMore: page.hasMore,
    scanTruncated: page.scanTruncated,
    text: `# ${clean(document.title || '(untitled)', 120)} — ${compactPageUrl(location.href, 96)}\n\n${page.slice}`,
  };
}

export function runExtractMarkdown(cfg: any = {}): Record<string, unknown> {
  const offset = Math.max(0, Math.floor(Number(cfg.offset) || 0));
  const maxChars = Math.max(200, Math.min(Number(cfg.maxChars) || 12000, 100000));
  const scanCap = Math.min(Math.max(offset + maxChars + 4000, 120_000), 400_000);

  let root: any = null;
  let explicitTarget = false;
  if (cfg.section) {
    root = resolveSectionElement(cfg.section);
    explicitTarget = true;
    if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
  } else if (cfg.selector) {
    root = findDeepSelector(cfg.selector);
    explicitTarget = true;
    if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
  } else {
    root = document.querySelector('main, [role="main"], article') || document.body || document.documentElement;
  }

  const STRIP = new Set(['NAV', 'FOOTER', 'ASIDE', 'SELECT', 'OPTION', 'DATALIST']);
  const out: string[] = [];
  let len = 0;
  let scanCapped = false;

  const emit = (s: string) => {
    if (!s || scanCapped) return;
    if (len + s.length > scanCap) {
      out.push(s.slice(0, Math.max(0, scanCap - len)));
      scanCapped = true;
      return;
    }
    out.push(s);
    len += s.length;
  };

  const inlineText = (node: any): string => {
    if (!node) return '';
    if (node.nodeType === 3) return (node.textContent || '').replace(/\s+/g, ' ');
    if (node.nodeType !== 1 || !isVisible(node)) return '';
    if (node.tagName === 'CODE' && node.parentElement?.tagName !== 'PRE') {
      const t = (node.textContent || '').trim();
      return t ? '`' + t + '`' : '';
    }
    if (node.tagName === 'A') {
      const label = clean(node.innerText || node.textContent || '', 90);
      const href = node.getAttribute('href');
      if (!label) return '';
      if (href && !href.startsWith('javascript:') && href !== '#') return `[${label}](${compactHref(href, 64)})`;
      return label;
    }
    let buf = '';
    for (const c of node.childNodes) buf += inlineText(c);
    return buf;
  };

  const renderTable = (table: any) => {
    const rows = Array.from(table.querySelectorAll('tr')).filter(isVisible).slice(0, 25);
    if (!rows.length) return;
    const matrix = rows
      .map((tr: any) =>
        Array.from(tr.children)
          .filter((td: any) => td.tagName === 'TD' || td.tagName === 'TH')
          .map((td: any) => clean(td.innerText || '', 60).replace(/\|/g, '/')),
      )
      .filter((r) => r.length > 0);
    if (!matrix.length) return;
    const cols = Math.max(...matrix.map((r) => r.length));
    const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] || '');
    emit('\n| ' + pad(matrix[0]!).join(' | ') + ' |\n');
    emit('| ' + Array(cols).fill('---').join(' | ') + ' |\n');
    for (const r of matrix.slice(1)) emit('| ' + pad(r).join(' | ') + ' |\n');
    const totalRows = table.querySelectorAll('tr').length;
    if (totalRows > 25) emit(`… (+${totalRows - 25} more rows)\n`);
    emit('\n');
  };

  const walkMd = (node: any) => {
    if (!node || scanCapped || node.nodeType !== 1 || !isVisible(node)) return;
    const tag = node.tagName;
    const role = (node.getAttribute('role') || '').toLowerCase();
    if (!explicitTarget && (STRIP.has(tag) || role === 'navigation' || role === 'contentinfo')) return;
    if (tag === 'SELECT') return;
    if (/^H[1-6]$/.test(tag)) {
      const txt = clean(node.innerText || '', 160);
      if (txt) emit(`\n${'#'.repeat(Number(tag[1]))} ${txt}\n\n`);
      return;
    }
    if (tag === 'PRE') {
      const code = (node.innerText || '').trim().slice(0, 2000);
      if (code) emit(`\n\`\`\`\n${code}\n\`\`\`\n\n`);
      return;
    }
    if (tag === 'TABLE') {
      renderTable(node);
      return;
    }
    if (tag === 'LI') {
      const txt = clean(inlineText(node), 260);
      if (txt) emit(`- ${txt}\n`);
      return;
    }
    if (tag === 'P' || tag === 'BLOCKQUOTE') {
      const txt = clean(inlineText(node), 600);
      if (txt) emit(`${tag === 'BLOCKQUOTE' ? '> ' : ''}${txt}\n\n`);
      return;
    }
    const hasBlockChild = Array.from(node.children).some((c: any) =>
      /^(DIV|SECTION|ARTICLE|MAIN|UL|OL|LI|TABLE|P|PRE|BLOCKQUOTE|H[1-6]|FORM)$/.test(c.tagName),
    );
    if (!hasBlockChild) {
      const txt = clean(inlineText(node), 400);
      if (txt && txt.length >= 2) emit(txt + '\n');
      return;
    }
    for (const c of node.children) {
      if (scanCapped) break;
      walkMd(c);
    }
  };

  walkMd(root);
  const body = out.join('').replace(/\n{3,}/g, '\n\n').trim();
  const page = paginateText(body, offset, maxChars, scanCapped, scanCap, '\n', false);
  return {
    ok: true,
    url: location.href,
    title: document.title,
    truncated: page.hasMore || page.scanTruncated,
    totalChars: page.totalChars,
    offset: page.offset,
    nextOffset: page.nextOffset,
    hasMore: page.hasMore,
    scanTruncated: page.scanTruncated,
    text: `# ${clean(document.title || '(untitled)', 120)} — ${compactPageUrl(location.href, 96)}\n\n${page.slice}`,
  };
}

export function runCleanHtml(cfg: any = {}): Record<string, unknown> {
  const offset = Math.max(0, Math.floor(Number(cfg.offset) || 0));
  const maxChars = Math.max(200, Math.min(Number(cfg.maxChars) || 12000, 100000));
  let root: any = null;
  if (cfg.section) {
    root = resolveSectionElement(cfg.section);
    if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
  } else if (cfg.selector) {
    root = findDeepSelector(cfg.selector);
    if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
  } else {
    root = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
  }

  const maskSensitiveInClone = (node: any) => {
    if (!node || node.nodeType !== 1) return;
    if (isSensitiveInput(node)) {
      if (node.tagName === 'TEXTAREA') {
        if (node.textContent || node.value) node.textContent = '••••';
      } else if (node.getAttribute('value') || node.value) {
        node.setAttribute('value', '••••');
      }
    } else if (isSensitiveMeta(node) && node.getAttribute('content')) {
      node.setAttribute('content', '••••');
    }
    for (const ch of node.children) maskSensitiveInClone(ch);
  };

  if (cfg.rawHtml) {
    const rawClone = root.cloneNode(true);
    maskSensitiveInClone(rawClone);
    const raw = rawClone.outerHTML || '';
    const page = paginateText(raw, offset, maxChars, false, raw.length, '>', false);
    return { ok: true, truncated: page.hasMore, totalChars: page.totalChars, offset: page.offset, nextOffset: page.nextOffset, hasMore: page.hasMore, text: page.slice };
  }

  const KEEP_ATTRS = new Set(['id', 'name', 'href', 'src', 'alt', 'title', 'type', 'value', 'placeholder', 'role', 'aria-label', 'colspan', 'rowspan', 'checked', 'disabled']);
  const clone = root.cloneNode(true);
  const cleanAttrs = (el: any) => {
    if (!el || el.nodeType !== 1 || !el.attributes) return;
    const sensitive = isSensitiveInput(el);
    const sensitiveMeta = isSensitiveMeta(el);
    if (sensitive && el.tagName === 'TEXTAREA' && (el.textContent || el.value)) el.textContent = '••••';
    for (const attr of Array.from(el.attributes) as Attr[]) {
      if (!KEEP_ATTRS.has(attr.name)) el.removeAttribute(attr.name);
      else if (attr.name === 'href') el.setAttribute('href', compactHref(attr.value, 64));
      else if (attr.name === 'value' && sensitive && attr.value) el.setAttribute('value', '••••');
      else if (attr.name === 'content' && sensitiveMeta && attr.value) el.setAttribute('content', '••••');
    }
  };
  const prune = (node: any) => {
    cleanAttrs(node);
    for (const ch of Array.from(node.childNodes) as any[]) {
      if (ch.nodeType === 8) {
        ch.remove();
        continue;
      }
      if (ch.nodeType === 1) {
        if (SKIP_TAGS.has(ch.tagName) || ch.hidden || ch.getAttribute('aria-hidden') === 'true') {
          ch.remove();
          continue;
        }
        prune(ch);
      }
    }
  };
  prune(clone);
  const cleaned = (clone.outerHTML || '').replace(/>\s+</g, '><').replace(/\s{2,}/g, ' ').trim();
  const page = paginateText(cleaned, offset, maxChars, false, cleaned.length, '>', false);
  return { ok: true, truncated: page.hasMore, totalChars: page.totalChars, offset: page.offset, nextOffset: page.nextOffset, hasMore: page.hasMore, text: page.slice };
}

export function runExtractStructured(cfg: any = {}): Record<string, unknown> {
  const schema = cfg.schema;
  const defaultLimit = Math.max(1, Math.min(Number(cfg.limit) || 50, 200));
  const maxChars = Math.max(500, Math.min(Number(cfg.maxChars) || 8000, 100000));

  if (schema && typeof schema === 'object' && !Array.isArray(schema) && typeof schema.type === 'string' && schema.properties && typeof schema.properties === 'object') {
    return {
      ok: false,
      error: 'extract schema must be a CSS selector map like { title: "h1", rows: { selector: "tbody tr", fields: { name: "td:nth-child(1)" } } }, not a JSON Schema { type, properties }.',
    };
  }

  let root: any = null;
  if (cfg.section) {
    root = resolveSectionElement(cfg.section);
    if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
  } else if (cfg.selector) {
    try {
      root = findDeepSelector(cfg.selector);
    } catch (err: any) {
      return { ok: false, error: `Invalid selector "${cfg.selector}": ${err?.message || err}` };
    }
    if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
  } else {
    root = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
  }

  const errors: string[] = [];
  const parseSelectorSpec = (spec: string) => {
    const s = String(spec || '').trim();
    const atIdx = s.lastIndexOf('@');
    if (atIdx >= 0 && !s.slice(atIdx).includes(']') && !s.slice(atIdx).includes(' ')) {
      return { sel: s.slice(0, atIdx).trim(), attr: s.slice(atIdx + 1).trim() };
    }
    return { sel: s, attr: null as string | null };
  };

  const readValue = (el: any, attr: string | null): string | null => {
    if (!el) return null;
    if (attr) {
      const low = attr.toLowerCase();
      if (low === 'content' && isSensitiveMeta(el)) return el.getAttribute('content') ? '••••' : null;
      if (low === 'text') {
        if (isSensitiveInput(el)) return el.value || el.textContent ? '••••' : '';
        return clean(el.innerText || el.textContent || '', 300) || null;
      }
      if (low === 'value') {
        if (isSensitiveInput(el)) return el.value || el.getAttribute('value') || el.textContent ? '••••' : '';
        return clean(el.value ?? el.getAttribute('value') ?? '', 300);
      }
      const raw = el.getAttribute(attr);
      if (raw === null) return null;
      if (low === 'href' || low === 'src') {
        try { return new URL(raw, location.href).href; } catch { return raw; }
      }
      return clean(raw, 300);
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      if (isSensitiveInput(el)) return el.value || el.textContent ? '••••' : '';
      return clean(el.value ?? '', 300);
    }
    return clean(el.innerText || el.textContent || '', 300) || null;
  };

  const queryOneScoped = (base: any, sel: string, fieldPath: string): any => {
    if (!sel || sel === ':scope' || sel === '.') return base;
    try {
      const direct = base.querySelector(sel);
      if (direct) return direct;
    } catch {
      if (errors.length < 10) errors.push(`${fieldPath}: invalid selector "${sel}"`);
      return null;
    }
    const stack: any[] = [base];
    let guard = 0;
    while (stack.length && guard++ < 4000) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.shadowRoot) {
        try {
          const hit = cur.shadowRoot.querySelector(sel);
          if (hit) return hit;
        } catch {}
        for (const c of cur.shadowRoot.children) stack.push(c);
      }
      for (const c of cur.children) stack.push(c);
    }
    return null;
  };

  const queryManyScoped = (base: any, sel: string, limit: number, fieldPath: string): any[] => {
    if (!sel || sel === ':scope' || sel === '.') return [base];
    const results: any[] = [];
    try {
      for (const el of base.querySelectorAll(sel)) {
        results.push(el);
        if (results.length >= limit) return results;
      }
    } catch {
      if (errors.length < 10) errors.push(`${fieldPath}: invalid selector "${sel}"`);
      return [];
    }
    if (results.length > 0) return results;
    const stack: any[] = [base];
    let guard = 0;
    while (stack.length && results.length < limit && guard++ < 4000) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.shadowRoot) {
        try {
          for (const el of cur.shadowRoot.querySelectorAll(sel)) {
            results.push(el);
            if (results.length >= limit) return results;
          }
        } catch {}
        for (const c of cur.shadowRoot.children) stack.push(c);
      }
      for (const c of cur.children) stack.push(c);
    }
    return results;
  };

  const evalNode = (base: any, spec: any, fieldPath: string, depth = 0): any => {
    if (depth > 4 || spec === null || spec === undefined) return null;
    if (typeof spec === 'string') {
      const { sel, attr } = parseSelectorSpec(spec);
      return readValue(queryOneScoped(base, sel, fieldPath), attr);
    }
    if (Array.isArray(spec)) {
      if (spec.length === 0) return [];
      const first = spec[0];
      if (typeof first === 'string') {
        const { sel, attr } = parseSelectorSpec(first);
        return queryManyScoped(base, sel, defaultLimit, fieldPath)
          .map((el) => readValue(el, attr))
          .filter((v) => v !== null && v !== '');
      }
      return [];
    }
    if (typeof spec === 'object') {
      if (typeof spec.selector === 'string' && spec.fields && typeof spec.fields === 'object') {
        const lim = Math.max(1, Math.min(Number(spec.limit) || defaultLimit, 200));
        const items = queryManyScoped(base, spec.selector, lim, fieldPath);
        if (spec.all === false) {
          const first = items[0];
          if (!first) return null;
          const obj: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(spec.fields)) obj[k] = evalNode(first, v, `${fieldPath}.${k}`, depth + 1);
          return obj;
        }
        const rows: Record<string, unknown>[] = [];
        for (const item of items) {
          const obj: Record<string, unknown> = {};
          let hasAny = false;
          for (const [k, v] of Object.entries(spec.fields)) {
            const val = evalNode(item, v, `${fieldPath}.${k}`, depth + 1);
            obj[k] = val;
            if (val !== null && val !== '' && !(Array.isArray(val) && val.length === 0)) hasAny = true;
          }
          if (hasAny) rows.push(obj);
        }
        return rows;
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(spec)) {
        out[k] = evalNode(base, v, fieldPath ? `${fieldPath}.${k}` : k, depth + 1);
      }
      return out;
    }
    return null;
  };

  let extracted: any = evalNode(root, schema, '', 0);
  if (errors.length > 0 && extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
    extracted._errors = errors;
  }

  let json = JSON.stringify(extracted);
  let truncated = false;
  if (json.length > maxChars) {
    truncated = true;
    const trimmedCounts: Record<string, number> = {};
    const shrink = (): boolean => {
      if (Array.isArray(extracted) && extracted.length > 1) {
        extracted.pop();
        trimmedCounts.items = (trimmedCounts.items || 0) + 1;
        return true;
      }
      if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
        let largestKey: string | null = null;
        let largestLen = 1;
        for (const [k, v] of Object.entries(extracted)) {
          if (Array.isArray(v) && v.length > largestLen) {
            largestLen = v.length;
            largestKey = k;
          }
        }
        if (largestKey) {
          extracted[largestKey].pop();
          trimmedCounts[largestKey] = (trimmedCounts[largestKey] || 0) + 1;
          return true;
        }
      }
      return false;
    };
    let guard = 0;
    while (json.length > maxChars && guard++ < 500 && shrink()) {
      if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) extracted._truncated = trimmedCounts;
      json = JSON.stringify(extracted);
    }
    if (json.length > maxChars) {
      if (Array.isArray(extracted)) {
        extracted = { items: extracted.slice(0, 1), _truncated: trimmedCounts };
        json = JSON.stringify(extracted);
      }
      if (json.length > maxChars) {
        json = JSON.stringify({ _truncated: true, maxChars, preview: json.slice(0, Math.max(100, maxChars - 80)) });
      }
    }
  }

  return { ok: true, data: extracted, truncated, text: json };
}

export function runExtractTables(cfg: any = {}): Record<string, unknown> {
  const limit = Math.max(1, Math.min(Number(cfg.limit) || 30, 200));
  const maxChars = Math.max(1000, Math.min(Number(cfg.maxChars) || 12000, 100000));
  const root: any = cfg.section
    ? resolveSectionElement(cfg.section)
    : cfg.selector
      ? findDeepSelector(cfg.selector)
      : document.querySelector('main, [role="main"]') || document.body;
  if (!root) return { ok: false, error: 'Target container not found' };

  const tables = root.tagName === 'TABLE' ? [root] : Array.from(root.querySelectorAll('table, [role="table"], [role="grid"]')).filter(isVisible);
  if (tables.length === 0) return { ok: true, text: '(no visible tables found)' };

  const parts: string[] = [];
  let budget = maxChars;
  tables.forEach((tbl: any, idx: number) => {
    if (budget <= 0) return;
    const allRows = tbl.tagName === 'TABLE' ? Array.from(tbl.querySelectorAll('tr')).filter(isVisible) : Array.from(tbl.querySelectorAll('[role="row"]')).filter(isVisible);
    if (!allRows.length) return;
    const matrix = allRows
      .slice(0, limit)
      .map((r: any) => {
        const cells = tbl.tagName === 'TABLE'
          ? Array.from(r.children).filter((c: any) => c.tagName === 'TH' || c.tagName === 'TD')
          : Array.from(r.querySelectorAll('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]'));
        return cells.map((c: any) => clean(c.innerText || '', 64).replace(/\|/g, '/'));
      })
      .filter((r: string[]) => r.length > 0);
    if (!matrix.length) return;
    const cols = Math.max(...matrix.map((r: string[]) => r.length));
    const pad = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] || '');
    const caption = clean(tbl.querySelector('caption')?.innerText || tbl.getAttribute('aria-label') || '', 80);
    const lines = [
      `### Table ${idx + 1}${caption ? ': ' + caption : ''} (${allRows.length} rows x ${cols} cols)`,
      '| ' + pad(matrix[0]!).join(' | ') + ' |',
      '| ' + Array(cols).fill('---').join(' | ') + ' |',
      ...matrix.slice(1).map((r: string[]) => '| ' + pad(r).join(' | ') + ' |'),
    ];
    if (allRows.length > limit) lines.push(`… (+${allRows.length - limit} more rows; raise limit)`);
    const block = lines.join('\n');
    parts.push(block.slice(0, budget));
    budget -= block.length + 2;
  });
  return { ok: true, text: parts.join('\n\n') || '(no table data)' };
}

export function runExtractLinks(cfg: any = {}): Record<string, unknown> {
  const limit = Math.max(1, Math.min(Number(cfg.limit) || 60, 200));
  const root: any = cfg.section
    ? resolveSectionElement(cfg.section)
    : cfg.selector
      ? findDeepSelector(cfg.selector)
      : document.querySelector('main, [role="main"]') || document.body;
  if (!root) return { ok: false, error: 'Target container not found' };

  const needle = cfg.find ? String(cfg.find).trim().toLowerCase() : null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of root.querySelectorAll('a[href]')) {
    if (out.length >= limit) break;
    if (!isVisible(a)) continue;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('javascript:') || href === '#') continue;
    const cleanUrl = compactHref(href, 80);
    const label = clean(getAccessibleName(a) || a.innerText || '', 80);
    const key = cleanUrl + '|' + label;
    if (seen.has(key)) continue;
    if (needle && !label.toLowerCase().includes(needle) && !cleanUrl.toLowerCase().includes(needle)) continue;
    seen.add(key);
    out.push(`${label ? `[${label}]` : '[link]'}(${cleanUrl})`);
  }
  return { ok: true, text: out.length ? out.join('\n') : '(no matching links)' };
}

export function runAnnotateOverlay(cfg: any = {}): { count: number; legend: string[] } {
  const existing = document.getElementById('__t3b_som_overlay');
  if (existing) existing.remove();
  const store = globalThis.__t3bRefs;
  if (!store || store.size === 0) return { count: 0, legend: [] };

  const fullPage = Boolean(cfg.fullPage);
  const clip = cfg.clip ?? null;
  const scale = Math.max(0.25, Math.min(Number(cfg.scale) || 1, 2));
  const maxLabels = Math.max(1, Math.min(Number(cfg.maxLabels) || 60, 120));
  const useDocCoords = Boolean(fullPage || clip);

  const host: any = document.createElement('div');
  host.id = '__t3b_som_overlay';
  host.setAttribute('aria-hidden', 'true');

  let usedTopLayer = false;
  if (!useDocCoords && typeof host.showPopover === 'function') {
    try {
      host.setAttribute('popover', 'manual');
      host.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;margin:0;padding:0;border:0;background:transparent;pointer-events:none;overflow:hidden;';
      usedTopLayer = true;
    } catch {
      usedTopLayer = false;
    }
  }
  if (!usedTopLayer) {
    host.style.cssText = useDocCoords
      ? `position:absolute;top:0;left:0;width:${Math.max(document.documentElement.scrollWidth, innerWidth)}px;height:${Math.max(document.documentElement.scrollHeight, innerHeight)}px;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:visible;`
      : 'position:fixed;inset:0;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:hidden;';
  }

  const fontSize = Math.min(24, Math.max(10, Math.ceil(11 / scale)));
  const lineH = Math.ceil(fontSize * 1.35);
  const padX = Math.max(4, Math.ceil(4 / scale));
  const borderW = Math.max(1.5, Math.min(3, 1.5 / scale));

  const shadow: ShadowRoot | HTMLElement = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
  const styleEl = document.createElement('style');
  styleEl.textContent =
    `*{box-sizing:border-box;pointer-events:none;}` +
    `.b{position:absolute;border:${borderW}px solid #2563eb;border-radius:3px;background:rgba(37,99,235,0.06);}` +
    `.t{position:absolute;left:-1px;background:#111827;color:#fff;font:700 ${fontSize}px/${lineH}px ui-monospace,Consolas,monospace;padding:0 ${padX}px;border-radius:3px;white-space:nowrap;box-shadow:0 1px 2px rgba(0,0,0,0.45);}`;
  shadow.appendChild(styleEl);

  const placed: Array<{ x: number; y: number }> = [];
  const legend: string[] = [];
  const sx = window.scrollX;
  const sy = window.scrollY;
  const minTop = clip ? clip.y + lineH + 2 : lineH + 2;

  for (const [ref, el] of store.entries()) {
    if (placed.length >= maxLabels) break;
    if (!el || !el.isConnected || !isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;

    let offX = 0;
    let offY = 0;
    let win: any = el.ownerDocument?.defaultView;
    while (win && win !== window && win.frameElement) {
      const fr = win.frameElement.getBoundingClientRect();
      offX += fr.left;
      offY += fr.top;
      win = win.parent;
    }

    const vpLeft = r.left + offX;
    const vpTop = r.top + offY;
    const docLeft = vpLeft + sx;
    const docTop = vpTop + sy;

    if (clip) {
      if (docLeft + r.width < clip.x || docLeft > clip.x + clip.width || docTop + r.height < clip.y || docTop > clip.y + clip.height) continue;
    } else if (!fullPage) {
      if (vpLeft + r.width < 0 || vpLeft > innerWidth || vpTop + r.height < 0 || vpTop > innerHeight) continue;
    }

    const drawLeft = useDocCoords ? docLeft : vpLeft;
    const drawTop = useDocCoords ? docTop : vpTop;
    if (placed.some((p) => Math.abs(p.x - drawLeft) < 16 && Math.abs(p.y - drawTop) < 14)) continue;
    placed.push({ x: drawLeft, y: drawTop });

    const box = document.createElement('div');
    box.className = 'b';
    box.style.left = Math.round(drawLeft) + 'px';
    box.style.top = Math.round(drawTop) + 'px';
    box.style.width = Math.round(r.width) + 'px';
    box.style.height = Math.round(r.height) + 'px';

    const tag = document.createElement('span');
    tag.className = 't';
    tag.textContent = ref;
    tag.style.top = drawTop > minTop ? `-${lineH + 2}px` : '0px';
    box.appendChild(tag);
    shadow.appendChild(box);

    const role = (el.getAttribute('role') || el.tagName.toLowerCase()).toLowerCase();
    const nm = clean(getAccessibleName(el), 40);
    legend.push(`${ref}:${role === 'a' ? 'link' : role}${nm ? ' ' + JSON.stringify(nm) : ''}`);
  }

  (document.documentElement || document.body).appendChild(host);
  if (usedTopLayer) {
    try { host.showPopover(); } catch {}
  }
  return { count: placed.length, legend };
}

export function runRemoveAnnotateOverlay(): boolean {
  const el = document.getElementById('__t3b_som_overlay');
  if (el) el.remove();
  return true;
}

export function runStorageOp(cfg: any = {}): Record<string, unknown> {
  const op = cfg.storageOp === 'clear' ? 'clear' : cfg.storageOp === 'set' ? 'set' : 'read';
  const type = cfg.storageType ?? 'all';
  const filter = cfg.filter ? String(cfg.filter).toLowerCase() : null;
  const keyTarget = cfg.key ? String(cfg.key) : null;
  const valTarget = cfg.value !== undefined ? String(cfg.value) : '';

  const readStore = (store: Storage | undefined) => {
    const entries: Array<{ key: string; value: string; length: number }> = [];
    if (!store) return entries;
    try {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k === null) continue;
        if (keyTarget && k !== keyTarget) continue;
        if (filter && !k.toLowerCase().includes(filter)) continue;
        const v = store.getItem(k) ?? '';
        entries.push({ key: k, value: v.slice(0, 500), length: v.length });
        if (entries.length >= 100) break;
      }
    } catch {
      // Storage may be blocked in sandboxed frames
    }
    return entries;
  };

  const clearStore = (store: Storage | undefined): number => {
    if (!store) return 0;
    try {
      if (keyTarget) {
        if (store.getItem(keyTarget) !== null) {
          store.removeItem(keyTarget);
          return 1;
        }
        return 0;
      }
      if (filter) {
        const toRemove: string[] = [];
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k && k.toLowerCase().includes(filter)) toRemove.push(k);
        }
        for (const k of toRemove) store.removeItem(k);
        return toRemove.length;
      }
      const n = store.length;
      store.clear();
      return n;
    } catch {
      return 0;
    }
  };

  const out: Record<string, unknown> = { ok: true, origin: location.origin };
  if (op === 'set') {
    if (!keyTarget) return { ok: false, error: 'storage set requires `key`' };
    try {
      if (type === 'sessionStorage') {
        window.sessionStorage.setItem(keyTarget, valTarget);
        out.setSession = keyTarget;
      } else {
        window.localStorage.setItem(keyTarget, valTarget);
        out.setLocal = keyTarget;
      }
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Failed to write web storage' };
    }
    return out;
  }
  if (op === 'clear') {
    if (type === 'all' || type === 'localStorage') out.clearedLocal = clearStore(window.localStorage);
    if (type === 'all' || type === 'sessionStorage') out.clearedSession = clearStore(window.sessionStorage);
    return out;
  }
  if (type === 'all' || type === 'localStorage') out.localStorage = readStore(window.localStorage);
  if (type === 'all' || type === 'sessionStorage') out.sessionStorage = readStore(window.sessionStorage);
  return out;
}

export function dispatchDomOp(op: string, cfg?: Record<string, unknown>): unknown {
  switch (op) {
    case 'pageInfo':
      return runPageInfo();
    case 'waitCheck':
      return runWaitCheck(cfg);
    case 'outline':
      return runOutline();
    case 'snapshot':
      return runSnapshot(cfg);
    case 'resolveTarget':
      return runResolveTarget(cfg);
    case 'domClick':
      return runDomClick(cfg);
    case 'domHover':
      return runDomHover(cfg);
    case 'fill':
      return runFill(cfg);
    case 'domType':
      return runDomType(cfg);
    case 'domPressKey':
      return runDomPressKey(cfg);
    case 'select':
      return runSelect(cfg);
    case 'check':
      return runCheck(cfg);
    case 'domDrag':
      return runDomDrag(cfg);
    case 'scroll':
      return runScroll(cfg);
    case 'text':
      return runExtractText(cfg);
    case 'markdown':
      return runExtractMarkdown(cfg);
    case 'html':
      return runCleanHtml(cfg);
    case 'extract':
      return runExtractStructured(cfg);
    case 'tables':
      return runExtractTables(cfg);
    case 'links':
      return runExtractLinks(cfg);
    case 'annotateOverlay':
      return runAnnotateOverlay(cfg);
    case 'removeAnnotateOverlay':
      return runRemoveAnnotateOverlay();
    case 'markUploadTarget':
      return runMarkUploadTarget(cfg);
    case 'unmarkUploadTarget':
      return runUnmarkUploadTarget(cfg);
    case 'storage':
      return runStorageOp(cfg);
    default:
      throw new Error(`Unknown DOM op: ${op}`);
  }
}
