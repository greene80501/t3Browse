import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { T3BrowseDaemon, PINNED_EXTENSION_ID } from '../dist/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(__dirname, '..', 'dist', 'bin.mjs');

/**
 * Faithful mock Chrome MV3 extension that simulates tabs, Chrome tab groups,
 * debugger attach/detach, ownership separation, and CDP commands over real WebSocket.
 */
class MockChromeExtension {
  constructor(port, token) {
    this.port = port;
    this.token = token;
    this.nextTabId = 100;
    this.nextGroupId = 500;
    this.tabs = new Map([
      [
        10,
        {
          tabId: 10,
          windowId: 1,
          index: 0,
          url: 'https://github.com/acme/webapp/pull/42/files',
          title: 'PR #42: Auth Fix',
          active: true,
          pinned: false,
          groupId: 50,
          groupTitle: 'My PRs',
          groupColor: 'green',
          ownership: 'user',
          attached: false,
        },
      ],
    ]);
    this.groups = new Map([
      [50, { groupId: 50, title: 'My PRs', color: 'green', collapsed: false }],
    ]);
    this.cdpLog = [];
    this.snapshotVersion = 1;
    this.ws = null;
  }

  connect(origin = `chrome-extension://${PINNED_EXTENSION_ID}`, overrideToken = this.token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ext`, {
        headers: origin ? { Origin: origin } : {},
      });
      this.ws = ws;
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            token: overrideToken,
            extensionId: PINNED_EXTENSION_ID,
            version: '0.1.0',
          }),
        );
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'hello_ack') {
          resolve(msg);
          return;
        }
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
          return;
        }
        if (msg.type === 'request') {
          this.handleRequest(msg);
        }
      });
      ws.on('error', reject);
      ws.on('close', (code) => {
        if (code >= 4000) reject(new Error(`WS closed with ${code}`));
      });
    });
  }

  emitEvent(event, payload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'event', event, payload }));
    }
  }

  close() {
    this.ws?.close();
  }

  handleRequest(req) {
    const p = req.params || {};
    try {
      let result;
      switch (req.method) {
        case 'tabs.list':
          result = Array.from(this.tabs.values());
          break;
        case 'tabs.open': {
          const tabId = this.nextTabId++;
          const task = p.task || 'Agent';
          let group = Array.from(this.groups.values()).find((g) => g.title === task);
          if (!group) {
            const groupId = this.nextGroupId++;
            group = { groupId, title: task, color: p.color || 'blue', collapsed: Boolean(p.collapsed) };
            this.groups.set(groupId, group);
          }
          const tab = {
            tabId,
            windowId: 1,
            index: this.tabs.size,
            url: p.url || 'about:blank',
            title: 'Loaded ' + (p.url || 'blank'),
            active: Boolean(p.focus),
            pinned: false,
            groupId: group.groupId,
            groupTitle: group.title,
            groupColor: group.color,
            ownership: 'owned',
            task,
            keepOpen: Boolean(p.keepOpen),
            attached: true,
          };
          this.tabs.set(tabId, tab);
          result = tab;
          break;
        }
        case 'tabs.attachUser': {
          const tab = this.tabs.get(Number(p.tabId));
          if (!tab) throw new Error('Tab not found');
          // INVARIANT: Never change groupId or groupTitle on existing user tab!
          if (tab.ownership !== 'owned') {
            tab.ownership = 'borrowed';
            tab.task = p.task;
          }
          tab.attached = true;
          result = tab;
          break;
        }
        case 'tabs.close': {
          const closed = [];
          const detached = [];
          for (const id of p.tabIds || []) {
            const tab = this.tabs.get(id);
            if (!tab) continue;
            if (tab.ownership === 'owned' || p.forceCloseUserTab) {
              this.tabs.delete(id);
              closed.push(id);
            } else {
              tab.attached = false;
              tab.ownership = 'user';
              detached.push(id);
            }
          }
          this.pruneEmptyGroups();
          result = { closed, detached };
          break;
        }
        case 'tabs.release': {
          const released = [];
          for (const id of p.tabIds || []) {
            const tab = this.tabs.get(id);
            if (!tab) continue;
            tab.attached = false;
            if (tab.ownership === 'borrowed') tab.ownership = 'user';
            released.push(id);
          }
          result = { released };
          break;
        }
        case 'tabs.finishTask': {
          const closedOwned = [];
          const detachedBorrowed = [];
          const explicit = Array.isArray(p.tabIds) ? new Set(p.tabIds) : null;
          for (const tab of Array.from(this.tabs.values())) {
            const match = p.task ? tab.task === p.task : explicit ? explicit.has(tab.tabId) : true;
            if (!match) continue;
            if (tab.ownership === 'owned' && (p.includeKeepOpen || !tab.keepOpen)) {
              this.tabs.delete(tab.tabId);
              closedOwned.push(tab.tabId);
            } else if (tab.ownership === 'borrowed') {
              tab.attached = false;
              tab.ownership = 'user';
              tab.task = undefined;
              detachedBorrowed.push(tab.tabId);
            }
          }
          this.pruneEmptyGroups();
          result = { closedOwned, detachedBorrowed };
          break;
        }
        case 'debugger.detach': {
          const tab = this.tabs.get(Number(p.tabId));
          if (tab) tab.attached = false;
          result = { tabId: Number(p.tabId), attached: false };
          break;
        }
        case 'debugger.send':
          result = this.handleCdp(Number(p.tabId), String(p.method), p.params || {});
          break;
        case 'status':
          result = {
            connected: true,
            extensionId: PINNED_EXTENSION_ID,
            attachedTabIds: Array.from(this.tabs.values()).filter((t) => t.attached).map((t) => t.tabId),
            ownedTabIds: Array.from(this.tabs.values()).filter((t) => t.ownership === 'owned').map((t) => t.tabId),
            borrowedTabIds: Array.from(this.tabs.values()).filter((t) => t.ownership === 'borrowed').map((t) => t.tabId),
            taskGroups: Array.from(this.groups.values())
              .filter((g) => Array.from(this.tabs.values()).some((t) => t.groupId === g.groupId && t.ownership === 'owned'))
              .map((g) => ({
                task: g.title,
                groupId: g.groupId,
                tabIds: Array.from(this.tabs.values()).filter((t) => t.groupId === g.groupId).map((t) => t.tabId),
              })),
          };
          break;
        default:
          throw new Error(`Unhandled mock method: ${req.method}`);
      }
      this.ws.send(JSON.stringify({ type: 'response', id: req.id, ok: true, result }));
    } catch (err) {
      this.ws.send(JSON.stringify({ type: 'response', id: req.id, ok: false, error: err.message }));
    }
  }

  pruneEmptyGroups() {
    for (const [gid] of this.groups.entries()) {
      const hasTab = Array.from(this.tabs.values()).some((t) => t.groupId === gid);
      if (!hasTab) this.groups.delete(gid);
    }
  }

  handleCdp(tabId, method, params) {
    this.cdpLog.push({ tabId, method, params });
    const tab = this.tabs.get(tabId);
    if (tab) tab.attached = true;

    if (method === 'Page.enable' || method === 'Log.enable' || method === 'Runtime.enable' || method === 'Network.enable') {
      return {};
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'frame-1' } } };
    }
    if (method === 'Page.createIsolatedWorld') {
      return { executionContextId: 42 };
    }
    if (method === 'Page.navigate') {
      if (tab) tab.url = params.url;
      this.snapshotVersion++;
      return { frameId: 'frame-1' };
    }
    if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent' || method === 'Input.insertText') {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        this.snapshotVersion++;
      }
      return {};
    }
    if (method === 'Emulation.setDeviceMetricsOverride' || method === 'Emulation.setEmulatedMedia') {
      return {};
    }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from('fake-jpeg-bytes').toString('base64') };
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr === 'document.readyState') return { result: { value: 'complete' } };
      if (expr.includes('document.readyState') && expr.includes('location.href')) {
        return { result: { value: { ready: 'complete', href: tab?.url || 'about:blank' } } };
      }
      if (expr === 'location.href') return { result: { value: tab?.url || 'about:blank' } };
      if (expr === 'document.title') return { result: { value: tab?.title || '' } };
      if (expr.includes('globalThis.__t3bSections = new Map()')) {
        return {
          result: {
            value: {
              url: tab?.url || '',
              title: tab?.title || '',
              sectionCount: 2,
              text: '# Outline: Page — ' + (tab?.url || '') + '\nsections: 2 | tables: 1 | forms: 1 | links: 5\n\n[s1] section "Overview" (42w, 3 ctrls)\n[s2] table "Metrics" (10 rows x 4 cols)',
            },
          },
        };
      }
      if (expr.includes('const KEEP_ATTRS = new Set')) {
        return {
          result: { value: { ok: true, text: '<section id="overview"><h2>Overview</h2><p>Clean HTML</p></section>' } },
        };
      }
      if (expr.includes('const walkMd =')) {
        return {
          result: { value: { ok: true, text: '# Page\n\n## Overview\n\nClean markdown body' } },
        };
      }
      if (expr.includes('const walkText =')) {
        return {
          result: { value: { ok: true, text: '# Page\n\nClean readable text' } },
        };
      }
      if (expr.includes('### Table ')) {
        return {
          result: { value: { ok: true, text: '### Table 1 (2 rows x 2 cols)\n| Metric | Value |\n| --- | --- |\n| Score | 99 |' } },
        };
      }
      if (expr.includes("root.querySelectorAll('a[href]')")) {
        return {
          result: { value: { ok: true, text: '[Docs](/docs)\n[API](/api)' } },
        };
      }
      if (expr.includes('globalThis.__t3bRefs = new Map()')) {
        const staticLines = [
          'h1 "Stripe API Docs"',
          '<navigation "Sidebar">',
          '  [e10] link "Authentication" -> /api/auth',
          '  [e11] link "Errors" -> /api/errors',
          '  [e12] link "Webhooks" -> /api/webhooks',
          '  [e13] link "Pagination" -> /api/pagination',
          '  [e14] link "Versioning" -> /api/versioning',
        ].join('\n');
        const text =
          this.snapshotVersion === 1
            ? `# ${tab?.title || 'Page'} — ${tab?.url}\nviewport: 1280x800 | refs: 7\n\n${staticLines}\n[e1] input "Search"\n[e2] button "Submit"`
            : `# ${tab?.title || 'Page'} — ${tab?.url}\nviewport: 1280x800 | refs: 8\n\n${staticLines}\n[e1] input "Search" val="hello"\n[e2] button "Submit"\n[e3] button "Result Ready"`;
        return {
          result: {
            value: {
              url: tab?.url || '',
              title: tab?.title || '',
              viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 1000 },
              refCount: this.snapshotVersion === 1 ? 7 : 8,
              truncated: false,
              text,
            },
          },
        };
      }
      if (expr.includes('checkOcclusion')) {
        return {
          result: {
            value: { ok: true, x: 120, y: 240, width: 100, height: 32, tagName: 'BUTTON' },
          },
        };
      }
      if (expr.includes('HTMLTextAreaElement.prototype')) {
        this.snapshotVersion++;
        return { result: { value: { ok: true, tagName: 'INPUT' } } };
      }
      if (expr.includes('innerWidth, h: window.innerHeight')) {
        return { result: { value: { w: 1280, h: 800, sx: 0, sy: 0 } } };
      }
      return { result: { value: 'eval-ok' } };
    }
    return {};
  }
}

test('daemon enforces security (auth + origin), manages owned groups vs untouched user tabs, batching, run sandbox, and auto-cleanup', async () => {
  const token = 'a'.repeat(64);
  const daemon = new T3BrowseDaemon({
    token,
    writeStateFile: false,
    borrowedIdleDetachMs: 1200,
    ownedIdleTtlMs: 60_000,
    clientExitGraceMs: 150,
    daemonIdleShutdownMs: 0,
  });

  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  const post = async (endpoint, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // 1. Security: unauthenticated HTTP rejected (401), cross-origin HTTP rejected (403)
    const unauth = await post('/tool/tabs', { action: 'list' }, { Authorization: 'Bearer wrong' });
    assert.equal(unauth.status, 401);
    const cors = await post('/tool/tabs', { action: 'list' }, { Origin: 'https://evil.example' });
    assert.equal(cors.status, 403);

    // 2. Security: bad extension origin or bad token rejected over WebSocket
    await assert.rejects(() => ext.connect('https://evil.example', token));
    await assert.rejects(() => ext.connect(`chrome-extension://${PINNED_EXTENSION_ID}`, 'bad-token'));

    // 3. Valid pinned extension connects automatically with zero prompts
    const ack = await ext.connect();
    assert.equal(ack.port, port);

    // 4. Hop into existing user tab by partial link -> stays in user's existing group "My PRs"!
    const useRes = await post('/tool/tabs', {
      action: 'use',
      url: 'github.com/acme/webapp/pull/42',
      clientId: 'agent-1',
    });
    assert.equal(useRes.status, 200);
    assert.equal(useRes.json.tabId, 10);
    assert.equal(ext.tabs.get(10).groupId, 50);
    assert.equal(ext.tabs.get(10).groupTitle, 'My PRs');
    assert.equal(ext.tabs.get(10).ownership, 'borrowed');

    // 5. Open a new agent tab with one-turn inline view:"outline" -> gets its OWN named Chrome tab group + outline in 1 call!
    const openRes = await post('/tool/tabs', {
      action: 'open',
      url: 'docs.stripe.com/api',
      task: 'Stripe Research',
      view: 'outline',
      clientId: 'agent-1',
    });
    assert.equal(openRes.status, 200);
    const ownedTabId = openRes.json.tabId;
    assert.equal(ext.tabs.get(ownedTabId).groupTitle, 'Stripe Research');
    assert.equal(ext.tabs.get(ownedTabId).ownership, 'owned');
    assert.match(openRes.json.text, /# Outline:/);
    assert.match(openRes.json.text, /\[s1\] section "Overview"/);

    // 5b. Progressive disclosure view modes (text, markdown, clean html, tables, links)
    const mdRes = await post('/tool/view', { tabId: ownedTabId, mode: 'markdown', section: 's1', clientId: 'agent-1' });
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.json.text, /Clean markdown body/);

    const htmlRes = await post('/tool/view', { tabId: ownedTabId, mode: 'html', section: 's1', clientId: 'agent-1' });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.json.text, /<section id="overview">/);

    const tblRes = await post('/tool/view', { tabId: ownedTabId, mode: 'tables', clientId: 'agent-1' });
    assert.equal(tblRes.status, 200);
    assert.match(tblRes.json.text, /\| Score \| 99 \|/);

    const lnkRes = await post('/tool/view', { tabId: ownedTabId, mode: 'links', clientId: 'agent-1' });
    assert.equal(lnkRes.status, 200);
    assert.match(lnkRes.json.text, /\[Docs\]\(\/docs\)/);

    // 6. Take initial snapshot, then run batched `act` steps and get a compact post-action diff!
    const snap1 = await post('/tool/view', { tabId: ownedTabId, mode: 'snapshot', clientId: 'agent-1' });
    assert.equal(snap1.status, 200);
    assert.match(snap1.json.text, /\[e1\] input "Search"/);

    const actRes = await post('/tool/act', {
      tabId: ownedTabId,
      steps: [
        { action: 'fill', ref: 'e1', value: 'hello' },
        { action: 'click', ref: 'e2' },
      ],
      clientId: 'agent-1',
    });
    assert.equal(actRes.status, 200);
    assert.match(actRes.json.text, /fill e1/);
    assert.match(actRes.json.text, /click e2/);
    assert.match(actRes.json.text, /\+ \[e3\] button "Result Ready"/);

    // 7. Resize viewport + network capture with auth redaction
    const resizeRes = await post('/tool/manage', {
      action: 'resize',
      tabId: ownedTabId,
      width: 390,
      height: 844,
      mobile: true,
      clientId: 'agent-1',
    });
    assert.equal(resizeRes.status, 200);
    assert.match(resizeRes.json.text, /390x844/);

    await post('/tool/manage', { action: 'capture_start', tabId: ownedTabId, clientId: 'agent-1' });
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        type: 'Fetch',
        request: {
          method: 'GET',
          url: 'https://api.stripe.com/v1/charges',
          headers: { Authorization: 'Bearer sk_live_secret', Accept: 'application/json' },
        },
      },
    });
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.responseReceived',
      params: {
        requestId: 'r1',
        response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    const netRes = await post('/tool/view', { tabId: ownedTabId, mode: 'network', clientId: 'agent-1' });
    assert.equal(netRes.status, 200);
    assert.match(netRes.json.text, /GET 200/);
    assert.equal(netRes.json.data[0].requestHeaders.Authorization, '[REDACTED]');

    // 8. Code-mode `run` script executes multi-step logic + progressive readers + semantic helpers in 1 call
    const runRes = await post('/tool/run', {
      tabId: ownedTabId,
      code: `
        const title = await page.title();
        const outline = await page.outline();
        const sectionHtml = await page.readSectionHtml('s1');
        const txt = await page.readPageText();
        await page.fillLabel('Search', 'quantum');
        await page.clickText('Submit');
        return { title, url: await page.url(), hasOutline: outline.includes('[s1]'), hasHtml: sectionHtml.includes('Clean HTML'), hasTxt: txt.includes('Clean readable text') };
      `,
      clientId: 'agent-1',
    });
    assert.equal(runRes.status, 200);
    assert.match(runRes.json.text, /docs\.stripe\.com\/api/);
    assert.match(runRes.json.text, /"hasOutline": true/);
    assert.match(runRes.json.text, /"hasHtml": true/);
    assert.match(runRes.json.text, /"hasTxt": true/);

    // 9. `finish` closes owned tabs & removes their group, while ONLY detaching user's tab (leaving it open in "My PRs"!)
    const finishRes = await post('/tool/tabs', { action: 'finish', clientId: 'agent-1' });
    assert.equal(finishRes.status, 200);
    assert.equal(ext.tabs.has(ownedTabId), false, 'owned tab should be closed');
    assert.equal(
      Array.from(ext.groups.values()).some((g) => g.title === 'Stripe Research'),
      false,
      'empty agent tab group should be removed',
    );
    assert.equal(ext.tabs.has(10), true, 'user tab MUST stay open');
    assert.equal(ext.tabs.get(10).attached, false, 'user tab debugger should be detached');
    assert.equal(ext.tabs.get(10).groupTitle, 'My PRs', 'user tab group MUST stay untouched');

    // 10. MCP client disconnect auto-closes forgotten owned tabs and detaches borrowed tabs
    const open2 = await post('/tool/tabs', { action: 'open', url: 'https://example.com', task: 'Temp Check', clientId: 'agent-2' });
    const tempTabId = open2.json.tabId;
    await post('/tool/tabs', { action: 'use', active: true, clientId: 'agent-2' });
    assert.equal(ext.tabs.has(tempTabId), true);
    assert.equal(ext.tabs.get(10).attached, true);

    await post('/client/disconnect', { clientId: 'agent-2' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(ext.tabs.has(tempTabId), false, 'owned tab auto-closed on MCP client exit');
    assert.equal(ext.tabs.has(10), true, 'user tab stayed open on MCP client exit');
    assert.equal(ext.tabs.get(10).attached, false, 'user tab detached on MCP client exit');
  } finally {
    ext.close();
    await daemon.stop();
  }
});

async function queryMcpTools(extraArgs = []) {
  const child = spawn(process.execPath, [binPath, 'mcp', ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  });

  const waitForId = async (id) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const hit = responses.find((r) => r.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timed out waiting for MCP response id=${id}`);
  };

  try {
    const initRes = await waitForId(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const listRes = await waitForId(2);
    return { initRes, listRes };
  } finally {
    child.stdin.end();
    await Promise.race([
      new Promise((resolve) => child.on('exit', resolve)),
      new Promise((resolve) => setTimeout(() => { child.kill(); resolve(); }, 1500)),
    ]);
  }
}

test('MCP stdio server supports standard (5 tools), ultra (2 tools), and granular (dedicated reader tools) profiles', async () => {
  const std = await queryMcpTools();
  assert.equal(std.initRes.result.serverInfo.name, 't3browse');
  assert.match(std.initRes.result.instructions, /tabs\(\{\s*action:\s*"use"/);
  const stdNames = std.listRes.result.tools.map((t) => t.name).sort();
  assert.deepEqual(stdNames, ['act', 'manage', 'run', 'tabs', 'view']);

  const ultra = await queryMcpTools(['--tools', 'ultra']);
  const ultraNames = ultra.listRes.result.tools.map((t) => t.name).sort();
  assert.deepEqual(ultraNames, ['run', 'tabs']);
  const stdSize = JSON.stringify(std.listRes.result.tools).length;
  const ultraSize = JSON.stringify(ultra.listRes.result.tools).length;
  assert.ok(ultraSize < stdSize * 0.4, `expected ultra schema (${ultraSize}) < 40% of standard (${stdSize})`);

  const gran = await queryMcpTools(['--tools=granular']);
  const granNames = gran.listRes.result.tools.map((t) => t.name).sort();
  assert.ok(granNames.includes('read_page_outline'));
  assert.ok(granNames.includes('read_page_text'));
  assert.ok(granNames.includes('read_page_markdown'));
  assert.ok(granNames.includes('read_section_html'));
  assert.ok(granNames.includes('read_tables'));
  assert.ok(granNames.includes('read_links'));
  assert.ok(granNames.includes('find_in_page'));
});
