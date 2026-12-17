import { normalizeUrlForDiff } from '../shared/url-match.js';

/**
 * Self-contained isolated-world DOM/ARIA snapshot, progressive-disclosure readers
 * (outline, section text/markdown/clean-html, tables, links, find), and semantic element locators.
 * Executed inside a dedicated CDP isolated world (`__t3b_iso`) so zero globals touch the page's window.
 */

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
  | 'option_not_found';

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
  mode: 'intoView' | 'container';
  target: string;
  dx: number;
  dy: number;
  scrollPos: number;
  maxScroll: number;
  pct: number;
  atEdge: 'top' | 'bottom' | 'left' | 'right' | null;
}

/**
 * Shared in-page helper snippet for visibility, accessible naming, URL compaction,
 * deep Shadow DOM / same-origin iframe traversal, and section/semantic resolution.
 */
const SHARED_DOM_HELPERS = `
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH', 'META', 'LINK', 'HEAD', 'BR', 'HR', 'WBR']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'slider', 'spinbutton', 'treeitem', 'gridcell'
  ]);
  const TRACKING_RE = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|sca_esv|rlz|sxsrf|ved|ei|gs_lp|uact|oq|biw|bih|dpr|sclient|ref_src|ref_url|si|pp|feature|trk|trkInfo|lipi|licu)$/i;

  const clean = (s, max = 140) => {
    if (!s) return '';
    const collapsed = String(s).replace(/\\s+/g, ' ').trim();
    return collapsed.length > max ? collapsed.slice(0, max - 1) + '…' : collapsed;
  };

  const compactUrl = (raw, max = 96, stripSameOrigin = false) => {
    if (!raw) return '';
    try {
      const u = new URL(raw, location.href);
      const sameOrigin = stripSameOrigin && u.origin === location.origin;
      const base = sameOrigin ? u.pathname : (u.origin + u.pathname);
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
  };
  const compactHref = (raw, max = 64) => compactUrl(raw, max, true);
  const compactPageUrl = (raw, max = 96) => compactUrl(raw, max, false);

  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName)) return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        if (el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return true;
        const win = el.ownerDocument?.defaultView || window;
        const style = win.getComputedStyle(el);
        return style?.display === 'contents' && style.visibility !== 'hidden' && style.opacity !== '0';
      } catch {}
    }
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (!style) return false;
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    if (style.display === 'contents') return true;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && style.overflow === 'hidden') return false;
    return true;
  };

  // Looser actionability visibility check (Playwright-style): allows opacity:0 & aria-hidden inputs
  // behind custom-styled checkboxes/radios while still blocking display:none, visibility:hidden, and 0x0 boxes.
  const isActionableVisible = (el) => {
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
      } catch {}
    }
    const win = el.ownerDocument?.defaultView || window;
    const style = win.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.display === 'contents') return true;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const hasOwnRect = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };

  const getAccessibleName = (el) => {
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return clean(ariaLabel);
    const doc = el.ownerDocument || document;
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map((id) => {
        const t = doc.getElementById(id);
        return t ? clean(t.innerText || t.textContent || '') : '';
      }).filter(Boolean);
      if (parts.length) return clean(parts.join(' '));
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.id) {
        try {
          const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl) return clean(lbl.innerText || lbl.textContent || '');
        } catch {}
      }
      const parentLbl = el.closest('label');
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
  };

  const isInteractive = (el) => {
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
  };

  const isSensitiveInput = (el) => {
    if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return false;
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (el.tagName === 'INPUT' && t === 'password') return true;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (/password|one-time-code|cc-(number|csc|exp)/.test(ac)) return true;
    const nm = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '')).toLowerCase();
    return /(passwd|password|secret|otp|token|card.?num|cardnumber|cvc|cvv|csc|ccnum|private.?key|api.?key|csrf|xsrf)/.test(nm);
  };

  const isSensitiveMeta = (el) => {
    if (!el || el.tagName !== 'META') return false;
    const nm = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('property') || '')).toLowerCase();
    return /(csrf|xsrf|token|secret|api.?key)/.test(nm);
  };

  const paginateText = (full, offset, maxChars, scanCapped, scanCapLimit, snapChar, isFiltered) => {
    const total = full.length;
    if (offset > 0 && offset >= total) {
      const capNote = scanCapped ? ' [scan capped at ' + scanCapLimit + ' chars]' : '';
      return {
        slice: '(offset ' + offset + ' >= totalChars ' + total + '; nothing remaining)' + capNote,
        totalChars: total,
        offset,
        nextOffset: null,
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
      const parts = ['chars ' + offset + '-' + end + ' / ' + total + (scanCapped && !isFiltered ? '+' : '')];
      if (hasMore) parts.push('nextOffset: ' + end);
      else parts.push('end');
      if (scanCapped) parts.push('scan capped at ' + scanCapLimit + ' chars');
      footer = '\\n\\n[' + parts.join(' | ') + ']';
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
  };

  const findDeepSelector = (sel, doc = document) => {
    const direct = doc.querySelector(sel);
    if (direct) return direct;
    const stack = [doc.documentElement];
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
        } catch {}
      }
      for (const c of cur.children) stack.push(c);
    }
    return null;
  };

  const resolveSectionElement = (sectionQuery) => {
    if (!sectionQuery) return null;
    const q = String(sectionQuery).trim();
    const store = globalThis.__t3bSections;
    if (store && store.has(q)) {
      const el = store.get(q);
      if (el && el.isConnected) return el;
    }
    const lower = q.toLowerCase();
    if (store) {
      for (const [key, entry] of (globalThis.__t3bSectionMeta || [])) {
        if (entry.toLowerCase().includes(lower)) {
          const el = store.get(key);
          if (el && el.isConnected) return el;
        }
      }
    }
    // Direct DOM fallback: match heading or section/article/form/table by heading text or aria-label
    const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, section[aria-label], form[aria-label], table, [role="dialog"]')).filter(isVisible);
    for (const h of headings) {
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
  };

  const findBySemanticTarget = (queryText, wantedRole, forInput = false) => {
    const q = String(queryText || '').trim().toLowerCase();
    const roleWanted = wantedRole ? String(wantedRole).trim().toLowerCase() : null;
    if (!q && !roleWanted) return null;

    let best = null;
    let bestScore = -1;

    const visit = (root) => {
      if (!root) return;
      const stack = [root];
      let guard = 0;
      while (stack.length && guard++ < 12000) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (!isVisible(el)) continue;

        if (isInteractive(el)) {
          const tag = el.tagName.toLowerCase();
          const role = (el.getAttribute('role') || '').toLowerCase();
          const effRole = role || (tag === 'a' ? 'link' : tag === 'input' ? (el.getAttribute('type') || 'textbox').toLowerCase() : tag === 'textarea' ? 'textbox' : el.isContentEditable ? 'textbox' : tag);
          const isInputLike = tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable || role === 'textbox' || role === 'combobox' || role === 'searchbox';

          if (!roleWanted || effRole === roleWanted || tag === roleWanted) {
            const name = getAccessibleName(el).toLowerCase();
            const ph = (el.getAttribute('placeholder') || '').toLowerCase();
            const nm = (el.getAttribute('name') || '').toLowerCase();
            let score = 0;
            if (!q) {
              score = 10;
            } else if (name === q) {
              score = 500;
            } else if (ph === q || nm === q) {
              score = 450;
            } else if (name.startsWith(q)) {
              score = 350;
            } else if (name.includes(q)) {
              score = 260 - Math.min(80, Math.max(0, name.length - q.length));
            } else if (ph.includes(q) || nm.includes(q)) {
              score = 200;
            }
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
          } catch {}
        }
        for (const c of el.children) stack.push(c);
      }
    };

    visit(document.body || document.documentElement);
    return best;
  };
`;

/**
 * Generates an isolated-world expression that builds a compact structural outline
 * of the page (`s1`, `s2`, `s3`...) for progressive disclosure (~80-250 tokens).
 */
export function buildOutlineExpression(): string {
  return `(() => {
    ${SHARED_DOM_HELPERS}
    const store = (globalThis.__t3bSections = new Map());
    const meta = (globalThis.__t3bSectionMeta = []);
    let seq = 0;

    const candidates = [];
    const seen = new Set();

    const seenSignatures = new Set();

    const addCandidate = (el, kind, label) => {
      if (!el || seen.has(el) || !isVisible(el)) return;
      if (el.tagName === 'FOOTER' || el.getAttribute('role') === 'contentinfo') return;
      if (el.tagName === 'NAV' && !label) return;
      const text = clean(el.innerText || '', 8000);
      const words = text ? text.split(/\\s+/).length : 0;
      const controls = el.querySelectorAll('a[href], button, input, select, textarea, [contenteditable="true"]').length;
      if (words < 3 && controls === 0) return;
      const sig = words + ':' + controls + ':' + text.slice(0, 60);
      if (seenSignatures.has(sig)) return;
      seen.add(el);
      seenSignatures.add(sig);
      seq++;
      const id = 's' + seq;
      store.set(id, el);
      const cleanLabel = clean(label || '', 90);
      meta.push([id, cleanLabel || kind]);

      let detail = words + 'w, ' + controls + ' ctrls';
      if (el.tagName === 'TABLE') {
        const rows = el.querySelectorAll('tr').length;
        const cols = el.querySelector('tr')?.children?.length || 0;
        detail = rows + ' rows x ' + cols + ' cols';
      } else if (el.tagName === 'FORM') {
        const fields = el.querySelectorAll('input:not([type="hidden"]), textarea, select').length;
        detail = fields + ' fields, ' + controls + ' ctrls';
      }
      candidates.push('[' + id + '] ' + kind + (cleanLabel ? ' ' + JSON.stringify(cleanLabel) : '') + ' (' + detail + ')');
    };

    const root = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
    // First index semantic containers (sections, articles, forms, tables, dialogs)
    const semanticEls = root.querySelectorAll('section, article, form, table, [role="dialog"], [role="region"]');
    for (const el of semanticEls) {
      if (seq >= 40) break;
      const tag = (el.getAttribute('role') || el.tagName).toLowerCase();
      const heading = el.querySelector('h1, h2, h3, h4, caption, legend');
      const label = el.getAttribute('aria-label') || (heading ? heading.innerText : '');
      if (tag === 'section' && !label) continue;
      addCandidate(el, tag, label);
    }

    // If page uses flat headings inside divs (common in blogs/docs/dashboards), index heading parents
    if (candidates.length < 3) {
      const headings = root.querySelectorAll('h1, h2, h3');
      for (const h of headings) {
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

    // Always ensure main itself is available if nothing else matched
    if (candidates.length === 0 && root) {
      addCandidate(root, 'main', document.title);
    }

    const metaDesc = clean(
      document.querySelector('meta[name="description"]')?.getAttribute('content') ||
      document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '',
      140,
    );
    const totalTables = root ? root.querySelectorAll('table, [role="table"], [role="grid"]').length : 0;
    const totalForms = root ? root.querySelectorAll('form').length : 0;
    const totalLinks = root ? root.querySelectorAll('a[href]').length : 0;

    const header = [
      '# Outline: ' + clean(document.title || '(untitled)', 120) + ' — ' + compactPageUrl(location.href, 96),
      'sections: ' + seq + ' | tables: ' + totalTables + ' | forms: ' + totalForms + ' | links: ' + totalLinks + ' (pass section:"s1" or "<heading>" to view text|markdown|html|snapshot|tables|screenshot)',
    ];
    if (metaDesc) header.push('summary: ' + metaDesc);
    return {
      url: location.href,
      title: document.title,
      sectionCount: seq,
      text: header.join('\\n') + '\\n\\n' + candidates.join('\\n'),
    };
  })()`;
}

/**
 * Generates the JS expression run in the tab's isolated world to index elements and produce a compact snapshot.
 */
export function buildSnapshotExpression(opts: SnapshotOptions): string {
  const config = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    scope: opts.scope ?? 'auto',
    interactiveOnly: Boolean(opts.interactiveOnly),
    maxChars: Math.max(500, Math.min(opts.maxChars ?? 10000, 100000)),
    startRefSeq: Math.max(0, Math.floor(opts.startRefSeq ?? 0)),
  });

  return `(() => {
    const cfg = ${config};
    ${SHARED_DOM_HELPERS}
    const store = (globalThis.__t3bRefs = new Map());
    let refSeq = cfg.startRefSeq;

    const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
    const LANDMARK_TAGS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM', 'DIALOG', 'SECTION', 'ARTICLE']);

    const formatInteractive = (el, ref) => {
      const tag = el.tagName.toLowerCase();
      const role = (el.getAttribute('role') || '').toLowerCase();
      let kind = role || tag;
      if (tag === 'a') kind = 'link';
      else if (tag === 'input') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        kind = t === 'text' || t === 'email' || t === 'search' || t === 'url' || t === 'tel' || t === 'number'
          ? (t === 'text' ? 'input' : 'input:' + t)
          : t;
      } else if (tag === 'textarea') kind = 'textarea';
      else if (el.isContentEditable) kind = 'editable';

      const name = getAccessibleName(el);
      const bits = ['[' + ref + ']', kind];
      if (name) bits.push(JSON.stringify(name));

      const isDisabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');

      if (tag === 'input' || tag === 'textarea') {
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
          if (el.checked) bits.push('[checked]');
        } else {
          const val = el.value ?? '';
          if (val) {
            bits.push('val=' + JSON.stringify(isSensitiveInput(el) ? '••••' : clean(val, 80)));
          }
        }
      } else if (tag === 'select') {
        const sel = el;
        const selected = sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
        if (selected) bits.push('val=' + JSON.stringify(clean(selected.text || selected.value, 50)));
        if (!isDisabled && sel.options && sel.options.length > 0) {
          const opts = Array.from(sel.options).slice(0, 5).map((o) => clean(o.text || o.value, 26));
          const suffix = sel.options.length > 5 ? ',…+' + (sel.options.length - 5) : '';
          bits.push('opts=[' + opts.join(', ') + suffix + ']');
        }
      } else if (tag === 'a') {
        const href = el.getAttribute('href');
        if (href && !href.startsWith('javascript:') && href !== '#') {
          bits.push('-> ' + compactHref(href, 58));
        }
      }

      if (isDisabled) bits.push('[disabled]');
      if (el.getAttribute('aria-expanded') === 'true') bits.push('[expanded]');
      if (el.getAttribute('aria-selected') === 'true') bits.push('[selected]');
      if (el.getAttribute('aria-checked') === 'true' && tag !== 'input') bits.push('[checked]');
      if (el.required || el.getAttribute('aria-required') === 'true') bits.push('[required]');
      return bits.join(' ');
    };

    let root = document.body || document.documentElement;
    let scopedTo = undefined;
    let omittedSummary = undefined;

    if (cfg.section) {
      const found = resolveSectionElement(cfg.section);
      if (!found) {
        return {
          url: location.href,
          title: document.title,
          viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY, scrollHeight: document.documentElement.scrollHeight },
          refCount: 0,
          truncated: false,
          text: 'Section not found: ' + cfg.section + ' (run view mode:"outline" to list section IDs)',
        };
      }
      root = found;
      scopedTo = 'section:' + cfg.section;
    } else if (cfg.selector) {
      const found = findDeepSelector(cfg.selector);
      if (!found) {
        return {
          url: location.href,
          title: document.title,
          viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY, scrollHeight: document.documentElement.scrollHeight },
          refCount: 0,
          truncated: false,
          text: 'Selector not found: ' + cfg.selector,
        };
      }
      root = found;
      scopedTo = cfg.selector;
    } else if (cfg.scope === 'main' || cfg.scope === 'auto') {
      const mains = Array.from(document.querySelectorAll('main, [role="main"]')).filter(isVisible);
      if (mains.length === 1) {
        const mainEl = mains[0];
        const bodyLen = (document.body?.innerText || '').length;
        const mainLen = (mainEl.innerText || '').length;
        const shouldScope = cfg.scope === 'main' || (mainLen >= 100 && (bodyLen === 0 || mainLen >= bodyLen * 0.2));
        if (shouldScope) {
          root = mainEl;
          scopedTo = 'main';
          const totalInteractive = document.querySelectorAll('a[href], button, input, select, textarea').length;
          const mainInteractive = mainEl.querySelectorAll('a[href], button, input, select, textarea').length;
          const outside = Math.max(0, totalInteractive - mainInteractive);
          if (outside > 0) {
            omittedSummary = 'Scoped to <main> (' + outside + ' nav/header/footer controls outside; pass scope:"full" if needed)';
          }
        }
      }
    }

    const lines = [];
    let charBudget = cfg.maxChars;
    let truncated = false;
    let visitedNodes = 0;
    let omittedFooter = false;
    let hasCrossOriginIframes = false;
    const MAX_VISITED = 15000;
    const findNeedle = cfg.find ? String(cfg.find).trim().toLowerCase() : null;

    const pushLine = (line) => {
      if (!line) return true;
      if (findNeedle && !line.toLowerCase().includes(findNeedle)) return true;
      if (charBudget - line.length - 1 < 0) {
        truncated = true;
        charBudget = 0;
        return false;
      }
      lines.push(line);
      charBudget -= line.length + 1;
      return true;
    };

    const getDirectText = (el) => {
      let out = '';
      for (const node of el.childNodes) {
        if (node.nodeType === 3) {
          const t = node.textContent?.replace(/\\s+/g, ' ').trim();
          if (t) out += (out ? ' ' : '') + t;
        }
      }
      return clean(out, 220);
    };

    const walk = (node, depth, frameDepth = 0) => {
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

        // Skip footer noise by default unless scope:"full" or explicitly targeted
        if (
          cfg.scope !== 'full' &&
          !cfg.selector &&
          !cfg.section &&
          (tag === 'FOOTER' || role === 'contentinfo')
        ) {
          omittedFooter = true;
          return;
        }

        // Prevent giant tables from consuming the entire snapshot budget
        if (tag === 'TBODY' && el.children.length > 25 && !findNeedle) {
          const indent = '  '.repeat(Math.min(depth, 5));
          let shown = 0;
          for (const ch of el.children) {
            if (truncated) return;
            if (shown >= 20) {
              pushLine(indent + '… (+' + (el.children.length - shown) + ' more rows; use view mode:"tables" or find:"...")');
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
          let doc = null;
          try {
            doc = el.contentDocument;
          } catch {
            doc = null;
          }
          if (doc && doc.body) {
            pushLine(indent + '<iframe' + (src ? ' ' + JSON.stringify(src) : '') + '>');
            walk(doc.body, depth + 1, frameDepth + 1);
            return;
          }
          const ir = el.getBoundingClientRect();
          if (ir.width >= 40 && ir.height >= 40) {
            hasCrossOriginIframes = true;
          }
          pushLine(indent + '<cross-origin-iframe' + (src ? ' ' + JSON.stringify(src) : '') + '>');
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

        if (!cfg.interactiveOnly) {
          if (HEADING_TAGS.has(tag)) {
            const txt = clean(el.innerText || el.textContent || '', 160);
            if (txt && !pushLine(indent + tag.toLowerCase() + ' ' + JSON.stringify(txt))) return;
            const innerLinks = el.querySelectorAll('a[href], button');
            for (const il of innerLinks) {
              if (truncated) return;
              if (isVisible(il) && isInteractive(il)) {
                refSeq++;
                const ref = 'e' + refSeq;
                store.set(ref, il);
                pushLine(indent + '  ' + formatInteractive(il, ref));
              }
            }
            return;
          }

          if (tag === 'IMG') {
            const alt = clean(el.getAttribute('alt') || '', 100);
            if (alt && hasOwnRect(el)) pushLine(indent + 'img ' + JSON.stringify(alt));
            return;
          }

          let nextDepth = depth;
          if (LANDMARK_TAGS.has(tag) || role === 'dialog' || role === 'alert' || role === 'navigation' || role === 'banner') {
            const label = clean(el.getAttribute('aria-label') || '', 60);
            const landmarkName = role || tag.toLowerCase();
            if (landmarkName !== 'section' || label) {
              if (!findNeedle && !pushLine(indent + '<' + landmarkName + (label ? ' ' + JSON.stringify(label) : '') + '>')) return;
              nextDepth = depth + 1;
            }
          }

          const direct = getDirectText(el);
          if (direct && direct.length >= 2) {
            if (!pushLine(('  '.repeat(Math.min(nextDepth, 5))) + direct)) return;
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

    if (root) {
      walk(root, 0, 0);
    }

    if (omittedFooter && !omittedSummary) {
      omittedSummary = 'Footer omitted (pass scope:"full" if needed)';
    }

    const header = [
      '# ' + clean(document.title || '(untitled)', 120) + ' — ' + compactPageUrl(location.href, 96),
      'viewport: ' + innerWidth + 'x' + innerHeight + ' | scroll: ' + Math.round(scrollY) + '/' + Math.max(0, document.documentElement.scrollHeight - innerHeight) + ' | refs: ' + (refSeq - cfg.startRefSeq) + (findNeedle ? ' | find: ' + JSON.stringify(cfg.find) : ''),
    ];
    if (omittedSummary) header.push('note: ' + omittedSummary);
    if (truncated) header.push('truncated: output reached maxChars=' + cfg.maxChars + ' (pass section/selector/find or raise maxChars)');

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
      refStart: cfg.startRefSeq + 1,
      refEnd: refSeq,
      refCount: refSeq - cfg.startRefSeq,
      truncated,
      hasCrossOriginIframes,
      scopedTo,
      omittedSummary,
      bodyLines: lines,
      text: header.join('\\n') + '\\n\\n' + (lines.length ? lines.join('\\n') : (findNeedle ? '(no matches for ' + JSON.stringify(cfg.find) + ')' : '')),
    };
  })()`;
}

/**
 * Resolves a ref ("e12"), CSS selector, or semantic label/text+role (piercing Shadow DOM & same-origin iframes),
 * scrolls it into view, and returns exact top-level viewport coordinates & composed occlusion check.
 */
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
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    section: target.section ?? null,
    label: target.label ?? null,
    text: target.text ?? null,
    role: target.role ?? null,
    forInput: Boolean(target.forInput),
    checkOcclusion: Boolean(target.checkOcclusion),
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}

    const isComposedDescendant = (ancestor, node) => {
      let cur = node;
      while (cur) {
        if (cur === ancestor) return true;
        if (cur.parentNode) cur = cur.parentNode;
        else if (cur.host) cur = cur.host;
        else cur = null;
      }
      return false;
    };

    const deepElementFromPoint = (doc, x, y) => {
      let el = doc.elementFromPoint(x, y);
      let guard = 0;
      while (el && el.shadowRoot && guard++ < 8) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      return el;
    };

    let el = null;
    if (cfg.ref) {
      const store = globalThis.__t3bRefs;
      el = store ? store.get(cfg.ref) : null;
      if (!el || !el.isConnected) {
        return { ok: false, reason: 'stale_ref', error: 'Ref ' + cfg.ref + ' is stale or not found. Take a fresh snapshot.' };
      }
    } else if (cfg.section) {
      el = resolveSectionElement(cfg.section);
      if (!el) {
        return { ok: false, reason: 'not_found', error: 'Section not found: ' + cfg.section };
      }
    } else if (cfg.selector) {
      try {
        el = findDeepSelector(cfg.selector);
      } catch (err) {
        return { ok: false, reason: 'invalid_selector', error: 'Invalid selector "' + cfg.selector + '": ' + (err?.message || err) };
      }
      if (!el) {
        return { ok: false, reason: 'not_found', error: 'Element not found for selector: ' + cfg.selector };
      }
    } else if (cfg.label || cfg.text || cfg.role) {
      el = findBySemanticTarget(cfg.label || cfg.text, cfg.role, cfg.forInput);
      if (!el) {
        return { ok: false, reason: 'not_found', error: 'No visible element matched ' + JSON.stringify({ label: cfg.label, text: cfg.text, role: cfg.role }) };
      }
    } else {
      return { ok: false, reason: 'invalid_target', error: 'Provide ref, selector, label/text, or x/y coordinates.' };
    }

    if (!cfg.section && !isActionableVisible(el)) {
      return { ok: false, reason: 'hidden', error: 'Target element is not visible.' };
    }

    try {
      let win = el.ownerDocument?.defaultView;
      const frames = [];
      while (win && win !== window && win.frameElement) {
        frames.unshift(win.frameElement);
        win = win.parent;
      }
      for (const f of frames) {
        f.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      }
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch {
      try { el.scrollIntoView(); } catch {}
    }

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

    let occludedBy = undefined;
    if (cfg.checkOcclusion) {
      const ownerDoc = el.ownerDocument || document;
      const topEl = deepElementFromPoint(ownerDoc, localX, localY);
      if (topEl && topEl !== el && !isComposedDescendant(el, topEl) && !isComposedDescendant(topEl, el)) {
        const desc = topEl.tagName.toLowerCase() +
          (topEl.id ? '#' + topEl.id : '') +
          (typeof topEl.className === 'string' && topEl.className.trim()
            ? '.' + topEl.className.trim().split(/\\s+/).slice(0, 2).join('.')
            : '');
        occludedBy = desc;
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
  })()`;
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
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    label: target.label ?? null,
    text: target.text ?? null,
    role: target.role ?? null,
    value: target.value,
    clear: target.clear !== false,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    let el = null;
    if (cfg.ref) {
      el = globalThis.__t3bRefs?.get(cfg.ref) ?? null;
      if (!el || !el.isConnected) return { ok: false, reason: 'stale_ref', error: 'Ref ' + cfg.ref + ' is stale. Take a fresh snapshot.' };
    } else if (cfg.selector) {
      try {
        el = findDeepSelector(cfg.selector);
      } catch (err) {
        return { ok: false, reason: 'invalid_selector', error: 'Invalid selector "' + cfg.selector + '": ' + (err?.message || err) };
      }
      if (!el) return { ok: false, reason: 'not_found', error: 'Element not found: ' + cfg.selector };
    } else if (cfg.label || cfg.text || cfg.role) {
      el = findBySemanticTarget(cfg.label || cfg.text, cfg.role, true);
      if (!el) return { ok: false, reason: 'not_found', error: 'Input not found for label/text: ' + (cfg.label || cfg.text) };
    } else {
      el = document.activeElement;
      if (!el) return { ok: false, reason: 'not_found', error: 'No target element specified and no activeElement.' };
    }

    if (!isActionableVisible(el)) {
      return { ok: false, reason: 'hidden', error: 'Target input is not visible.' };
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      return { ok: false, reason: 'disabled', error: 'Target input is disabled.' };
    }

    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.focus();

    if (el.isContentEditable) {
      const doc = el.ownerDocument || document;
      if (cfg.clear) {
        const sel = doc.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } else {
        const sel = doc.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      return { ok: true, tagName: el.tagName, needsInsertText: true, clearSelected: cfg.clear };
    }

    const win = el.ownerDocument?.defaultView || window;
    const proto = el.tagName === 'TEXTAREA'
      ? win.HTMLTextAreaElement.prototype
      : win.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    const nextVal = cfg.clear ? cfg.value : ((el.value ?? '') + cfg.value);
    if (setter) setter.call(el, nextVal);
    else el.value = nextVal;

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, tagName: el.tagName, needsInsertText: false };
  })()`;
}

export function buildSelectExpression(target: {
  ref?: string;
  selector?: string;
  label?: string;
  value: string;
}): string {
  const payload = JSON.stringify({
    ref: target.ref ?? null,
    selector: target.selector ?? null,
    label: target.label ?? null,
    value: target.value,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    let el = null;
    if (cfg.ref) {
      el = globalThis.__t3bRefs?.get(cfg.ref) ?? null;
      if (!el || !el.isConnected) return { ok: false, reason: 'stale_ref', error: 'Ref ' + cfg.ref + ' is stale. Take a fresh snapshot.' };
    } else if (cfg.selector) {
      try {
        el = findDeepSelector(cfg.selector);
      } catch (err) {
        return { ok: false, reason: 'invalid_selector', error: 'Invalid selector "' + cfg.selector + '": ' + (err?.message || err) };
      }
      if (!el) return { ok: false, reason: 'not_found', error: 'Select element not found: ' + cfg.selector };
    } else if (cfg.label) {
      el = findBySemanticTarget(cfg.label, 'select', true);
      if (!el) return { ok: false, reason: 'not_found', error: 'Select element not found for label: ' + cfg.label };
    } else {
      return { ok: false, reason: 'invalid_target', error: 'Select element target required.' };
    }
    if (el.tagName !== 'SELECT') return { ok: false, reason: 'not_select', error: 'Target is not a <select> element (' + el.tagName + ').' };
    if (!isActionableVisible(el)) return { ok: false, reason: 'hidden', error: 'Select element is not visible.' };
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, reason: 'disabled', error: 'Select element is disabled.' };

    const opts = Array.from(el.options);
    const wanted = cfg.value.trim().toLowerCase();
    const match =
      opts.find((o) => o.value === cfg.value) ||
      opts.find((o) => o.text.trim() === cfg.value) ||
      opts.find((o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted) ||
      opts.find((o) => o.text.trim().toLowerCase().includes(wanted));

    if (!match) {
      return {
        ok: false,
        reason: 'option_not_found',
        error: 'Option "' + cfg.value + '" not found. Available: ' + opts.slice(0, 12).map((o) => o.text.trim()).join(', '),
      };
    }

    el.value = match.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, selectedValue: match.value, selectedText: match.text.trim() };
  })()`;
}

/**
 * Smart scroll expression supporting:
 * 1. Scroll-into-view when a target (ref/selector/label/text) is given without direction/delta
 * 2. Targeted inner-container scrolling when a target + direction/delta is given
 * 3. Automatic detection of open modal or primary nested overflow:auto/scroll container when
 *    document.scrollingElement isn't scrollable (Gmail, Notion, Slack, LinkedIn modals, etc.)
 * Returns honest scroll position, percentage, and top/bottom/left/right edge indicator.
 */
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
  const payload = JSON.stringify({
    ref: opts.ref ?? null,
    selector: opts.selector ?? null,
    label: opts.label ?? null,
    text: opts.text ?? null,
    role: opts.role ?? null,
    direction: opts.direction ?? null,
    deltaX: typeof opts.deltaX === 'number' ? opts.deltaX : null,
    deltaY: typeof opts.deltaY === 'number' ? opts.deltaY : null,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}

    const hasExplicitDelta = cfg.direction !== null || cfg.deltaX !== null || cfg.deltaY !== null;
    const isHorizontal =
      cfg.direction === 'left' ||
      cfg.direction === 'right' ||
      (cfg.deltaX !== null && cfg.deltaX !== 0 && (cfg.deltaY === null || cfg.deltaY === 0));

    const htmlEl = document.documentElement;
    const htmlStyle = getComputedStyle(htmlEl);
    const bodyStyle = document.body ? getComputedStyle(document.body) : null;
    const htmlOv = isHorizontal ? htmlStyle.overflowX : htmlStyle.overflowY;
    const bodyOv = bodyStyle ? (isHorizontal ? bodyStyle.overflowX : bodyStyle.overflowY) : 'visible';
    // Per CSS Overflow spec, the viewport propagates overflow from <html> unless it is 'visible', else <body>.
    const viewportOv = htmlOv !== 'visible' ? htmlOv : bodyOv;
    const docViewportLocked = viewportOv === 'hidden' || viewportOv === 'clip';
    // When <html> sets overflow != visible (e.g. html{overflow:hidden} body{overflow:auto;height:100%}),
    // <body> scrolls as a regular inner element rather than the window viewport.
    const bodyIsInnerElement = htmlOv !== 'visible';

    const describeEl = (el) => {
      if (!el || el === document.documentElement || (el === document.scrollingElement && !docViewportLocked)) {
        return 'window';
      }
      if (el === document.body && !bodyIsInnerElement) return 'window';
      const tag = el.tagName.toLowerCase();
      if (el.id) return tag + '#' + el.id.slice(0, 32);
      if (typeof el.className === 'string' && el.className.trim()) {
        const cls = el.className.trim().split(/\\s+/).slice(0, 2).join('.');
        if (cls) return tag + '.' + cls.slice(0, 36);
      }
      return tag;
    };

    const canScrollEl = (el, horiz) => {
      if (!el || el.nodeType !== 1) return false;
      const win = el.ownerDocument?.defaultView || window;
      const st = win.getComputedStyle(el);
      if (!st) return false;
      const ov = horiz ? st.overflowX : st.overflowY;
      const isDocViewport =
        el === document.documentElement ||
        (el === document.scrollingElement && !bodyIsInnerElement) ||
        (el === document.body && !bodyIsInnerElement);
      if (!isDocViewport && ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') return false;
      if (isDocViewport && (ov === 'hidden' || ov === 'clip')) return false;
      const range = horiz ? (el.scrollWidth - el.clientWidth) : (el.scrollHeight - el.clientHeight);
      return range > 4;
    };

    const findBestInnerScroller = (root, horiz) => {
      let best = null;
      let bestArea = 0;
      const stack = [root];
      let guard = 0;
      while (stack.length && guard++ < 8000) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (!isVisible(el)) continue;
        const win = el.ownerDocument?.defaultView || window;
        const st = win.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const visW = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
        const visH = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));

        // Prune clipped subtrees smaller than 150x100 so 20k-node apps don't blow the node guard
        if (
          el !== root &&
          st &&
          st.display !== 'contents' &&
          st.overflow !== 'visible' &&
          st.overflowX !== 'visible' &&
          st.overflowY !== 'visible' &&
          (visW < 150 || visH < 100)
        ) {
          continue;
        }

        const allowBody = bodyIsInnerElement && el === document.body;
        if ((el !== document.documentElement && (el !== document.body || allowBody)) && canScrollEl(el, horiz)) {
          if (visW >= 150 && visH >= 100) {
            const area = visW * visH;
            if (area > bestArea) {
              bestArea = area;
              best = el;
            }
          }
        }
        if (el.shadowRoot) {
          for (const c of el.shadowRoot.children) stack.push(c);
        }
        for (const c of el.children) stack.push(c);
      }
      return best;
    };

    // Resolve explicit target if provided
    let targetEl = null;
    const hasTarget = Boolean(cfg.ref || cfg.selector || cfg.label || cfg.text || cfg.role);
    if (hasTarget) {
      if (cfg.ref) {
        targetEl = globalThis.__t3bRefs?.get(cfg.ref) ?? null;
        if (!targetEl || !targetEl.isConnected) {
          return { ok: false, reason: 'stale_ref', error: 'Ref ' + cfg.ref + ' is stale or not found.' };
        }
      } else if (cfg.selector) {
        targetEl = resolveSectionElement(cfg.selector);
        if (!targetEl) {
          try {
            targetEl = findDeepSelector(cfg.selector);
          } catch (err) {
            return { ok: false, reason: 'invalid_selector', error: 'Invalid selector "' + cfg.selector + '": ' + (err?.message || err) };
          }
        }
        if (!targetEl) return { ok: false, reason: 'not_found', error: 'Element not found: ' + cfg.selector };
      } else {
        targetEl = resolveSectionElement(cfg.label || cfg.text) || findBySemanticTarget(cfg.label || cfg.text, cfg.role, false);
        if (!targetEl) return { ok: false, reason: 'not_found', error: 'No visible element matched ' + (cfg.label || cfg.text) };
      }

      // If no direction/delta was given, simply scroll the element into view!
      if (!hasExplicitDelta) {
        try {
          targetEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch {
          try { targetEl.scrollIntoView(); } catch {}
        }
        return {
          ok: true,
          mode: 'intoView',
          target: describeEl(targetEl),
          dx: 0,
          dy: 0,
          scrollPos: Math.round(scrollY),
          maxScroll: Math.max(0, document.documentElement.scrollHeight - innerHeight),
          pct: 0,
          atEdge: null,
        };
      }
    }

    // Choose the scroll container
    let scroller = null;
    if (targetEl) {
      let cur = targetEl;
      while (cur && cur !== document.documentElement && (cur !== document.body || bodyIsInnerElement)) {
        if (canScrollEl(cur, isHorizontal)) {
          scroller = cur;
          break;
        }
        cur = cur.parentElement || cur.getRootNode?.()?.host || null;
      }
      if (!scroller) scroller = document.scrollingElement || document.documentElement;
    } else {
      // 1. Prefer a true modal dialog (:modal or aria-modal="true"), or any dialog only when viewport scrolling is locked
      const dialogs = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]')).filter(isVisible);
      for (let i = dialogs.length - 1; i >= 0; i--) {
        const dlg = dialogs[i];
        let isNativeModal = false;
        try { isNativeModal = dlg.matches(':modal'); } catch {}
        const isModalDialog = isNativeModal || dlg.getAttribute('aria-modal') === 'true' || docViewportLocked;
        if (!isModalDialog) continue;
        const dlgScroller = canScrollEl(dlg, isHorizontal) ? dlg : findBestInnerScroller(dlg, isHorizontal);
        if (dlgScroller) {
          scroller = dlgScroller;
          break;
        }
      }
      // 2. Otherwise use document scrollingElement if the viewport is genuinely scrollable on this axis
      if (!scroller && !docViewportLocked) {
        const docEl = document.scrollingElement || document.documentElement;
        if (canScrollEl(docEl, isHorizontal)) {
          scroller = docEl;
        }
      }
      // 3. Fallback: auto-detect the largest visible inner scrollable container (including <body> when html has overflow!=visible)
      if (!scroller) {
        scroller = findBestInnerScroller(document.body || document.documentElement, isHorizontal) ||
          document.scrollingElement ||
          document.documentElement;
      }
    }

    const isWindow = scroller === document.scrollingElement && !docViewportLocked && !(scroller === document.body && bodyIsInnerElement);
    const beforeX = isWindow ? scrollX : scroller.scrollLeft;
    const beforeY = isWindow ? scrollY : scroller.scrollTop;

    const dx = cfg.deltaX ?? (cfg.direction === 'left' ? -450 : cfg.direction === 'right' ? 450 : 0);
    const dy = cfg.deltaY ?? (cfg.direction === 'up' ? -600 : cfg.direction === 'down' || !isHorizontal ? 600 : 0);

    if (cfg.direction === 'top') {
      if (isWindow) window.scrollTo({ top: 0, behavior: 'instant' });
      else scroller.scrollTop = 0;
    } else if (cfg.direction === 'bottom') {
      if (isWindow) window.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
      else scroller.scrollTop = scroller.scrollHeight;
    } else {
      if (isWindow) window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      else scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }

    const afterX = Math.round(isWindow ? scrollX : scroller.scrollLeft);
    const afterY = Math.round(isWindow ? scrollY : scroller.scrollTop);
    const maxX = Math.max(0, Math.round(scroller.scrollWidth - (isWindow ? innerWidth : scroller.clientWidth)));
    const maxY = Math.max(0, Math.round(scroller.scrollHeight - (isWindow ? innerHeight : scroller.clientHeight)));

    const pos = isHorizontal ? afterX : afterY;
    const max = isHorizontal ? maxX : maxY;
    const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((pos / max) * 100))) : 100;
    let atEdge = null;
    if (isHorizontal) {
      if (max === 0 || pos <= 1) atEdge = 'left';
      else if (pos >= max - 2) atEdge = 'right';
    } else {
      if (max === 0 || pos <= 1) atEdge = 'top';
      else if (pos >= max - 2) atEdge = 'bottom';
    }

    return {
      ok: true,
      mode: 'container',
      target: describeEl(scroller),
      dx: Math.round(afterX - beforeX),
      dy: Math.round(afterY - beforeY),
      scrollPos: pos,
      maxScroll: max,
      pct,
      atEdge,
    };
  })()`;
}

/**
 * Clean readable text extractor that strips <nav>, <footer>, <aside>, <select> option dumps,
 * and hidden elements (unless explicitly targeted via selector/section). Supports chunk pagination via `offset`.
 */
export function buildExtractTextExpression(opts: {
  selector?: string;
  section?: string;
  find?: string;
  offset?: number;
  maxChars?: number;
}): string {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const maxChars = Math.max(200, Math.min(opts.maxChars ?? 12000, 100000));
  const scanCap = opts.find ? 400_000 : Math.min(Math.max(offset + maxChars + 4000, 120_000), 400_000);
  const payload = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    offset,
    maxChars,
    scanCap,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    let root = null;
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
    const chunks = [];
    let len = 0;
    let scanCapped = false;

    const walkText = (node) => {
      if (!node || scanCapped) return;
      if (node.nodeType === 3) {
        const t = node.textContent?.replace(/\\s+/g, ' ').trim();
        if (t) {
          if (len + t.length + 1 > cfg.scanCap) {
            chunks.push(t.slice(0, Math.max(0, cfg.scanCap - len)));
            scanCapped = true;
            return;
          }
          chunks.push(t);
          len += t.length + 1;
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      if (!isVisible(el)) return;
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (!explicitTarget && (STRIP_CHROME.has(el.tagName) || role === 'navigation' || role === 'contentinfo' || role === 'complementary')) {
        return;
      }
      if (el.tagName === 'SELECT') return;
      const isBlock = BLOCK_TAGS.has(el.tagName);
      if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== '\\n') chunks.push('\\n');
      for (const ch of el.childNodes) {
        if (scanCapped) break;
        walkText(ch);
      }
      if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== '\\n') chunks.push('\\n');
    };

    walkText(root);
    let body = chunks.join(' ').replace(/ ?\\n ?/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();

    if (cfg.find) {
      const needle = cfg.find.trim().toLowerCase();
      const paras = body.split(/\\n+/).filter((p) => p.toLowerCase().includes(needle));
      body = paras.length ? paras.join('\\n\\n') : '(no text matching ' + JSON.stringify(cfg.find) + ')';
    }

    const page = paginateText(body, cfg.offset, cfg.maxChars, scanCapped, cfg.scanCap, '\\n', Boolean(cfg.find));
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
      text: '# ' + clean(document.title || '(untitled)', 120) + ' — ' + compactPageUrl(location.href, 96) + '\\n\\n' + page.slice,
    };
  })()`;
}

/**
 * Converts a page or chosen section into clean, token-dense Markdown (headings, lists, code, links, tables).
 * Supports chunk pagination via `offset`.
 */
export function buildExtractMarkdownExpression(opts: {
  selector?: string;
  section?: string;
  offset?: number;
  maxChars?: number;
}): string {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const maxChars = Math.max(200, Math.min(opts.maxChars ?? 12000, 100000));
  const scanCap = Math.min(Math.max(offset + maxChars + 4000, 120_000), 400_000);
  const payload = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    offset,
    maxChars,
    scanCap,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    let root = null;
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
    const out = [];
    let len = 0;
    let scanCapped = false;

    const emit = (s) => {
      if (!s || scanCapped) return;
      if (len + s.length > cfg.scanCap) {
        out.push(s.slice(0, Math.max(0, cfg.scanCap - len)));
        scanCapped = true;
        return;
      }
      out.push(s);
      len += s.length;
    };

    const inlineText = (node) => {
      if (!node) return '';
      if (node.nodeType === 3) return (node.textContent || '').replace(/\\s+/g, ' ');
      if (node.nodeType !== 1) return '';
      const el = node;
      if (!isVisible(el)) return '';
      if (el.tagName === 'CODE' && el.parentElement?.tagName !== 'PRE') {
        const t = (el.textContent || '').trim();
        return t ? '\`' + t + '\`' : '';
      }
      if (el.tagName === 'A') {
        const label = clean(el.innerText || el.textContent || '', 90);
        const href = el.getAttribute('href');
        if (!label) return '';
        if (href && !href.startsWith('javascript:') && href !== '#') {
          return '[' + label + '](' + compactHref(href, 64) + ')';
        }
        return label;
      }
      let buf = '';
      for (const c of el.childNodes) buf += inlineText(c);
      return buf;
    };

    const renderTable = (table) => {
      const rows = Array.from(table.querySelectorAll('tr')).filter(isVisible).slice(0, 25);
      if (!rows.length) return;
      const matrix = rows.map((tr) =>
        Array.from(tr.children)
          .filter((td) => td.tagName === 'TD' || td.tagName === 'TH')
          .map((td) => clean(td.innerText || '', 60).replace(/\\|/g, '/')),
      ).filter((r) => r.length > 0);
      if (!matrix.length) return;
      const cols = Math.max(...matrix.map((r) => r.length));
      const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] || '');
      emit('\\n| ' + pad(matrix[0]).join(' | ') + ' |\\n');
      emit('| ' + Array(cols).fill('---').join(' | ') + ' |\\n');
      for (const r of matrix.slice(1)) {
        emit('| ' + pad(r).join(' | ') + ' |\\n');
      }
      const totalRows = table.querySelectorAll('tr').length;
      if (totalRows > 25) emit('… (+' + (totalRows - 25) + ' more rows)\\n');
      emit('\\n');
    };

    const walkMd = (node) => {
      if (!node || scanCapped) return;
      if (node.nodeType !== 1) return;
      const el = node;
      if (!isVisible(el)) return;
      const tag = el.tagName;
      const role = (el.getAttribute('role') || '').toLowerCase();
      if (!explicitTarget && (STRIP.has(tag) || role === 'navigation' || role === 'contentinfo')) return;
      if (tag === 'SELECT') return;

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = clean(el.innerText || '', 160);
        if (txt) emit('\\n' + '#'.repeat(level) + ' ' + txt + '\\n\\n');
        return;
      }
      if (tag === 'PRE') {
        const code = (el.innerText || '').trim().slice(0, 2000);
        if (code) emit('\\n\`\`\`\\n' + code + '\\n\`\`\`\\n\\n');
        return;
      }
      if (tag === 'TABLE') {
        renderTable(el);
        return;
      }
      if (tag === 'LI') {
        const txt = clean(inlineText(el), 260);
        if (txt) emit('- ' + txt + '\\n');
        return;
      }
      if (tag === 'P' || tag === 'BLOCKQUOTE') {
        const txt = clean(inlineText(el), 600);
        if (txt) emit((tag === 'BLOCKQUOTE' ? '> ' : '') + txt + '\\n\\n');
        return;
      }
      // Leaf container with direct text and no block children
      const hasBlockChild = Array.from(el.children).some((c) =>
        /^(DIV|SECTION|ARTICLE|MAIN|UL|OL|LI|TABLE|P|PRE|BLOCKQUOTE|H[1-6]|FORM)$/.test(c.tagName),
      );
      if (!hasBlockChild) {
        const txt = clean(inlineText(el), 400);
        if (txt && txt.length >= 2) emit(txt + '\\n');
        return;
      }
      for (const c of el.children) {
        if (scanCapped) break;
        walkMd(c);
      }
    };

    walkMd(root);
    const body = out.join('').replace(/\\n{3,}/g, '\\n\\n').trim();
    const page = paginateText(body, cfg.offset, cfg.maxChars, scanCapped, cfg.scanCap, '\\n', false);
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
      text: '# ' + clean(document.title || '(untitled)', 120) + ' — ' + compactPageUrl(location.href, 96) + '\\n\\n' + page.slice,
    };
  })()`;
}

/**
 * Extracts clean stripped semantic HTML (or raw HTML if rawHtml: true) for a chosen section or selector.
 * Supports chunk pagination via `offset` and masks sensitive input values.
 */
export function buildCleanHtmlExpression(opts: {
  selector?: string;
  section?: string;
  rawHtml?: boolean;
  offset?: number;
  maxChars?: number;
}): string {
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const maxChars = Math.max(200, Math.min(opts.maxChars ?? 12000, 100000));
  const payload = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    rawHtml: Boolean(opts.rawHtml),
    offset,
    maxChars,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    let root = null;
    if (cfg.section) {
      root = resolveSectionElement(cfg.section);
      if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
    } else if (cfg.selector) {
      root = findDeepSelector(cfg.selector);
      if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
    } else {
      root = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
    }

    const maskSensitiveInClone = (node) => {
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
      const page = paginateText(raw, cfg.offset, cfg.maxChars, false, raw.length, '>', false);
      return {
        ok: true,
        truncated: page.hasMore,
        totalChars: page.totalChars,
        offset: page.offset,
        nextOffset: page.nextOffset,
        hasMore: page.hasMore,
        text: page.slice,
      };
    }

    const KEEP_ATTRS = new Set(['id', 'name', 'href', 'src', 'alt', 'title', 'type', 'value', 'placeholder', 'role', 'aria-label', 'colspan', 'rowspan', 'checked', 'disabled']);
    const clone = root.cloneNode(true);
    const cleanAttrs = (el) => {
      if (!el || el.nodeType !== 1 || !el.attributes) return;
      const sensitive = isSensitiveInput(el);
      const sensitiveMeta = isSensitiveMeta(el);
      if (sensitive && el.tagName === 'TEXTAREA' && (el.textContent || el.value)) {
        el.textContent = '••••';
      }
      for (const attr of Array.from(el.attributes)) {
        if (!KEEP_ATTRS.has(attr.name)) el.removeAttribute(attr.name);
        else if (attr.name === 'href') el.setAttribute('href', compactHref(attr.value, 64));
        else if (attr.name === 'value' && sensitive && attr.value) el.setAttribute('value', '••••');
        else if (attr.name === 'content' && sensitiveMeta && attr.value) el.setAttribute('content', '••••');
      }
    };
    const prune = (node) => {
      cleanAttrs(node);
      for (const ch of Array.from(node.childNodes)) {
        if (ch.nodeType === 8) {
          ch.remove();
          continue;
        }
        if (ch.nodeType === 1) {
          const el = ch;
          if (SKIP_TAGS.has(el.tagName) || el.hidden || el.getAttribute('aria-hidden') === 'true') {
            el.remove();
            continue;
          }
          prune(el);
        }
      }
    };
    prune(clone);
    const cleaned = (clone.outerHTML || '').replace(/>\\s+</g, '><').replace(/\\s{2,}/g, ' ').trim();
    const page = paginateText(cleaned, cfg.offset, cfg.maxChars, false, cleaned.length, '>', false);
    return {
      ok: true,
      truncated: page.hasMore,
      totalChars: page.totalChars,
      offset: page.offset,
      nextOffset: page.nextOffset,
      hasMore: page.hasMore,
      text: page.slice,
    };
  })()`;
}

/**
 * Structured JSON DOM extractor (`view mode:"extract"`).
 * Supports flat field maps (`{ title: "h1", link: "a@href" }`), array shorthands (`{ tags: [".tag"] }`),
 * and repeated list descriptors (`{ rows: { selector: "tbody tr", limit: 25, fields: { name: "td:nth-child(1)" } } }`).
 */
export function buildExtractStructuredExpression(opts: {
  schema: Record<string, unknown>;
  selector?: string;
  section?: string;
  limit?: number;
  maxChars?: number;
}): string {
  const payload = JSON.stringify({
    schema: opts.schema,
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    defaultLimit: Math.max(1, Math.min(opts.limit ?? 50, 200)),
    maxChars: Math.max(500, Math.min(opts.maxChars ?? 8000, 100000)),
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    if (
      cfg.schema &&
      typeof cfg.schema === 'object' &&
      !Array.isArray(cfg.schema) &&
      typeof cfg.schema.type === 'string' &&
      cfg.schema.properties &&
      typeof cfg.schema.properties === 'object'
    ) {
      return {
        ok: false,
        error: 'extract schema must be a CSS selector map like { title: "h1", rows: { selector: "tbody tr", fields: { name: "td:nth-child(1)" } } }, not a JSON Schema { type, properties }.',
      };
    }

    let root = null;
    if (cfg.section) {
      root = resolveSectionElement(cfg.section);
      if (!root) return { ok: false, error: 'Section not found: ' + cfg.section };
    } else if (cfg.selector) {
      try {
        root = findDeepSelector(cfg.selector);
      } catch (err) {
        return { ok: false, error: 'Invalid selector "' + cfg.selector + '": ' + (err?.message || err) };
      }
      if (!root) return { ok: false, error: 'Selector not found: ' + cfg.selector };
    } else {
      root = document.querySelector('main, [role="main"]') || document.body || document.documentElement;
    }

    const errors = [];
    const parseSelectorSpec = (spec) => {
      const s = String(spec || '').trim();
      const atIdx = s.lastIndexOf('@');
      if (atIdx >= 0 && !s.slice(atIdx).includes(']') && !s.slice(atIdx).includes(' ')) {
        return { sel: s.slice(0, atIdx).trim(), attr: s.slice(atIdx + 1).trim() };
      }
      return { sel: s, attr: null };
    };

    const readValue = (el, attr) => {
      if (!el) return null;
      if (attr) {
        const low = attr.toLowerCase();
        if (low === 'content' && isSensitiveMeta(el)) {
          const raw = el.getAttribute('content');
          return raw ? '••••' : null;
        }
        if (low === 'text') {
          if (isSensitiveInput(el)) return (el.value || el.textContent) ? '••••' : '';
          return clean(el.innerText || el.textContent || '', 300) || null;
        }
        if (low === 'value') {
          if (isSensitiveInput(el)) return (el.value || el.getAttribute('value') || el.textContent) ? '••••' : '';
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
        if (isSensitiveInput(el)) return (el.value || el.textContent) ? '••••' : '';
        return clean(el.value ?? '', 300);
      }
      return clean(el.innerText || el.textContent || '', 300) || null;
    };

    const queryOneScoped = (base, sel, fieldPath) => {
      if (!sel || sel === ':scope' || sel === '.') return base;
      try {
        const direct = base.querySelector(sel);
        if (direct) return direct;
      } catch {
        if (errors.length < 10) errors.push(fieldPath + ': invalid selector "' + sel + '"');
        return null;
      }
      const stack = [base];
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

    const queryManyScoped = (base, sel, limit, fieldPath) => {
      if (!sel || sel === ':scope' || sel === '.') return [base];
      const results = [];
      try {
        for (const el of base.querySelectorAll(sel)) {
          results.push(el);
          if (results.length >= limit) return results;
        }
      } catch {
        if (errors.length < 10) errors.push(fieldPath + ': invalid selector "' + sel + '"');
        return [];
      }
      if (results.length > 0) return results;
      const stack = [base];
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

    const evalNode = (base, spec, fieldPath, depth = 0) => {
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
          return queryManyScoped(base, sel, cfg.defaultLimit, fieldPath)
            .map((el) => readValue(el, attr))
            .filter((v) => v !== null && v !== '');
        }
        return [];
      }
      if (typeof spec === 'object') {
        if (typeof spec.selector === 'string' && spec.fields && typeof spec.fields === 'object') {
          const lim = Math.max(1, Math.min(Number(spec.limit) || cfg.defaultLimit, 200));
          const items = queryManyScoped(base, spec.selector, lim, fieldPath);
          if (spec.all === false) {
            const first = items[0];
            if (!first) return null;
            const obj = {};
            for (const [k, v] of Object.entries(spec.fields)) obj[k] = evalNode(first, v, fieldPath + '.' + k, depth + 1);
            return obj;
          }
          const rows = [];
          for (const item of items) {
            const obj = {};
            let hasAny = false;
            for (const [k, v] of Object.entries(spec.fields)) {
              const val = evalNode(item, v, fieldPath + '.' + k, depth + 1);
              obj[k] = val;
              if (val !== null && val !== '' && !(Array.isArray(val) && val.length === 0)) hasAny = true;
            }
            if (hasAny) rows.push(obj);
          }
          return rows;
        }
        const out = {};
        for (const [k, v] of Object.entries(spec)) {
          out[k] = evalNode(base, v, fieldPath ? fieldPath + '.' + k : k, depth + 1);
        }
        return out;
      }
      return null;
    };

    let extracted = evalNode(root, cfg.schema, '', 0);
    if (errors.length > 0 && extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
      extracted._errors = errors;
    }

    let json = JSON.stringify(extracted);
    let truncated = false;
    if (json.length > cfg.maxChars) {
      truncated = true;
      const trimmedCounts = {};
      const shrink = () => {
        if (Array.isArray(extracted) && extracted.length > 1) {
          extracted.pop();
          trimmedCounts.items = (trimmedCounts.items || 0) + 1;
          return true;
        }
        if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
          let largestKey = null;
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
      while (json.length > cfg.maxChars && guard++ < 500 && shrink()) {
        if (extracted && typeof extracted === 'object' && !Array.isArray(extracted)) {
          extracted._truncated = trimmedCounts;
        }
        json = JSON.stringify(extracted);
      }
      if (json.length > cfg.maxChars) {
        if (Array.isArray(extracted)) {
          extracted = { items: extracted.slice(0, 1), _truncated: trimmedCounts };
          json = JSON.stringify(extracted);
        }
        if (json.length > cfg.maxChars) {
          json = JSON.stringify({ _truncated: true, maxChars: cfg.maxChars, preview: json.slice(0, Math.max(100, cfg.maxChars - 80)) });
        }
      }
    }

    return {
      ok: true,
      data: extracted,
      truncated,
      text: json,
    };
  })()`;
}

/**
 * Paints temporary high-contrast Set-of-Marks `[e1]`, `[e2]` tags onto visible refs for vision screenshots.
 * Uses a closed Shadow Root (immune to page CSS) + Top-Layer popover (`popover="manual"`) on viewport shots
 * so labels render cleanly above `<dialog>.showModal()`, and scales label typography inversely with capture scale.
 */
export function buildAnnotateOverlayExpression(opts?: {
  fullPage?: boolean;
  scale?: number;
  maxLabels?: number;
  clip?: { x: number; y: number; width: number; height: number };
}): string {
  const payload = JSON.stringify({
    fullPage: Boolean(opts?.fullPage),
    scale: Math.max(0.25, Math.min(opts?.scale ?? 1, 2)),
    maxLabels: Math.max(1, Math.min(opts?.maxLabels ?? 60, 120)),
    clip: opts?.clip ?? null,
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    const existing = document.getElementById('__t3b_som_overlay');
    if (existing) existing.remove();

    const store = globalThis.__t3bRefs;
    if (!store || store.size === 0) return { count: 0, legend: [] };

    const useDocCoords = Boolean(cfg.fullPage || cfg.clip);
    const host = document.createElement('div');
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
        ? 'position:absolute;top:0;left:0;width:' + Math.max(document.documentElement.scrollWidth, innerWidth) + 'px;height:' + Math.max(document.documentElement.scrollHeight, innerHeight) + 'px;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:visible;'
        : 'position:fixed;inset:0;margin:0;padding:0;border:0;background:transparent;pointer-events:none;z-index:2147483647;overflow:hidden;';
    }

    const fontSize = Math.min(24, Math.max(10, Math.ceil(11 / cfg.scale)));
    const lineH = Math.ceil(fontSize * 1.35);
    const padX = Math.max(4, Math.ceil(4 / cfg.scale));
    const borderW = Math.max(1.5, Math.min(3, 1.5 / cfg.scale));

    const shadow = host.attachShadow ? host.attachShadow({ mode: 'closed' }) : host;
    const styleEl = document.createElement('style');
    styleEl.textContent =
      '*{box-sizing:border-box;pointer-events:none;}' +
      '.b{position:absolute;border:' + borderW + 'px solid #2563eb;border-radius:3px;background:rgba(37,99,235,0.06);}' +
      '.t{position:absolute;left:-1px;background:#111827;color:#fff;font:700 ' + fontSize + 'px/' + lineH + 'px ui-monospace,Consolas,monospace;padding:0 ' + padX + 'px;border-radius:3px;white-space:nowrap;box-shadow:0 1px 2px rgba(0,0,0,0.45);}';
    shadow.appendChild(styleEl);

    const placed = [];
    const legend = [];
    const sx = window.scrollX;
    const sy = window.scrollY;
    const minTop = cfg.clip ? cfg.clip.y + lineH + 2 : lineH + 2;

    for (const [ref, el] of store.entries()) {
      if (placed.length >= cfg.maxLabels) break;
      if (!el || !el.isConnected) continue;
      if (!isVisible(el)) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;

      let offX = 0;
      let offY = 0;
      let win = el.ownerDocument?.defaultView;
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

      if (cfg.clip) {
        if (
          docLeft + r.width < cfg.clip.x ||
          docLeft > cfg.clip.x + cfg.clip.width ||
          docTop + r.height < cfg.clip.y ||
          docTop > cfg.clip.y + cfg.clip.height
        ) continue;
      } else if (!cfg.fullPage) {
        if (vpLeft + r.width < 0 || vpLeft > innerWidth || vpTop + r.height < 0 || vpTop > innerHeight) continue;
      }

      const drawLeft = useDocCoords ? docLeft : vpLeft;
      const drawTop = useDocCoords ? docTop : vpTop;
      const tooClose = placed.some((p) => Math.abs(p.x - drawLeft) < 16 && Math.abs(p.y - drawTop) < 14);
      if (tooClose) continue;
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
      tag.style.top = drawTop > minTop ? '-' + (lineH + 2) + 'px' : '0px';
      box.appendChild(tag);
      shadow.appendChild(box);

      const role = (el.getAttribute('role') || el.tagName.toLowerCase()).toLowerCase();
      const nm = clean(getAccessibleName(el), 40);
      legend.push(ref + ':' + (role === 'a' ? 'link' : role) + (nm ? ' ' + JSON.stringify(nm) : ''));
    }

    (document.documentElement || document.body).appendChild(host);
    if (usedTopLayer) {
      try { host.showPopover(); } catch {}
    }
    return { count: placed.length, legend };
  })()`;
}

export function buildRemoveAnnotateOverlayExpression(): string {
  return `(() => { const el = document.getElementById('__t3b_som_overlay'); if (el) el.remove(); return true; })()`;
}

/**
 * Extracts all visible HTML tables (or ARIA grids) cleanly as Markdown tables.
 */
export function buildExtractTablesExpression(opts: {
  selector?: string;
  section?: string;
  limit?: number;
  maxChars?: number;
}): string {
  const payload = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    limit: Math.max(1, Math.min(opts.limit ?? 30, 200)),
    maxChars: Math.max(1000, Math.min(opts.maxChars ?? 12000, 100000)),
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    const root = cfg.section
      ? resolveSectionElement(cfg.section)
      : cfg.selector
        ? findDeepSelector(cfg.selector)
        : (document.querySelector('main, [role="main"]') || document.body);
    if (!root) return { ok: false, error: 'Target container not found' };

    const tables = root.tagName === 'TABLE'
      ? [root]
      : Array.from(root.querySelectorAll('table, [role="table"], [role="grid"]')).filter(isVisible);
    if (tables.length === 0) return { ok: true, text: '(no visible tables found)' };

    const parts = [];
    let budget = cfg.maxChars;
    tables.forEach((tbl, idx) => {
      if (budget <= 0) return;
      const allRows = tbl.tagName === 'TABLE'
        ? Array.from(tbl.querySelectorAll('tr')).filter(isVisible)
        : Array.from(tbl.querySelectorAll('[role="row"]')).filter(isVisible);
      if (!allRows.length) return;
      const slice = allRows.slice(0, cfg.limit);
      const matrix = slice.map((r) => {
        const cells = tbl.tagName === 'TABLE'
          ? Array.from(r.children).filter((c) => c.tagName === 'TH' || c.tagName === 'TD')
          : Array.from(r.querySelectorAll('[role="columnheader"], [role="rowheader"], [role="cell"], [role="gridcell"]'));
        return cells.map((c) => clean(c.innerText || '', 64).replace(/\\|/g, '/'));
      }).filter((r) => r.length > 0);
      if (!matrix.length) return;
      const cols = Math.max(...matrix.map((r) => r.length));
      const pad = (r) => Array.from({ length: cols }, (_, i) => r[i] || '');
      const caption = clean(tbl.querySelector('caption')?.innerText || tbl.getAttribute('aria-label') || '', 80);
      const lines = [
        '### Table ' + (idx + 1) + (caption ? ': ' + caption : '') + ' (' + allRows.length + ' rows x ' + cols + ' cols)',
        '| ' + pad(matrix[0]).join(' | ') + ' |',
        '| ' + Array(cols).fill('---').join(' | ') + ' |',
        ...matrix.slice(1).map((r) => '| ' + pad(r).join(' | ') + ' |'),
      ];
      if (allRows.length > cfg.limit) lines.push('… (+' + (allRows.length - cfg.limit) + ' more rows; raise limit)');
      const block = lines.join('\\n');
      parts.push(block.slice(0, budget));
      budget -= block.length + 2;
    });

    return { ok: true, text: parts.join('\\n\\n') || '(no table data)' };
  })()`;
}

/**
 * Extracts unique visible page links cleanly (`[label](clean-url)`), with optional keyword filter.
 */
export function buildExtractLinksExpression(opts: {
  selector?: string;
  section?: string;
  find?: string;
  limit?: number;
}): string {
  const payload = JSON.stringify({
    selector: opts.selector ?? null,
    section: opts.section ?? null,
    find: opts.find ?? null,
    limit: Math.max(1, Math.min(opts.limit ?? 60, 200)),
  });

  return `(() => {
    const cfg = ${payload};
    ${SHARED_DOM_HELPERS}
    const root = cfg.section
      ? resolveSectionElement(cfg.section)
      : cfg.selector
        ? findDeepSelector(cfg.selector)
        : (document.querySelector('main, [role="main"]') || document.body);
    if (!root) return { ok: false, error: 'Target container not found' };

    const needle = cfg.find ? cfg.find.trim().toLowerCase() : null;
    const seen = new Set();
    const out = [];
    for (const a of root.querySelectorAll('a[href]')) {
      if (out.length >= cfg.limit) break;
      if (!isVisible(a)) continue;
      const href = a.getAttribute('href');
      if (!href || href.startsWith('javascript:') || href === '#') continue;
      const cleanUrl = compactHref(href, 80);
      const label = clean(getAccessibleName(a) || a.innerText || '', 80);
      const key = cleanUrl + '|' + label;
      if (seen.has(key)) continue;
      if (needle && !label.toLowerCase().includes(needle) && !cleanUrl.toLowerCase().includes(needle)) continue;
      seen.add(key);
      out.push((label ? '[' + label + ']' : '[link]') + '(' + cleanUrl + ')');
    }
    return {
      ok: true,
      text: out.length ? out.join('\\n') : '(no matching links)',
    };
  })()`;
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
