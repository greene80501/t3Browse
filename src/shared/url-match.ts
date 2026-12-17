import type { ChromeTabInfo } from './protocol.js';

export interface TabMatchResult {
  tab: ChromeTabInfo;
  score: number;
  reason: string;
}

function normalizeUrlParts(input: string): {
  raw: string;
  noHash: string;
  hostPath: string;
  host: string;
  pathname: string;
  search: string;
} {
  const trimmed = input.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withScheme);
    const host = u.host.toLowerCase().replace(/^www\./, '');
    const pathname = u.pathname.replace(/\/+$/, '') || '/';
    const search = u.search;
    const hostPath = `${host}${pathname === '/' ? '' : pathname}${search}`;
    const noHash = `${u.protocol}//${host}${pathname === '/' ? '' : pathname}${search}`;
    return { raw: trimmed.toLowerCase(), noHash: noHash.toLowerCase(), hostPath: hostPath.toLowerCase(), host, pathname: pathname.toLowerCase(), search: search.toLowerCase() };
  } catch {
    const lower = trimmed.toLowerCase().replace(/\/+$/, '');
    return { raw: lower, noHash: lower, hostPath: lower, host: lower, pathname: '', search: '' };
  }
}

export function isRestrictedChromeUrl(url: string): boolean {
  const lower = (url || '').toLowerCase();
  return (
    lower.startsWith('chrome://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('chrome-search://') ||
    lower.startsWith('https://chromewebstore.google.com/') ||
    lower.startsWith('https://chrome.google.com/webstore/')
  );
}

/**
 * Finds the best existing Chrome tab matching a user's link, partial URL, title, or active flag.
 * Prioritizes exact URL matches -> ignore-hash/www matches -> path prefix -> host match -> title/substring.
 * Tie-breaks in favor of active tabs and non-owned user tabs.
 */
export function findBestMatchingTab(
  tabs: ChromeTabInfo[],
  criteria: { tabId?: number; url?: string; title?: string; active?: boolean },
): TabMatchResult | undefined {
  if (criteria.tabId !== undefined) {
    const exact = tabs.find((t) => t.tabId === criteria.tabId);
    if (exact) return { tab: exact, score: 1000, reason: 'exact tabId' };
    return undefined;
  }

  const urlArg = criteria.url?.trim();
  const wantsActive = criteria.active === true || urlArg?.toLowerCase() === 'active' || urlArg?.toLowerCase() === 'current';

  if (wantsActive && (!urlArg || urlArg.toLowerCase() === 'active' || urlArg.toLowerCase() === 'current') && !criteria.title) {
    // Prefer an active tab that isn't a restricted chrome:// page if possible
    const activeTabs = tabs.filter((t) => t.active);
    const usable = activeTabs.find((t) => !isRestrictedChromeUrl(t.url)) ?? activeTabs[0];
    if (usable) return { tab: usable, score: 900, reason: 'active tab' };
    return undefined;
  }

  let best: TabMatchResult | undefined;
  const queryUrl = urlArg && urlArg.toLowerCase() !== 'active' && urlArg.toLowerCase() !== 'current'
    ? normalizeUrlParts(urlArg)
    : undefined;
  const queryTitle = criteria.title?.trim().toLowerCase();

  for (const tab of tabs) {
    if (!tab.url && !tab.title) continue;
    let score = 0;
    let reason = '';

    if (queryUrl) {
      const tabUrl = normalizeUrlParts(tab.url);
      if (tab.url.trim().toLowerCase() === queryUrl.raw) {
        score = 500;
        reason = 'exact URL';
      } else if (tabUrl.hostPath === queryUrl.hostPath) {
        score = 450;
        reason = 'normalized URL match';
      } else if (
        tabUrl.host === queryUrl.host &&
        tabUrl.pathname === queryUrl.pathname &&
        queryUrl.pathname !== ''
      ) {
        score = 400;
        reason = 'same host and path';
      } else if (
        tabUrl.host === queryUrl.host &&
        queryUrl.pathname.length > 1 &&
        (tabUrl.pathname.startsWith(queryUrl.pathname + '/') || tabUrl.pathname.startsWith(queryUrl.pathname))
      ) {
        score = 340;
        reason = 'host and path prefix match';
      } else if (
        tabUrl.host === queryUrl.host &&
        tabUrl.pathname.length > 1 &&
        queryUrl.pathname.startsWith(tabUrl.pathname + '/')
      ) {
        score = 260;
        reason = 'same host parent path';
      } else if (
        tabUrl.host === queryUrl.host &&
        (queryUrl.pathname === '/' || queryUrl.pathname === '')
      ) {
        score = 240;
        reason = 'hostname match';
      } else if (tabUrl.hostPath.includes(queryUrl.raw) || tab.url.toLowerCase().includes(queryUrl.raw)) {
        score = 200;
        reason = 'URL substring match';
      } else if (tabUrl.host === queryUrl.host) {
        // Same domain, different specific path — only match loosely if nothing closer exists
        score = 120;
        reason = 'same domain';
      }
    }

    if (queryTitle) {
      const lowerTitle = (tab.title || '').toLowerCase();
      if (lowerTitle === queryTitle) {
        score += 320;
        reason = reason ? `${reason} + exact title` : 'exact title';
      } else if (lowerTitle.includes(queryTitle)) {
        score += 180;
        reason = reason ? `${reason} + title match` : 'title substring';
      } else if (queryUrl && score === 0) {
        continue;
      }
    }

    if (score === 0) continue;

    // Tie-breakers: prefer user's own tabs over agent-created tabs, and active tabs over background tabs
    if (tab.ownership === 'user' || tab.ownership === 'borrowed') score += 15;
    if (tab.active) score += 10;
    if (isRestrictedChromeUrl(tab.url)) score -= 50;

    if (!best || score > best.score) {
      best = { tab, score, reason };
    }
  }

  return best;
}

const TRACKING_PARAM_RE =
  /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|sca_esv|rlz|sxsrf|ved|ei|gs_lp|uact|oq|biw|bih|dpr|sclient|sourceid|ie|ref_src|ref_url|si|pp|feature|trk|trkInfo|lipi|licu)$/i;

/**
 * Strips noisy analytics/tracking query parameters and caps display length for token efficiency
 * in tab lists and snapshots, while keeping the human-meaningful parts of the URL intact.
 */
export function compactDisplayUrl(rawUrl: string, maxLen = 96): string {
  if (!rawUrl) return '';
  let out = rawUrl;
  try {
    const u = new URL(rawUrl);
    if (u.search) {
      const kept = new URLSearchParams();
      for (const [k, v] of u.searchParams.entries()) {
        if (!TRACKING_PARAM_RE.test(k)) {
          kept.append(k, v.length > 48 ? v.slice(0, 45) + '…' : v);
        }
      }
      const qs = kept.toString();
      out = `${u.origin}${u.pathname}${qs ? '?' + qs : ''}${u.hash && u.hash.length <= 36 ? u.hash : ''}`;
    }
  } catch {
    // keep rawUrl as-is
  }
  return out.length > maxLen ? out.slice(0, maxLen - 1) + '…' : out;
}

/**
 * Normalizes a URL for diff comparison so volatile hash fragments or playback/tracking params
 * (like YouTube's &t=1008s) don't falsely reset snapshot diff mode to a full snapshot.
 */
export function normalizeUrlForDiff(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (k === 't' || TRACKING_PARAM_RE.test(k)) continue;
      kept.append(k, v);
    }
    const qs = kept.toString();
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}${qs ? '?' + qs : ''}`;
  } catch {
    return rawUrl.split('#')[0] ?? rawUrl;
  }
}

export function normalizeNavigateUrl(url: string): string {
  const trimmed = url.trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || /^(about|data|file|javascript):/i.test(trimmed)) {
    return trimmed;
  }
  if (/^localhost(:\d+)?(\/|$)/i.test(trimmed) || /^127\.0\.0\.1(:\d+)?(\/|$)/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

/**
 * Normalizes a user-supplied domain or URL into a clean lowercase host rule (e.g. "chase.com", "mail.google.com").
 * Strips scheme, path, port, leading "*." or "www.". Returns null for invalid/restricted inputs.
 */
export function normalizeDomainPattern(input: string): string | null {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return null;
  let cleaned = raw.replace(/^\*\./, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(cleaned)) {
    cleaned = `https://${cleaned}`;
  }
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    if (!host || host.includes(' ') || !/^[a-z0-9.-]+$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

export function extractHostname(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase().replace(/\.+$/, '') || null;
  } catch {
    return null;
  }
}

export const PROTECTED_DOMAIN_PRESETS: readonly string[] = [
  '1password.com',
  'bitwarden.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'paypal.com',
  'venmo.com',
  'coinbase.com',
  'robinhood.com',
];

/**
 * Returns the matched protected domain rule if `url` belongs to that domain (exact host or subdomain), else null.
 */
export function matchProtectedDomain(url: string, protectedDomains: string[]): string | null {
  if (!url || !protectedDomains || protectedDomains.length === 0) return null;
  const host = extractHostname(url);
  if (!host) return null;
  for (const rule of protectedDomains) {
    const norm = normalizeDomainPattern(rule);
    if (!norm) continue;
    if (host === norm || host.endsWith('.' + norm)) {
      return norm;
    }
  }
  return null;
}
