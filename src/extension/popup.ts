interface TaskGroupItem {
  task: string;
  groupId?: number;
  color?: string;
  collapsed?: boolean;
  tabIds: number[];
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
  connected: boolean;
  port: number | null;
  extensionVersion?: string;
  paused?: boolean;
  protectedDomains?: string[];
  lastAction?: LastActionItem | null;
  actionLog?: LastActionItem[];
  ownedTabIds: number[];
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
const versionTag = document.getElementById('versionTag')!;
const ownedEl = document.getElementById('ownedCount')!;
const borrowedEl = document.getElementById('borrowedCount')!;
const attachedEl = document.getElementById('attachedCount')!;
const sessionCountEl = document.getElementById('sessionCount')!;
const sessionsBody = document.getElementById('sessionsBody')!;
const currentTabCard = document.getElementById('currentTabCard')!;
const currentTabTitle = document.getElementById('currentTabTitle')!;
const currentTabTag = document.getElementById('currentTabTag')!;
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
    protectedListEl.innerHTML = `<span class="protect-empty">No blocked domains — click Presets or + Add</span>`;
    return;
  }
  protectedListEl.innerHTML = domains
    .map(
      (d) =>
        `<span class="domain-chip">${escapeHtml(d)}<button type="button" data-remove-domain="${escapeHtml(d)}" title="Unprotect ${escapeHtml(d)}">&times;</button></span>`,
    )
    .join('');
}

function renderActivityLog(entries: LastActionItem[]): void {
  activityCountEl.textContent = String(entries.length);
  activityDrawer.style.display = activityDrawerOpen ? 'block' : 'none';
  activityToggleBtn.classList.toggle('open', activityDrawerOpen);
  if (entries.length === 0) {
    activityListEl.innerHTML = `<span class="protect-empty">No agent actions recorded yet</span>`;
    return;
  }
  activityListEl.innerHTML = entries
    .map((entry) => {
      const msPart = typeof entry.ms === 'number' ? `${entry.ms}ms · ` : '';
      return `
        <div class="activity-row">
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

function renderSessions(status: PopupStatus): void {
  const groups = status.taskGroups ?? [];
  const borrowed = status.borrowedDetails ?? [];
  const totalSessions = groups.length + borrowed.length;
  sessionCountEl.textContent = String(totalSessions);

  if (totalSessions === 0) {
    sessionsBody.innerHTML = `
      <div class="empty">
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
    const toggleIcon = g.collapsed
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m6 9 6 6 6-6"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m18 15-6-6-6 6"/></svg>`;
    const firstTabId = g.tabIds[0] ?? '';

    rows.push(`
      <div class="row">
        <div class="row-main" data-focus-tab="${firstTabId}" title="Jump to ${escapeHtml(g.task)}">
          <span class="group-dot" style="background:${dotColor}"></span>
          <div class="row-text">
            <span class="row-title">${escapeHtml(g.task)}</span>
            <span class="row-sub">tab group · ${g.collapsed ? 'collapsed' : 'expanded'}</span>
          </div>
        </div>
        <div class="row-actions">
          <span class="chip">${g.tabIds.length}</span>
          <button class="row-btn" data-toggle-group="${escapeHtml(g.task)}" data-next-collapsed="${nextCollapsed}" title="${g.collapsed ? 'Expand group' : 'Collapse group'}">
            ${toggleIcon}
          </button>
          <button class="row-btn danger" data-close-task="${escapeHtml(g.task)}" title="Close group">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
          </button>
        </div>
      </div>
    `);
  }

  for (const b of borrowed) {
    rows.push(`
      <div class="row">
        <div class="row-main" data-focus-tab="${b.tabId}" title="Switch to tab #${b.tabId}">
          <span class="group-dot" style="background:${b.attached ? '#34d399' : '#737373'}"></span>
          <div class="row-text">
            <span class="row-title">${escapeHtml(b.title)}</span>
            <span class="row-sub">${escapeHtml(shortHost(b.url))}</span>
          </div>
        </div>
        <div class="row-actions">
          <span class="chip">yours</span>
          <button class="row-btn" data-detach-tab="${b.tabId}" title="Detach debugger (keeps tab open)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
          </button>
        </div>
      </div>
    `);
  }

  sessionsBody.innerHTML = `<div class="list">${rows.join('')}</div>`;
}

async function refresh(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({ type: 'popup:status' })) as PopupStatus | undefined;
  if (!status) return;

  if (status.extensionVersion) {
    versionTag.textContent = `v${status.extensionVersion}`;
  }

  latestPaused = Boolean(status.paused);
  pausedBanner.style.display = latestPaused ? 'flex' : 'none';
  pauseBtn.classList.toggle('paused', latestPaused);
  pauseBtn.title = latestPaused ? 'Resume agent control' : 'Pause all agent control';
  pauseIcon.innerHTML = latestPaused
    ? `<polygon points="6 4 20 12 6 20 6 4"/>`
    : `<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>`;

  if (latestPaused) {
    statusPill.className = 'status-pill paused';
    statusText.textContent = 'Paused';
  } else if (status.connected) {
    statusPill.className = 'status-pill connected';
    statusText.textContent = `:${status.port ?? 19222}`;
  } else {
    statusPill.className = 'status-pill';
    statusText.textContent = 'Standby';
  }

  if (status.lastAction?.label) {
    const msPart = typeof status.lastAction.ms === 'number' ? ` · ${status.lastAction.ms}ms` : '';
    footerHint.textContent = `${status.lastAction.label}${msPart} · ${formatAge(status.lastAction.ts)}`;
    footerHint.title = footerHint.textContent;
  } else if (latestPaused) {
    footerHint.textContent = 'All agent actions blocked';
  } else if (status.connected) {
    footerHint.textContent = 'Quiet Mode · auto-cleanup';
  } else {
    footerHint.textContent = 'Wakes automatically on agent call';
  }

  renderProtectedDomains(status.protectedDomains ?? []);
  renderActivityLog(status.actionLog ?? (status.lastAction ? [status.lastAction] : []));

  const ownedCount = status.ownedTabIds?.length ?? 0;
  const borrowedCount = status.borrowedTabIds?.length ?? 0;
  const attachedCount = status.attachedTabIds?.length ?? 0;

  ownedEl.textContent = String(ownedCount);
  borrowedEl.textContent = String(borrowedCount);
  attachedEl.textContent = String(attachedCount);

  detachBtn.disabled = attachedCount === 0 && borrowedCount === 0;
  closeOwnedBtn.disabled = ownedCount === 0;

  renderSessions(status);

  if (status.activeTab) {
    currentTabCard.style.display = 'flex';
    currentTabTitle.textContent = status.activeTab.title || shortHost(status.activeTab.url);
    latestActiveDomain = status.activeTab.domain ?? null;
    latestActiveProtectedRule = status.activeTab.protectedRule ?? null;

    if (latestActiveDomain) {
      protectCurrentBtn.style.display = 'inline-flex';
      const isProtected = Boolean(latestActiveProtectedRule);
      protectCurrentBtn.classList.toggle('active', isProtected);
      protectCurrentLabel.textContent = isProtected ? 'Protected' : 'Protect';
      protectCurrentBtn.title = isProtected
        ? `Unprotect ${latestActiveProtectedRule}`
        : `Protect ${latestActiveDomain} from agents`;
    } else {
      protectCurrentBtn.style.display = 'none';
    }

    if (latestActiveProtectedRule) {
      currentTabTag.className = 'tag protected';
      currentTabTag.textContent = 'Blocked';
    } else if (status.activeTab.ownership === 'owned') {
      currentTabTag.className = 'tag owned';
      currentTabTag.textContent = 'Agent tab';
    } else if (status.activeTab.ownership === 'borrowed' || status.activeTab.attached) {
      currentTabTag.className = 'tag borrowed';
      currentTabTag.textContent = 'Shared · live';
    } else {
      currentTabTag.className = 'tag';
      currentTabTag.textContent = 'Your tab';
    }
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

  const closeTask = target.getAttribute('data-close-task');
  if (closeTask) {
    await chrome.runtime.sendMessage({ type: 'popup:close_task', task: closeTask });
    await refresh();
    return;
  }

  const toggleGroup = target.getAttribute('data-toggle-group');
  if (toggleGroup) {
    const collapsed = target.getAttribute('data-next-collapsed') === 'true';
    await chrome.runtime.sendMessage({ type: 'popup:toggle_group', task: toggleGroup, collapsed });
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

void refresh();
setInterval(() => {
  void refresh();
}, 1500);
