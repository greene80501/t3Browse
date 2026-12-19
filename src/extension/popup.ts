interface TaskGroupItem {
  clientId?: string;
  task: string;
  groupId?: number;
  color?: string;
  collapsed?: boolean;
  tabIds: number[];
  keptIds?: number[];
}

interface BorrowedTabItem {
  tabId: number;
  title: string;
  url: string;
  attached: boolean;
}

interface ActiveTabItem {
  tabId: number;
  title: string;
  url: string;
  domain?: string | null;
  protectedRule?: string | null;
  attached: boolean;
  ownership: 'user' | 'owned' | 'borrowed';
}

interface LastActionItem {
  label: string;
  ms?: number;
  ts: number;
}

interface PopupStatus {
  debuggerRequests?: {
    tabId: number;
    operation: string;
    origin: string;
    id: string;
    approved: boolean;
    expiresAt: number;
  }[];
  connected: boolean;
  port: number | null;
  extensionVersion?: string;
  paused?: boolean;
  protectedDomains?: string[];
  lastAction?: LastActionItem | null;
  actionLog?: LastActionItem[];
  ownedTabIds: number[];
  ownedDetails?: { tabId: number; title?: string; failed: boolean }[];
  borrowedTabIds: number[];
  attachedTabIds: number[];
  taskGroups: TaskGroupItem[];
  borrowedDetails?: BorrowedTabItem[];
  activeTab?: ActiveTabItem | null;
}

const CHROME_COLOR_HEX: Record<string, string> = {
  grey: '#9ca3af',
  blue: '#60a5fa',
  red: '#f87171',
  yellow: '#facc15',
  green: '#34d399',
  pink: '#f472b6',
  purple: '#c084fc',
  cyan: '#22d3ee',
  orange: '#fb923c',
};

const statusPill = document.getElementById('statusPill')!;
const statusText = document.getElementById('statusText')!;
const statusDot = document.getElementById('statusDot')!;
const versionTag = document.getElementById('versionTag')!;
const ownedEl = document.getElementById('ownedCount')!;
const borrowedEl = document.getElementById('borrowedCount')!;
const attachedEl = document.getElementById('attachedCount')!;
const sessionCountEl = document.getElementById('sessionCount')!;
const sessionsBody = document.getElementById('sessionsBody')!;
const currentTabCard = document.getElementById('currentTabCard')!;
const currentTabTitle = document.getElementById('currentTabTitle')!;
const currentTabTag = document.getElementById('currentTabTag')!;
const currentTabIcon = document.getElementById('currentTabIcon')!;
const currentTabHost = document.getElementById('currentTabHost')!;
const protectCurrentBtn = document.getElementById('protectCurrentBtn') as HTMLButtonElement;
const protectCurrentLabel = document.getElementById('protectCurrentLabel')!;
const protectedCountEl = document.getElementById('protectedCount')!;
const protectedListEl = document.getElementById('protectedList')!;
const applyPresetsBtn = document.getElementById('applyPresetsBtn') as HTMLButtonElement;
const toggleAddDomainBtn = document.getElementById('toggleAddDomainBtn') as HTMLButtonElement;
const addDomainForm = document.getElementById('addDomainForm') as HTMLFormElement;
const domainInput = document.getElementById('domainInput') as HTMLInputElement;
const pauseBtn = document.getElementById('pauseBtn') as HTMLButtonElement;
const pauseIcon = document.getElementById('pauseIcon')!;
const pausedBanner = document.getElementById('pausedBanner')!;
const resumeBtn = document.getElementById('resumeBtn') as HTMLButtonElement;
const footerHint = document.getElementById('footerHint')!;
const activityToggleBtn = document.getElementById('activityToggleBtn') as HTMLButtonElement;
const activityDrawer = document.getElementById('activityDrawer')!;
const activityCountEl = document.getElementById('activityCount')!;
const activityListEl = document.getElementById('activityList')!;
const detachBtn = document.getElementById('detachBtn') as HTMLButtonElement;
const closeOwnedBtn = document.getElementById('closeOwnedBtn') as HTMLButtonElement;
const reconnectBtn = document.getElementById('reconnectBtn') as HTMLButtonElement;

let latestPaused = false;
let latestActiveDomain: string | null = null;
let latestActiveProtectedRule: string | null = null;
let activityDrawerOpen = false;

const ICON_X = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;
const ICON_UNLINK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71"/><path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71"/><line x1="8" y1="2" x2="8" y2="5"/><line x1="2" y1="8" x2="5" y2="8"/><line x1="16" y1="19" x2="16" y2="22"/><line x1="19" y1="16" x2="22" y2="16"/></svg>`;
const ICON_FOLD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/></svg>`;
const ICON_UNFOLD = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>`;
const ICON_LOCK = `<svg class="lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
const ICON_BOT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>`;

function formatAge(ts: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function renderProtectedDomains(domains: string[]): void {
  protectedCountEl.textContent = String(domains.length);
  if (domains.length === 0) {
    protectedListEl.innerHTML = `<span class="protect-empty">No blocked domains yet. Add presets or a domain.</span>`;
    return;
  }
  protectedListEl.innerHTML = domains
    .map(
      (d) =>
        `<span class="domain-chip">${ICON_LOCK}${escapeHtml(d)}<button type="button" data-remove-domain="${escapeHtml(d)}" title="Unprotect ${escapeHtml(d)}">${ICON_X}</button></span>`,
    )
    .join('');
}

function renderActivityLog(entries: LastActionItem[]): void {
  activityCountEl.textContent = String(entries.length);
  activityDrawer.style.display = activityDrawerOpen ? 'block' : 'none';
  activityToggleBtn.classList.toggle('open', activityDrawerOpen);
  if (entries.length === 0) {
    activityListEl.innerHTML = `<span class="protect-empty" style="padding:4px 6px">No agent actions recorded yet</span>`;
    return;
  }
  activityListEl.innerHTML = entries
    .map((entry) => {
      const msPart = typeof entry.ms === 'number' ? `${entry.ms}ms · ` : '';
      return `
        <div class="activity-row">
          <span class="activity-tick"></span>
          <span class="activity-label" title="${escapeHtml(entry.label)}">${escapeHtml(entry.label)}</span>
          <span class="activity-meta">${escapeHtml(msPart + formatAge(entry.ts))}</span>
        </div>
      `;
    })
    .join('');
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function shortHost(url: string): string {
  try {
    const u = new URL(url);
    return u.host + (u.pathname !== '/' ? u.pathname.slice(0, 28) : '');
  } catch {
    return url.slice(0, 32);
  }
}

function hostOnly(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function monogramFor(title: string, url: string): string {
  const host = hostOnly(url);
  const source = host || title || '?';
  const ch = source.replace(/[^\p{L}\p{N}]/gu, '').charAt(0);
  return ch ? ch.toUpperCase() : '·';
}

function renderSessions(status: PopupStatus): void {
  const groups = status.taskGroups ?? [];
  const borrowed = status.borrowedDetails ?? [];
  const totalSessions = groups.length + borrowed.length;
  sessionCountEl.textContent = String(totalSessions);

  if (totalSessions === 0) {
    sessionsBody.innerHTML = `
      <div class="empty">
        <span class="empty-icon">${ICON_BOT}</span>
        <div class="empty-title">No active agent sessions</div>
        <div class="empty-sub">Ready for T3 Code &amp; MCP agents<br/>Claude · Codex · OpenCode · Antigravity · Kiro</div>
      </div>
    `;
    return;
  }

  const rows: string[] = [];

  for (const g of groups) {
    const dotColor = CHROME_COLOR_HEX[g.color ?? 'blue'] ?? '#60a5fa';
    const nextCollapsed = !g.collapsed;
    const firstTabId = g.tabIds[0] ?? '';
    const tabsLabel = `${g.tabIds.length} ${g.tabIds.length === 1 ? 'tab' : 'tabs'}`;

    rows.push(`
      <div class="row" data-client="${escapeHtml(g.clientId ?? '')}" data-focus-tab="${firstTabId}" title="Jump to ${escapeHtml(g.task)}">
        <span class="dot" style="background:${dotColor}"></span>
        <span class="row-title">${escapeHtml(g.task)}</span>
        <span class="row-meta">${g.collapsed ? 'Collapsed · ' : ''}${tabsLabel}${g.keptIds?.length ? ' · ' + g.keptIds.length + ' kept' : ''}</span>
        <span class="row-actions">
          ${g.groupId === undefined ? '' : `<button class="row-btn" data-toggle-group="${escapeHtml(g.task)}" data-next-collapsed="${nextCollapsed}" title="${g.collapsed ? 'Expand group' : 'Collapse group'}">
            ${g.collapsed ? ICON_UNFOLD : ICON_FOLD}
          </button>`}
          <button class="row-btn" data-finish-task="${escapeHtml(g.task)}" title="Finish temporary tabs">${ICON_UNLINK}</button>
          <button class="row-btn danger" data-close-task="${escapeHtml(g.task)}" title="Close all task tabs, including kept tabs">${ICON_X}</button>
        </span>
      </div>
    `);
    for (const id of g.tabIds) {
      const kept = g.keptIds?.includes(id);
      const detail = status.ownedDetails?.find(t => t.tabId === id);
      rows.push(`<div class="row" data-focus-tab="${id}">
        <span class="row-title" title="Tab #${id}">${escapeHtml(detail?.title || `Tab #${id}`)}</span>
        <span class="row-meta">${detail?.failed ? 'Close failed' : kept ? 'Kept' : 'Temporary'}</span>
        ${kept ? '' : `<button class="btn xs" data-keep-tab="${id}">Keep</button>`}
        <button class="row-btn danger" data-close-tab="${id}" title="Close tab #${id}">${ICON_X}</button>
      </div>`);
    }
  }

  for (const b of borrowed) {
    rows.push(`
      <div class="row" data-focus-tab="${b.tabId}" title="${escapeHtml(shortHost(b.url))}">
        <span class="dot${b.attached ? ' pulse' : ''}" style="background:${b.attached ? 'var(--working)' : 'var(--subtle)'}"></span>
        <span class="row-title">${escapeHtml(b.title || shortHost(b.url))}</span>
        <span class="row-meta mono">${escapeHtml(hostOnly(b.url))}</span>
        <span class="row-actions">
          <button class="row-btn" data-detach-tab="${b.tabId}" title="Detach debugger (keeps tab open)">${ICON_UNLINK}</button>
        </span>
      </div>
    `);
  }

  sessionsBody.innerHTML = `<div class="list">${rows.join('')}</div>`;
}

const debuggerRequests = document.getElementById('debuggerRequests')!;
debuggerRequests.addEventListener('click', async (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-grant]');
  if (!button || !event.isTrusted) return;
  await chrome.runtime.sendMessage({
    type: 'popup:debugger', tabId: Number(button.dataset.tab), id: button.dataset.grant, allow: button.dataset.allow === 'true',
  });
  await refresh();
});

function renderDebuggerRequests(status: PopupStatus): void {
  const requests = status.debuggerRequests ?? [];
  debuggerRequests.hidden = !requests.length || Boolean(status.paused);
  debuggerRequests.innerHTML = requests.map(({ tabId, operation, origin, id, approved, expiresAt }) => {
    const attrs = `data-tab="${tabId}" data-grant="${escapeHtml(id)}"`;
    const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    return `<div style="padding:8px;overflow-wrap:anywhere">
      <strong>Debugger ${approved ? 'allowed' : 'blocked'} for ${escapeHtml(operation)}</strong>
      <div>Tab #${tabId} · ${escapeHtml(origin)}</div>
      <div>Chrome will show a debugging banner. ${approved ? `Expires in ${remaining}s.` : ''}</div>
      ${approved ? '' : `<button class="btn xs" ${attrs} data-allow="true">Allow for 60 seconds</button>`}
      <button class="btn xs" ${attrs}>${approved ? 'Stop' : 'Dismiss'}</button>
    </div>`;
  }).join('');
}

async function refresh(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({ type: 'popup:status' })) as PopupStatus | undefined;
  if (!status) return;

  if (status.extensionVersion) {
    versionTag.textContent = `v${status.extensionVersion}`;
  }

  renderDebuggerRequests(status);
  latestPaused = Boolean(status.paused);
  pausedBanner.style.display = latestPaused ? 'flex' : 'none';
  pauseBtn.classList.toggle('paused', latestPaused);
  pauseBtn.title = latestPaused ? 'Resume agent control' : 'Pause all agent control';
  pauseIcon.innerHTML = latestPaused
    ? `<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>`
    : `<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>`;

  const working = (status.attachedTabIds?.length ?? 0) > 0;
  if (latestPaused) {
    statusPill.className = 'status paused';
    statusText.textContent = 'Paused';
    statusDot.classList.remove('pulse');
  } else if (status.connected) {
    statusPill.className = 'status connected';
    statusText.textContent = `Connected :${status.port ?? 19222}`;
    statusDot.classList.toggle('pulse', working);
  } else {
    statusPill.className = 'status standby';
    statusText.textContent = 'Standby';
    statusDot.classList.remove('pulse');
  }

  if (status.lastAction?.label) {
    const msPart = typeof status.lastAction.ms === 'number' ? ` · ${status.lastAction.ms}ms` : '';
    footerHint.textContent = `${status.lastAction.label}${msPart} · ${formatAge(status.lastAction.ts)}`;
    footerHint.title = footerHint.textContent;
  } else if (latestPaused) {
    footerHint.textContent = 'All agent actions blocked';
  } else if (status.connected) {
    footerHint.textContent = 'Quiet mode · auto-cleanup';
  } else {
    footerHint.textContent = 'Wakes automatically on agent call';
  }

  renderProtectedDomains(status.protectedDomains ?? []);
  renderActivityLog(status.actionLog ?? (status.lastAction ? [status.lastAction] : []));

  const ownedCount = status.ownedTabIds?.length ?? 0;
  const borrowedCount = status.borrowedTabIds?.length ?? 0;
  const attachedCount = status.attachedTabIds?.length ?? 0;

  for (const [el, n] of [
    [ownedEl, ownedCount],
    [borrowedEl, borrowedCount],
    [attachedEl, attachedCount],
  ] as const) {
    el.textContent = String(n);
    el.classList.toggle('zero', n === 0);
  }

  detachBtn.disabled = attachedCount === 0 && borrowedCount === 0;
  closeOwnedBtn.disabled = ownedCount === 0;

  renderSessions(status);

  if (status.activeTab) {
    currentTabCard.style.display = 'flex';
    currentTabTitle.textContent = status.activeTab.title || shortHost(status.activeTab.url);
    currentTabTitle.title = status.activeTab.title || '';
    currentTabHost.textContent = status.activeTab.domain ?? hostOnly(status.activeTab.url);
    currentTabIcon.textContent = monogramFor(status.activeTab.title, status.activeTab.url);
    latestActiveDomain = status.activeTab.domain ?? null;
    latestActiveProtectedRule = status.activeTab.protectedRule ?? null;

    if (latestActiveDomain) {
      protectCurrentBtn.style.display = 'inline-flex';
      const isProtected = Boolean(latestActiveProtectedRule);
      protectCurrentBtn.classList.toggle('active-protect', isProtected);
      protectCurrentLabel.textContent = isProtected ? 'Protected' : 'Protect';
      protectCurrentBtn.title = isProtected
        ? `Unprotect ${latestActiveProtectedRule}`
        : `Protect ${latestActiveDomain} from agents`;
    } else {
      protectCurrentBtn.style.display = 'none';
    }

    let tone = '';
    if (latestActiveProtectedRule) {
      tone = 'protected';
      currentTabTag.textContent = 'Blocked';
    } else if (status.activeTab.ownership === 'owned') {
      tone = 'owned';
      currentTabTag.textContent = 'Agent tab';
    } else if (status.activeTab.ownership === 'borrowed' || status.activeTab.attached) {
      tone = 'borrowed';
      currentTabTag.textContent = 'Shared · live';
    } else {
      currentTabTag.textContent = 'Your tab';
    }
    currentTabTag.className = `badge ${tone}`.trim();
    currentTabIcon.className = `monogram ${tone}`.trim();
  } else {
    latestActiveDomain = null;
    latestActiveProtectedRule = null;
    currentTabCard.style.display = 'none';
  }
}

// Delegated inline row actions (focus tab, collapse/expand group, close group, detach borrowed tab)
sessionsBody.addEventListener('click', async (e) => {
  const target = (e.target as HTMLElement).closest('button, [data-focus-tab]') as HTMLElement | null;
  if (!target) return;

  const clientId = target.closest('[data-client]')?.getAttribute('data-client');
  const closeId = target.getAttribute('data-close-tab');
  if (closeId) {
    await chrome.runtime.sendMessage({ type: 'popup:close_tab', tabId: Number(closeId) });
    await refresh();
    return;
  }
  const keepId = target.getAttribute('data-keep-tab');
  if (keepId) {
    await chrome.runtime.sendMessage({ type: 'popup:keep', tabId: Number(keepId) });
    await refresh();
    return;
  }
  const finishTask = target.getAttribute('data-finish-task');
  const closeTask = target.getAttribute('data-close-task') ?? finishTask;
  if (closeTask) {
    await chrome.runtime.sendMessage({ type: 'popup:close_task', clientId, task: closeTask, includeKept: !finishTask });
    await refresh();
    return;
  }

  const toggleGroup = target.getAttribute('data-toggle-group');
  if (toggleGroup) {
    const collapsed = target.getAttribute('data-next-collapsed') === 'true';
    await chrome.runtime.sendMessage({ type: 'popup:toggle_group', clientId, task: toggleGroup, collapsed });
    await refresh();
    return;
  }

  const detachTab = target.getAttribute('data-detach-tab');
  if (detachTab) {
    await chrome.runtime.sendMessage({ type: 'popup:detach_tab', tabId: Number(detachTab) });
    await refresh();
    return;
  }

  const focusTab = target.getAttribute('data-focus-tab');
  if (focusTab && Number(focusTab) > 0) {
    await chrome.runtime.sendMessage({ type: 'popup:focus_tab', tabId: Number(focusTab) });
  }
});

pauseBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:set_paused', paused: !latestPaused });
  await refresh();
});

resumeBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:set_paused', paused: false });
  await refresh();
});

protectCurrentBtn.addEventListener('click', async () => {
  if (latestActiveProtectedRule) {
    await chrome.runtime.sendMessage({ type: 'popup:remove_protected', domain: latestActiveProtectedRule });
  } else if (latestActiveDomain) {
    await chrome.runtime.sendMessage({ type: 'popup:add_protected', domain: latestActiveDomain });
  }
  await refresh();
});

applyPresetsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:apply_presets' });
  await refresh();
});

activityToggleBtn.addEventListener('click', () => {
  activityDrawerOpen = !activityDrawerOpen;
  activityDrawer.style.display = activityDrawerOpen ? 'block' : 'none';
  activityToggleBtn.classList.toggle('open', activityDrawerOpen);
});

toggleAddDomainBtn.addEventListener('click', () => {
  const protectedSection = document.getElementById('protectedSection')!;
  if (protectedSection.classList.contains('collapsed')) {
    protectedSection.querySelector<HTMLButtonElement>('[data-section-toggle]')?.click();
  }
  const showing = addDomainForm.style.display !== 'none';
  addDomainForm.style.display = showing ? 'none' : 'flex';
  if (!showing) domainInput.focus();
});

addDomainForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = domainInput.value.trim();
  if (!raw) return;
  const res = (await chrome.runtime.sendMessage({ type: 'popup:add_protected', domain: raw })) as { ok?: boolean } | undefined;
  if (res?.ok) {
    domainInput.value = '';
    addDomainForm.style.display = 'none';
    await refresh();
  }
});

protectedListEl.addEventListener('click', async (e) => {
  const btn = (e.target as HTMLElement).closest('[data-remove-domain]') as HTMLElement | null;
  const domain = btn?.getAttribute('data-remove-domain');
  if (!domain) return;
  await chrome.runtime.sendMessage({ type: 'popup:remove_protected', domain });
  await refresh();
});

detachBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:detach_all' });
  await refresh();
});

closeOwnedBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:close_owned' });
  await refresh();
});

reconnectBtn.addEventListener('click', async () => {
  reconnectBtn.classList.add('spinning');
  await chrome.runtime.sendMessage({ type: 'popup:reconnect' });
  setTimeout(() => {
    reconnectBtn.classList.remove('spinning');
    void refresh();
  }, 450);
});

// Collapsible section headers (T3 sidebar pattern); state persists per section.
const SECTION_STATE_KEY = 't3browse.popup.collapsed';
function readCollapsed(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(SECTION_STATE_KEY) ?? '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}
const collapsedSections = readCollapsed();
for (const section of document.querySelectorAll<HTMLElement>('[data-section]')) {
  const key = section.dataset.section!;
  const toggle = section.querySelector<HTMLButtonElement>('[data-section-toggle]');
  const apply = () => {
    const collapsed = Boolean(collapsedSections[key]);
    section.classList.toggle('collapsed', collapsed);
    toggle?.setAttribute('aria-expanded', String(!collapsed));
  };
  apply();
  toggle?.addEventListener('click', () => {
    collapsedSections[key] = !collapsedSections[key];
    localStorage.setItem(SECTION_STATE_KEY, JSON.stringify(collapsedSections));
    apply();
  });
}

void refresh();
setInterval(() => {
  void refresh();
}, 1500);
