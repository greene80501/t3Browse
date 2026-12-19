import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  APP_BUILD_HASH,
  ensureDaemonRunning,
  isDaemonCurrent,
  PINNED_EXTENSION_ID,
  readDiskBuildHash,
  T3BrowseDaemon,
} from '../dist/lib.mjs';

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
            capabilities: { scopedTabs: true, debuggerConsent: true },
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
        case 'debugger.authorize':
          result = { id: 'mock-popup-consent', expiresAt: Date.now() + 60000 };
          break;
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
      if (!expr.includes('__t3bRunOp(') && expr.includes('document.readyState') && expr.includes('location.href')) {
        return { result: { value: { ready: 'complete', href: tab?.url || 'about:blank' } } };
      }
      if (expr === 'location.href') return { result: { value: tab?.url || 'about:blank' } };
      if (expr === 'document.title') return { result: { value: tab?.title || '' } };
      if (expr.includes('__t3bRunOp("outline"')) {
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
      if (expr.includes('__t3bRunOp("html"')) {
        return {
          result: { value: { ok: true, text: '<section id="overview"><h2>Overview</h2><p>Clean HTML</p></section>' } },
        };
      }
      if (expr.includes('__t3bRunOp("markdown"')) {
        return {
          result: { value: { ok: true, text: '# Page\n\n## Overview\n\nClean markdown body' } },
        };
      }
      if (expr.includes('__t3bRunOp("text"')) {
        return {
          result: { value: { ok: true, text: '# Page\n\nClean readable text' } },
        };
      }
      if (expr.includes('__t3bRunOp("tables"')) {
        return {
          result: { value: { ok: true, text: '### Table 1 (2 rows x 2 cols)\n| Metric | Value |\n| --- | --- |\n| Score | 99 |' } },
        };
      }
      if (expr.includes('__t3bRunOp("links"')) {
        return {
          result: { value: { ok: true, text: '[Docs](/docs)\n[API](/api)' } },
        };
      }
      if (expr.includes('__t3bRunOp("snapshot"')) {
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
      if (expr.includes('__t3bRunOp("resolveTarget"')) {
        return {
          result: {
            value: { ok: true, x: 120, y: 240, width: 100, height: 32, tagName: 'BUTTON' },
          },
        };
      }
      if (expr.includes('__t3bRunOp("fill"')) {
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

    await post('/tool/manage', { action: 'reset_emulation', tabId: ownedTabId, clientId: 'agent-1' });
    const startCapture = await post('/tool/manage', { action: 'capture_start', tabId: ownedTabId, clientId: 'agent-1' });
    assert.equal(startCapture.status, 200);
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

    // 7b. Network filter prioritizes exact requestId match over URL substring collisions
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: '42',
        type: 'Fetch',
        request: { method: 'GET', url: 'https://api.stripe.com/v1/target-exact', headers: {} },
      },
    });
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.responseReceived',
      params: { requestId: '42', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} } },
    });
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.requestWillBeSent',
      params: {
        requestId: '999',
        type: 'Fetch',
        request: { method: 'GET', url: 'https://api.stripe.com/v1/other/42/details', headers: {} },
      },
    });
    ext.emitEvent('cdp', {
      tabId: ownedTabId,
      method: 'Network.responseReceived',
      params: { requestId: '999', response: { status: 200, statusText: 'OK', mimeType: 'application/json', headers: {} } },
    });
    await new Promise((r) => setTimeout(r, 30));
    const exactIdRes = await post('/tool/view', { tabId: ownedTabId, mode: 'network', filter: '42', clientId: 'agent-1' });
    assert.equal(exactIdRes.status, 200);
    assert.equal(exactIdRes.json.data.length, 1, 'exact requestId match must take precedence over URL substring');
    assert.equal(exactIdRes.json.data[0].requestId, '42');
    assert.match(exactIdRes.json.text, /target-exact/);
    assert.doesNotMatch(exactIdRes.json.text, /other\/42\/details/);

    await post('/tool/manage', { action: 'capture_stop', tabId: ownedTabId, clientId: 'agent-1' });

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
  assert.ok(stdSize <= 5200, `expected compact standard schema <= 5200 chars (~1300 tok), got ${stdSize}`);
  assert.ok(ultraSize < stdSize * 0.4, `expected ultra schema (${ultraSize}) < 40% of standard (${stdSize})`);
  for (const name of ['tabs', 'view', 'manage']) {
    const tool = std.listRes.result.tools.find((t) => t.name === name);
    assert.notEqual(tool.inputSchema.additionalProperties, false, `${name} must allow passthrough optional keys`);
  }
  const actTool = std.listRes.result.tools.find((t) => t.name === 'act');
  assert.notEqual(actTool.inputSchema.properties.steps.items.additionalProperties, false, 'act steps must allow passthrough optional keys');

  const gran = await queryMcpTools(['--tools=granular']);
  for (const profile of [std, ultra, gran]) {
    const instructions = profile.initRes.result.instructions;
    assert.match(instructions, /tabs\.readMany/);
    for (const action of ['visit', 'keep', 'finish']) assert.ok(instructions.includes('action:"' + action + '"'));
    const schema = profile.listRes.result.tools.find(t => t.name === 'tabs').inputSchema;
    assert.ok(schema.properties.action.enum.includes('keep'));
    assert.ok(schema.properties.action.enum.includes('visit'));
    assert.ok(schema.properties.keepTabIds);
  }
  const granNames = gran.listRes.result.tools.map((t) => t.name).sort();
  assert.ok(granNames.includes('read_page_outline'));
  assert.ok(granNames.includes('read_page_text'));
  assert.ok(granNames.includes('read_page_markdown'));
  assert.ok(granNames.includes('read_section_html'));
  assert.ok(granNames.includes('read_tables'));
  assert.ok(granNames.includes('read_links'));
  assert.ok(granNames.includes('find_in_page'));
  assert.ok(granNames.includes('extract_structured'));
});

test('daemon health exposes buildHash, auto-wait retries transient states & fails fast on stale refs, and cross-origin OOPiFs skip ad frames while offsetting clicks', async () => {
  const token = 'b'.repeat(64);
  const daemon = new T3BrowseDaemon({
    token,
    writeStateFile: false,
    daemonIdleShutdownMs: 0,
  });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  let transientCalls = 0;
  let oopifEvalCalls = [];
  let oopifWorldOpts = [];
  let oopifScrollCalled = false;
  let oopifUploadFiles = null;
  let mainHydrateCalls = 0;
  let hangIframeSession = false;
  let includePlaceholderInSnap = true;
  let detachNextOopifCall = false;
  const origHandleCdp = ext.handleCdp.bind(ext);
  ext.handleCdp = (tabId, method, params) => {
    if (method === 'Target.setAutoAttach') {
      // Simulate 1 real cross-origin widget iframe + 1 ad tracker iframe (must be ignored!)
      setTimeout(() => {
        ext.emitEvent('cdp', {
          tabId,
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'sid-ad',
            targetInfo: { targetId: 'frame-ad', type: 'iframe', url: 'https://googleads.g.doubleclick.net/pagead/ads' },
          },
        });
        ext.emitEvent('cdp', {
          tabId,
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'sid-widget',
            targetInfo: { targetId: 'frame-widget', type: 'iframe', url: 'https://checkout.stripe.com/pay' },
          },
        });
      }, 5);
      return {};
    }
    if (method === 'DOM.getFrameOwner') {
      return { backendNodeId: params.frameId === 'frame-widget' ? 77 : 0 };
    }
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: 'iframe-obj-77' } };
    }
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: { visible: true, left: 100, top: 200, width: 320, height: 180 } } };
    }
    if (method === 'Runtime.releaseObject') {
      return {};
    }
    if (method === 'Target.sendMessageToTarget') {
      const msg = JSON.parse(params.message);
      oopifEvalCalls.push({ sessionId: params.sessionId, method: msg.method });
      if (detachNextOopifCall) {
        detachNextOopifCall = false;
        setTimeout(() => {
          ext.emitEvent('cdp', {
            tabId,
            method: 'Target.detachedFromTarget',
            params: { sessionId: params.sessionId, targetId: 'frame-widget' },
          });
        }, 15);
        return {};
      }
      if (hangIframeSession && msg.method === 'Runtime.evaluate') {
        // Deliberately never reply to simulate a frozen OOPiF renderer
        return {};
      }
      let reply;
      if (msg.method === 'Page.createIsolatedWorld') {
        oopifWorldOpts.push(msg.params);
        reply = { id: msg.id, result: { executionContextId: 99 } };
      } else if (msg.method === 'DOM.getDocument') {
        reply = { id: msg.id, result: { root: { nodeId: 1 } } };
      } else if (msg.method === 'DOM.requestNode') {
        reply = { id: msg.id, result: { nodeId: 55 } };
      } else if (msg.method === 'DOM.setFileInputFiles') {
        oopifUploadFiles = msg.params.files;
        reply = { id: msg.id, result: {} };
      } else if (msg.method === 'Runtime.releaseObject') {
        reply = { id: msg.id, result: {} };
      } else if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        if (expr.includes('__t3bRunOp("snapshot"')) {
          reply = {
            id: msg.id,
            result: {
              result: {
                value: {
                  url: 'https://checkout.stripe.com/pay',
                  title: 'Stripe',
                  viewport: { width: 320, height: 180, scrollX: 0, scrollY: 0, scrollHeight: 180 },
                  refStart: 8,
                  refEnd: 9,
                  refCount: 2,
                  truncated: false,
                  bodyLines: ['[e8] input "Card"', '[e9] button "Pay $10"'],
                  text: '# Stripe\nviewport: 320x180 | refs: 2\n\n[e8] input "Card"\n[e9] button "Pay $10"',
                },
              },
            },
          };
        } else if (expr.includes('__t3bRunOp("scroll"')) {
          oopifScrollCalled = true;
          reply = {
            id: msg.id,
            result: {
              result: {
                value: { ok: true, mode: 'container', target: 'div.inner', dx: 0, dy: 200, scrollPos: 200, maxScroll: 400, pct: 50, atEdge: null },
              },
            },
          };
        } else if (expr.includes('globalThis.__t3bRefs?.get("e8")') && msg.params?.returnByValue === false) {
          reply = { id: msg.id, result: { result: { objectId: 'oopif-file-obj' } } };
        } else if (expr.includes('__t3bRunOp("resolveTarget"')) {
          if (expr.includes('"#delayed-btn"')) {
            reply = { id: msg.id, result: { result: { value: { ok: false, reason: 'not_found', error: 'Not in iframe' } } } };
          } else {
            reply = {
              id: msg.id,
              result: {
                result: { value: { ok: true, x: 50, y: 40, width: 80, height: 30, tagName: 'BUTTON' } },
              },
            };
          }
        } else {
          reply = { id: msg.id, result: { result: { value: { ok: true } } } };
        }
      } else {
        reply = { id: msg.id, result: {} };
      }
      setTimeout(() => {
        ext.emitEvent('cdp', {
          tabId,
          method: 'Target.receivedMessageFromTarget',
          params: { sessionId: params.sessionId, message: JSON.stringify(reply) },
        });
      }, 5);
      return {};
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('__t3bRunOp("snapshot"')) {
        const res = origHandleCdp(tabId, method, params);
        if (res?.result?.value) {
          res.result.value.hasCrossOriginIframes = true;
          if (includePlaceholderInSnap) {
            res.result.value.text += '\n<cross-origin-iframe "https://checkout.stripe.com/pay">';
          }
        }
        return res;
      }
      if (expr.includes('"#stale-ref-test"') || expr.includes('"e999"')) {
        return { result: { value: { ok: false, reason: 'stale_ref', error: 'Ref e999 is stale or not found.' } } };
      }
      if (expr.includes('"Sign in"')) {
        mainHydrateCalls++;
        if (mainHydrateCalls >= 3) {
          return { result: { value: { ok: true, x: 11, y: 22, width: 80, height: 30, tagName: 'BUTTON', disabled: false } } };
        }
        return { result: { value: { ok: false, reason: 'not_found', error: 'Not mounted yet' } } };
      }
      if (expr.includes('__t3bRunOp("resolveTarget"') && expr.includes('"ref":null,"selector":null,"section":null,"label":null,"text":null,"role":null')) {
        return { result: { value: { ok: false, reason: 'invalid_target', error: 'Provide ref, selector, label/text, or x/y coordinates.' } } };
      }
      if (expr.includes('"#delayed-btn"')) {
        transientCalls++;
        if (transientCalls === 1) {
          return { result: { value: { ok: false, reason: 'not_found', error: 'Element not found' } } };
        }
        if (transientCalls === 2) {
          return { result: { value: { ok: true, x: 20, y: 30, width: 80, height: 30, tagName: 'BUTTON', disabled: true } } };
        }
        return { result: { value: { ok: true, x: 20, y: 30, width: 80, height: 30, tagName: 'BUTTON', disabled: false } } };
      }
    }
    return origHandleCdp(tabId, method, params);
  };

  try {
    // 1. Health endpoint reports deterministic buildHash
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.buildHash, APP_BUILD_HASH);
    assert.match(health.buildHash, /^[a-f0-9]{12}$/);

    await ext.connect();
    const open = await daemon.handleTabs({ action: 'open', url: 'https://shop.example.com', task: 'Checkout' });
    const tabId = open.tabId;
    await new Promise((r) => setTimeout(r, 30));

    // 2. Snapshot inlines substantive OOPiF ("checkout.stripe.com") with sequential refs e8/e9,
    //    NEVER touches ad frame, strips internal bodyLines, enforces grantUniveralAccess:false, and respects maxChars!
    const snap = await daemon.handleView({ tabId, mode: 'snapshot', maxChars: 1000 });
    assert.match(snap.text, /checkout\.stripe\.com\/pay/);
    assert.match(snap.text, /\[e9\] button "Pay \$10"/);
    assert.ok(snap.text.length <= 1000, `Merged snapshot (${snap.text.length}) must stay <= maxChars (1000)`);
    assert.equal('bodyLines' in snap.data, false, 'bodyLines must be stripped from returned data');
    assert.equal(oopifEvalCalls.some((c) => c.sessionId === 'sid-ad'), false, 'ad iframe must never be evaluated');
    assert.equal(oopifWorldOpts[0]?.grantUniveralAccess, false, 'OOPiF isolated world must not grant universal access');

    // 2b. Out-of-scope OOPiF (no placeholder in main text) is NOT appended and records no refs
    includePlaceholderInSnap = false;
    const scopedSnap = await daemon.handleView({ tabId, mode: 'snapshot' });
    assert.doesNotMatch(scopedSnap.text, /Pay \$10/, 'out-of-scope OOPiF must not be appended without placeholder');
    includePlaceholderInSnap = true;
    await daemon.handleView({ tabId, mode: 'snapshot' });

    // 3. Clicking e9 inside OOPiF dispatches click at parentOffset (100,200) + local (50,40) = (150,240) and reports iframe host!
    ext.cdpLog = [];
    const clickRes = await daemon.handleAct({ tabId, steps: [{ action: 'click', ref: 'e9' }], returnView: 'none' });
    assert.match(clickRes.text, /\(in iframe checkout\.stripe\.com\)/);
    const pressEvt = ext.cdpLog.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed');
    assert.ok(pressEvt);
    assert.equal(pressEvt.params.x, 150);
    assert.equal(pressEvt.params.y, 240);

    // 3b. OOPiF ref routing for scroll & upload
    const scrollRes = await daemon.handleAct({ tabId, steps: [{ action: 'scroll', ref: 'e9', direction: 'down' }], returnView: 'none' });
    assert.equal(oopifScrollCalled, true);
    assert.match(scrollRes.text, /\(in iframe checkout\.stripe\.com\)/);

    const tmpUpload = path.join(os.tmpdir(), `t3b-oopif-upload-${Date.now()}.txt`);
    fs.writeFileSync(tmpUpload, 'test');
    try {
      const upRes = await daemon.handleAct({ tabId, steps: [{ action: 'upload', ref: 'e8', files: [tmpUpload] }], returnView: 'none' });
      assert.match(upRes.text, /\(in iframe checkout\.stripe\.com\)/);
      assert.deepEqual(oopifUploadFiles, [path.resolve(tmpUpload)]);
    } finally {
      fs.unlinkSync(tmpUpload);
    }

    // 3c. Fallback order: while main page is still within its wait window, cross-origin iframe is NOT hijacked!
    oopifEvalCalls = [];
    mainHydrateCalls = 0;
    ext.cdpLog = [];
    const mainRes = await daemon.handleAct({
      tabId,
      steps: [{ action: 'click', text: 'Sign in', timeoutMs: 800 }],
      returnView: 'none',
    });
    assert.doesNotMatch(mainRes.text, /in iframe/);
    assert.equal(oopifEvalCalls.length, 0, 'OOPiF must not be queried while main page hydrates within wait budget');
    const mainPress = ext.cdpLog.find((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed');
    assert.equal(mainPress.params.x, 11);

    // 4. Auto-wait recovers cleanly from transient not_found -> disabled -> enabled!
    transientCalls = 0;
    const delayed = await daemon.handleAct({
      tabId,
      steps: [{ action: 'click', selector: '#delayed-btn', timeoutMs: 1500 }],
      returnView: 'none',
    });
    assert.match(delayed.text, /click #delayed-btn/);
    assert.equal(transientCalls, 3);

    // 5. Stale ref AND missing target args fail FAST (< 250ms), never burn 2000ms timeout!
    const t0 = Date.now();
    await assert.rejects(
      () => daemon.handleAct({ tabId, steps: [{ action: 'click', ref: 'e999', timeoutMs: 2000 }], returnView: 'none' }),
      /stale/i,
    );
    assert.ok(Date.now() - t0 < 250, 'stale ref must fail immediately without waiting 2000ms');

    const tMissing = Date.now();
    await assert.rejects(
      () => daemon.handleAct({ tabId, steps: [{ action: 'click', timeoutMs: 2000 }], returnView: 'none' }),
      /Provide ref, selector/i,
    );
    assert.ok(Date.now() - tMissing < 250, 'missing target must fail immediately (invalid_target)');

    // 6. Hung OOPiF respects action timeoutMs (no 8s-24s hang!)
    hangIframeSession = true;
    const tHang = Date.now();
    await assert.rejects(
      () => daemon.handleAct({ tabId, steps: [{ action: 'click', ref: 'e9', timeoutMs: 400 }], returnView: 'none' }),
      /timed out/i,
    );
    const hangElapsed = Date.now() - tHang;
    assert.ok(hangElapsed < 1100, `hung iframe must not blow timeoutMs (elapsed ${hangElapsed}ms)`);
    hangIframeSession = false;

    // 7. Target.detachedFromTarget arriving mid-call immediately rejects pending OOPiF call and clears its refs
    detachNextOopifCall = true;
    await assert.rejects(
      () => daemon.handleAct({ tabId, steps: [{ action: 'click', ref: 'e9', timeoutMs: 1000 }], returnView: 'none' }),
      /detached/i,
    );

    // 8. Annotated screenshot clears stale OOPiF refFrames on auto-snapshot and guarantees overlay removal on failure!
    const rt = daemon.engine.getRuntime(tabId);
    rt.refFrames.set('e99', { sessionId: 'stale-sid', frameId: 'stale-frame', origin: 'https://stale.example' });
    let overlayAdded = false;
    let overlayRemoved = false;
    let failNextShot = true;
    const prevCdp2 = ext.handleCdp.bind(ext);
    ext.handleCdp = (tId, method, params) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('for (const el of s.values())')) {
          return { result: { value: 0 } };
        }
        if (expr.includes('__t3bRunOp("annotateOverlay"')) {
          overlayAdded = true;
          return { result: { value: { count: 2, legend: ['e1:button "Buy"'] } } };
        }
        if (expr.includes('__t3bRunOp("removeAnnotateOverlay"')) {
          overlayRemoved = true;
          return { result: { value: true } };
        }
      }
      if (method === 'Page.captureScreenshot' && failNextShot) {
        failNextShot = false;
        throw new Error('Synthetic screenshot failure');
      }
      return prevCdp2(tId, method, params);
    };
    await assert.rejects(
      () => daemon.handleView({ tabId, mode: 'screenshot', annotate: true }),
      /Synthetic screenshot failure/,
    );
    assert.equal(overlayAdded, true);
    assert.equal(overlayRemoved, true, 'Set-of-Marks overlay MUST be removed in finally even on screenshot failure');
    assert.equal(rt.refFrames.has('e99'), false, 'annotate auto-snapshot must clear stale OOPiF refFrames');
    assert.equal(rt.lastSnapshot?.includes('e1'), true, 'annotate auto-snapshot must update lastSnapshot');

    await daemon.handleTabs({ action: 'finish', task: 'Checkout' });
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('lifecycle build-hash auto-reload replaces stale/legacy daemons once and never loops when on-disk build-hash.txt changes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't3b-lifecycle-'));
  const prevHome = process.env.T3BROWSE_HOME;
  const prevPort = process.env.T3BROWSE_PORT;
  const prevToken = process.env.T3BROWSE_TOKEN;

  const testToken = 'c'.repeat(64);
  const stubBin = path.join(tmpRoot, 'bin.mjs');
  const hashFile = path.join(tmpRoot, 'build-hash.txt');
  const spawnCountFile = path.join(tmpRoot, 'spawns.txt');
  const fakeHashB = 'deadbeef1234';
  fs.writeFileSync(hashFile, fakeHashB + '\n');

  // Verify readDiskBuildHash & isDaemonCurrent directly
  assert.equal(readDiskBuildHash(stubBin), fakeHashB);
  assert.equal(isDaemonCurrent({ ok: true, version: '0.1.0', buildHash: undefined, pid: 1, port: 1, extensionConnected: false }, fakeHashB), false);
  assert.equal(isDaemonCurrent({ ok: true, version: '0.1.0', buildHash: 'oldhash00000', pid: 1, port: 1, extensionConnected: false }, fakeHashB), false);
  assert.equal(isDaemonCurrent({ ok: true, version: '0.1.0', buildHash: fakeHashB, pid: 1, port: 1, extensionConnected: false }, fakeHashB), true);

  // Start a mock legacy daemon (no buildHash) on an ephemeral port
  let legacyShutdowns = 0;
  let legacyPort = 0;
  const legacySrv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.1.0', pid: process.pid, port: legacyPort, extensionConnected: false }));
      return;
    }
    if (req.url === '/shutdown') {
      legacyShutdowns++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      legacySrv.closeAllConnections?.();
      legacySrv.close();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => legacySrv.listen(0, '127.0.0.1', r));
  legacyPort = legacySrv.address().port;

  // Stub replacement daemon that records each spawn and reports fakeHashB (DIFFERENT from this test process's APP_BUILD_HASH!)
  fs.writeFileSync(
    stubBin,
    `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const home = process.env.T3BROWSE_HOME;
const port = Number(process.env.T3BROWSE_PORT);
fs.appendFileSync(${JSON.stringify(spawnCountFile)}, 'spawn\\n');
const srv = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: '0.1.0', buildHash: ${JSON.stringify(fakeHashB)}, pid: process.pid, port, extensionConnected: false }));
    return;
  }
  if (req.url === '/shutdown') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    srv.closeAllConnections?.();
    srv.close(() => process.exit(0));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1', () => {
  fs.writeFileSync(path.join(home, 'daemon.json'), JSON.stringify({ pid: process.pid, port, version: '0.1.0', buildHash: ${JSON.stringify(fakeHashB)}, startedAt: Date.now() }));
});
setTimeout(() => process.exit(0), 15000).unref();
`,
  );

  process.env.T3BROWSE_HOME = tmpRoot;
  process.env.T3BROWSE_PORT = String(legacyPort);
  process.env.T3BROWSE_TOKEN = testToken;
  fs.writeFileSync(
    path.join(tmpRoot, 'daemon.json'),
    JSON.stringify({ pid: process.pid, port: legacyPort, version: '0.1.0', startedAt: Date.now() }),
  );

  try {
    // 1. First call replaces legacy daemon (no buildHash) with fresh daemon reporting fakeHashB
    const h1 = await ensureDaemonRunning(stubBin);
    assert.equal(legacyShutdowns, 1, 'legacy daemon must be stopped once');
    assert.equal(h1.buildHash, fakeHashB);

    // 2. Subsequent calls from this "stale" client (in-memory APP_BUILD_HASH !== fakeHashB) MUST NOT respawn!
    const h2 = await ensureDaemonRunning(stubBin);
    const h3 = await ensureDaemonRunning(stubBin);
    assert.equal(h2.pid, h1.pid);
    assert.equal(h3.pid, h1.pid);
    const spawns = fs.readFileSync(spawnCountFile, 'utf8').trim().split('\n');
    assert.equal(spawns.length, 1, 'stale client + freshly built daemon must NOT loop-restart');

    // Cleanly shut down the stub daemon
    await fetch(`http://127.0.0.1:${legacyPort}/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${testToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => undefined);
  } finally {
    if (prevHome === undefined) delete process.env.T3BROWSE_HOME;
    else process.env.T3BROWSE_HOME = prevHome;
    if (prevPort === undefined) delete process.env.T3BROWSE_PORT;
    else process.env.T3BROWSE_PORT = prevPort;
    if (prevToken === undefined) delete process.env.T3BROWSE_TOKEN;
    else process.env.T3BROWSE_TOKEN = prevToken;
    legacySrv.closeAllConnections?.();
    legacySrv.close();
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Hybrid Quiet Mode runs reading, active screenshots, navigation, and DOM actions with ZERO debugger/CDP calls, escalates on demand, and fast auto-detaches idle CDP', async () => {
  const token = 'd'.repeat(64);
  const daemon = new T3BrowseDaemon({
    token,
    writeStateFile: false,
    cdpIdleDetachMs: 250,
    borrowedIdleDetachMs: 60_000,
    ownedIdleTtlMs: 60_000,
    daemonIdleShutdownMs: 0,
  });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  const scriptingOps = [];
  let cdpCalls = [];
  let detachCount = 0;

  // Upgrade mock extension to advertise scriptingOps: true and NEVER eagerly attach debugger on open/use
  const origConnect = ext.connect.bind(ext);
  ext.connect = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, {
        headers: { Origin: `chrome-extension://${PINNED_EXTENSION_ID}` },
      });
      ext.ws = ws;
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            token,
            extensionId: PINNED_EXTENSION_ID,
            version: '0.1.0',
            capabilities: { scopedTabs: true, debuggerConsent: true, scriptingOps: true },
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
          const p = msg.params || {};
          try {
            if (msg.method === 'tabs.open') {
              const tabId = ext.nextTabId++;
              const tab = {
                tabId,
                windowId: 1,
                index: ext.tabs.size,
                url: p.url || 'about:blank',
                title: 'Quiet Page',
                active: true,
                pinned: false,
                groupId: 777,
                groupTitle: p.task || 'Agent',
                groupColor: 'blue',
                ownership: 'owned',
                task: p.task || 'Agent',
                attached: false,
              };
              ext.tabs.set(tabId, tab);
              ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: tab }));
              return;
            }
            if (msg.method === 'tabs.navigate') {
              const tab = ext.tabs.get(Number(p.tabId));
              if (tab) tab.url = String(p.url);
              ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { tabId: p.tabId, url: p.url } }));
              return;
            }
            if (msg.method === 'tabs.captureVisible') {
              ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, base64: Buffer.from('quiet-jpg').toString('base64'), mimeType: 'image/jpeg' } }));
              return;
            }
            if (msg.method === 'scripting.op') {
              scriptingOps.push(p.op);
              const tab = ext.tabs.get(Number(p.tabId));
              let result;
              switch (p.op) {
                case 'pageInfo':
                  result = { readyState: 'complete', url: tab?.url || 'https://quiet.example/', title: 'Quiet Page', viewport: { w: 1200, h: 800, sx: 0, sy: 0 }, liveRefCount: 2, hasCrossOriginIframes: false };
                  break;
                case 'outline':
                  result = { url: tab?.url, title: 'Quiet Page', sectionCount: 1, text: '# Outline: Quiet Page\n\n[s1] main "Body"' };
                  break;
                case 'snapshot':
                  result = { url: tab?.url, title: 'Quiet Page', viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 800 }, refCount: 2, truncated: false, hasCrossOriginIframes: false, text: '# Quiet Page — https://quiet.example/\nviewport: 1200x800 | refs: 2\n\n[e1] input "Name"\n[e2] button "Go"' };
                  break;
                case 'text':
                case 'markdown':
                case 'html':
                case 'tables':
                case 'links':
                  result = { ok: true, text: `quiet-${p.op}-content`, totalChars: 20, offset: 0, nextOffset: null, hasMore: false };
                  break;
                case 'extract':
                  result = { ok: true, data: { title: 'Quiet Page' }, text: '{"title":"Quiet Page"}' };
                  break;
                case 'domClick':
                  if (p.args?.selector === '#alert-trigger') {
                    result = { ok: false, reason: 'needs_cdp_dialog', error: 'JS dialog' };
                  } else {
                    result = { ok: true, x: 50, y: 60, tagName: 'BUTTON', name: 'Go' };
                  }
                  break;
                case 'domHover':
                  result = { ok: true, x: 50, y: 60, tagName: 'BUTTON' };
                  break;
                case 'fill':
                  result = { ok: true, needsInsertText: false, tagName: 'INPUT' };
                  break;
                case 'select':
                  result = { ok: true, selectedText: 'Pro' };
                  break;
                case 'check':
                  result = { ok: true, checked: true };
                  break;
                case 'domDrag':
                  result = { ok: true, from: [10, 10], to: [100, 100] };
                  break;
                case 'scroll':
                  result = { ok: true, mode: 'window', target: 'window', dx: 0, dy: 400, scrollPos: 400, maxScroll: 1000, pct: 40, atEdge: null };
                  break;
                case 'waitCheck':
                  result = { matched: true };
                  break;
                case 'domPressKey':
                  result = { ok: true, needsCdp: false };
                  break;
                case 'resolveTarget':
                  result = { ok: true, x: 50, y: 60, docX: 50, docY: 60, width: 80, height: 30, tagName: 'BUTTON' };
                  break;
                default:
                  result = { ok: true };
              }
              ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
              return;
            }
            if (msg.method === 'debugger.send') {
              cdpCalls.push(p.method);
            }
            if (msg.method === 'debugger.detach') {
              detachCount++;
            }
            ext.handleRequest(msg);
          } catch (err) {
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: false, error: err.message }));
          }
        }
      });
      ws.on('error', reject);
    });

  void origConnect;
  try {
    await ext.connect();
    assert.equal(daemon.hasScriptingOps(), true);

    // 1. Open tab + ALL normal reads, active screenshot, navigation, DOM actions, and run() -> ZERO CDP calls!
    const opened = await daemon.handleTabs({ action: 'open', url: 'https://quiet.example/', task: 'Quiet Sprint' });
    const tabId = opened.tabId;
    await daemon.handleView({ tabId, mode: 'outline' });
    await daemon.handleView({ tabId, mode: 'snapshot' });
    await daemon.handleView({ tabId, mode: 'text' });
    await daemon.handleView({ tabId, mode: 'markdown' });
    await daemon.handleView({ tabId, mode: 'html' });
    await daemon.handleView({ tabId, mode: 'extract', schema: { title: 'h1' } });
    await daemon.handleView({ tabId, mode: 'tables' });
    await daemon.handleView({ tabId, mode: 'links' });
    const shot = await daemon.handleView({ tabId, mode: 'screenshot' });
    assert.ok(shot.image?.base64);
    await daemon.handleAct({
      tabId,
      steps: [
        { action: 'goto', url: 'https://quiet.example/next' },
        { action: 'fill', ref: 'e1', value: 'Wyatt' },
        { action: 'click', ref: 'e2' },
        { action: 'hover', ref: 'e2' },
        { action: 'select', selector: '#plan', value: 'Pro' },
        { action: 'check', selector: '#agree' },
        { action: 'scroll', direction: 'down' },
        { action: 'drag', selector: '#a', toSelector: '#b' },
        { action: 'press', key: 'Enter' },
        { action: 'wait', text: 'Done' },
      ],
      returnView: 'diff',
    });
    const runOut = await daemon.handleRun({
      tabId,
      code: `return { url: await page.url(), title: await page.title(), txt: await page.readPageText() };`,
    });
    assert.match(runOut.text, /quiet\.example\/next/);
    assert.equal(cdpCalls.length, 0, `Expected ZERO CDP calls in Quiet Mode, got: ${cdpCalls.join(', ')}`);
    assert.equal(ext.tabs.get(tabId).attached, false, 'Debugger must remain unattached in Quiet Mode');
    assert.ok(scriptingOps.includes('snapshot') && scriptingOps.includes('domClick') && scriptingOps.includes('fill'));

    // 2. A popup-approved action detaches before the tool returns.
    await daemon.handleAct({ tabId, steps: [{ action: 'click', selector: '#alert-trigger' }], returnView: 'none' });
    assert.ok(cdpCalls.includes('Input.dispatchMouseEvent'), 'needs_cdp_dialog must escalate to CDP');
    assert.equal(ext.tabs.get(tabId).attached, false);

    // Wait for fast auto-detach sweeper (~250ms idle + 500ms sweep tick)
    await new Promise((r) => setTimeout(r, 950));
    assert.ok(detachCount >= 1, 'Idle CDP debugger must auto-detach rapidly');
    assert.equal(ext.tabs.get(tabId).attached, false, 'Debugger should be detached after idle window');
    assert.equal(ext.tabs.has(tabId), true, 'Owned tab must stay open when CDP auto-detaches');

    // 3. Persistent CDP hold (network capture active) MUST NOT auto-detach until capture_stop!
    await daemon.handleManage({ action: 'capture_start', tabId, console: false, network: true });
    assert.equal(ext.tabs.get(tabId).attached, true);
    const prevDetachCount = detachCount;
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(detachCount, prevDetachCount, 'Must NOT auto-detach while network capture is active');
    assert.equal(ext.tabs.get(tabId).attached, true);

    // Stopping capture releases hold -> sweeper detaches on next idle cycle!
    await daemon.handleManage({ action: 'capture_stop', tabId, console: false, network: true });
    await new Promise((r) => setTimeout(r, 950));
    assert.ok(detachCount > prevDetachCount, 'Debugger must auto-detach once capture_stop releases hold');
    assert.equal(ext.tabs.get(tabId).attached, false);
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('daemon reports live activity messages over WS and surfaces safety status & protected tab labels', async () => {
  const token = 'e'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);
  const activities = [];

  await ext.connect();
  ext.ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString('utf8'));
    if (m.type === 'activity') activities.push(m);
  });

  // Patch mock status & tabs.list to expose paused + protected domain metadata
  const origHandle = ext.handleRequest.bind(ext);
  ext.handleRequest = (req) => {
    if (req.method === 'status') {
      ext.ws.send(
        JSON.stringify({
          type: 'response',
          id: req.id,
          ok: true,
          result: {
            connected: true,
            extensionId: PINNED_EXTENSION_ID,
            paused: true,
            protectedDomains: ['chase.com', '1password.com'],
            attachedTabIds: [],
            ownedTabIds: [],
            borrowedTabIds: [],
            taskGroups: [],
          },
        }),
      );
      return;
    }
    if (req.method === 'tabs.list') {
      const list = Array.from(ext.tabs.values()).map((t) => ({ ...t, protected: t.tabId === 10 }));
      ext.ws.send(JSON.stringify({ type: 'response', id: req.id, ok: true, result: list }));
      return;
    }
    origHandle(req);
  };

  try {
    const post = async (endpoint, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return res.json();
    };

    const st = await post('/tool/manage', { action: 'status', clientId: 'a1' });
    assert.match(st.text, /Safety: PAUSED/);
    assert.match(st.text, /protected domains: 2 \(chase\.com, 1password\.com\)/);

    const listed = await post('/tool/tabs', { action: 'list', clientId: 'a1' });
    assert.match(listed.text, /\[active,.*protected\]/);

    await post('/tool/tabs', { action: 'open', url: 'https://example.com', task: 'Demo', clientId: 'a1' });
    await post('/tool/view', { mode: 'outline', clientId: 'a1' });
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(activities.some((a) => a.label.includes('tabs open "Demo"')), 'must emit tabs activity to extension');
    assert.ok(activities.some((a) => a.label.includes('view outline') && typeof a.ms === 'number'), 'must emit view activity with latency');
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('Group 3 primitives: downloads tracking & waitForDownload, waitForResponse with temporary Network.enable cleanup, and redacted storage/cookies inspector', async () => {
  const token = 'f'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  let networkEnabledCalls = 0;
  let networkDisabledCalls = 0;
  let deletedCookies = [];
  const origHandleReq = ext.handleRequest.bind(ext);
  const origHandleCdp = ext.handleCdp.bind(ext);

  ext.handleRequest = (req) => {
    if (req.method === 'downloads.list') {
      ext.ws.send(
        JSON.stringify({
          type: 'response',
          id: req.id,
          ok: true,
          result: [
            {
              id: 7,
              url: 'https://example.com/files/report.csv',
              filename: 'C:\\Users\\test\\Downloads\\report.csv',
              mime: 'text/csv',
              state: 'complete',
              totalBytes: 4096,
              startTime: '2026-12-17T01:00:00Z',
            },
          ],
        }),
      );
      return;
    }
    origHandleReq(req);
  };

  ext.handleCdp = (tabId, method, params) => {
    if (method === 'Network.enable') networkEnabledCalls++;
    if (method === 'Network.disable') {
      networkDisabledCalls++;
      return {};
    }
    if (method === 'Network.getResponseBody') {
      return { body: JSON.stringify({ saved: true, api_key: 'secret-key-val', count: 3 }), base64Encoded: false };
    }
    if (method === 'Network.getCookies') {
      return {
        cookies: [
          { name: '__Secure-session', value: 'super-secret-cookie', domain: 'example.com', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' },
          { name: 'ui_theme', value: 'dark', domain: 'example.com', path: '/', httpOnly: false, secure: true },
        ],
      };
    }
    if (method === 'Network.deleteCookies') {
      deletedCookies.push(params);
      return {};
    }
    if (method === 'Runtime.evaluate' && String(params.expression || '').includes('__t3bRunOp("storage"')) {
      if (String(params.expression || '').includes('"storageOp":"clear"')) {
        return { result: { value: { ok: true, origin: 'https://example.com', clearedLocal: 2, clearedSession: 1 } } };
      }
      return {
        result: {
          value: {
            ok: true,
            origin: 'https://example.com',
            localStorage: [
              { key: 'theme', value: 'dark', length: 4 },
              { key: 'auth_token', value: 'raw-auth-token-999', length: 18 },
            ],
            sessionStorage: [{ key: 'draft', value: 'hello', length: 5 }],
          },
        },
      };
    }
    return origHandleCdp(tabId, method, params);
  };

  try {
    await ext.connect();

    // 1. view mode:"downloads" works globally even before selecting a tab
    const dlList = await daemon.handleView({ mode: 'downloads', clientId: 'g3' });
    assert.match(dlList.text, /#7 \[complete\] report\.csv \(4\.0 KB, text\/csv\)/);

    const open = await daemon.handleTabs({ action: 'open', url: 'https://example.com/app', task: 'G3', clientId: 'g3' });
    const tabId = open.tabId;

    // 2. waitForDownload resolves when download.changed transitions to complete
    setTimeout(() => {
      ext.emitEvent('download.created', {
        id: 8,
        url: 'https://example.com/export.pdf',
        filename: 'C:\\Users\\test\\Downloads\\export.pdf',
        state: 'in_progress',
        totalBytes: 20480,
      });
      setTimeout(() => {
        ext.emitEvent('download.changed', {
          id: 8,
          url: 'https://example.com/export.pdf',
          filename: 'C:\\Users\\test\\Downloads\\export.pdf',
          mime: 'application/pdf',
          state: 'complete',
          totalBytes: 20480,
        });
      }, 30);
    }, 25);

    const dlWait = await daemon.handleAct({
      tabId,
      steps: [{ action: 'wait', download: '.pdf', timeoutMs: 2000 }],
      returnView: 'none',
      clientId: 'g3',
    });
    assert.match(dlWait.text, /download complete #8: export\.pdf \(20\.0 KB\)/);

    // 3. waitForResponse temporarily enables Network, matches response + redacts body, then disables Network cleanly!
    setTimeout(() => {
      ext.emitEvent('cdp', {
        tabId,
        method: 'Network.requestWillBeSent',
        params: {
          requestId: 'req-save-1',
          type: 'Fetch',
          request: { method: 'POST', url: 'https://example.com/api/save', headers: {} },
        },
      });
      ext.emitEvent('cdp', {
        tabId,
        method: 'Network.responseReceived',
        params: {
          requestId: 'req-save-1',
          response: { status: 201, statusText: 'Created', mimeType: 'application/json', headers: {} },
        },
      });
      ext.emitEvent('cdp', {
        tabId,
        method: 'Network.loadingFinished',
        params: { requestId: 'req-save-1' },
      });
    }, 35);

    const respWait = await daemon.handleAct({
      tabId,
      steps: [{ action: 'wait', responseUrl: '/api/save', status: 201, method: 'POST', includeBody: true, timeoutMs: 2000 }],
      returnView: 'none',
      clientId: 'g3',
    });
    assert.match(respWait.text, /wait response POST 201/);
    assert.match(respWait.text, /"saved":true/);
    assert.match(respWait.text, /\[REDACTED\]/);
    assert.doesNotMatch(respWait.text, /secret-key-val/);
    assert.equal(networkEnabledCalls, 1, 'waitForResponse must auto-enable Network.enable');
    assert.equal(networkDisabledCalls, 1, 'waitForResponse must clean up temporary Network.disable so 5s auto-detach works');
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), false);

    // 4. Site storage & cookies inspector redacts sensitive keys & cookies while preserving safe values, and supports clear
    const storeRead = await daemon.handleManage({ action: 'storage', tabId, storageType: 'all', clientId: 'g3' });
    assert.match(storeRead.text, /theme = dark/);
    assert.match(storeRead.text, /auth_token = \[REDACTED\]/);
    assert.doesNotMatch(storeRead.text, /raw-auth-token-999/);
    assert.match(storeRead.text, /__Secure-session = \[REDACTED\] \(len=19\) \[HttpOnly,Secure,SameSite=Lax\]/);
    assert.doesNotMatch(storeRead.text, /super-secret-cookie/);
    assert.match(storeRead.text, /ui_theme = dark/);

    const storeClear = await daemon.handleManage({ action: 'storage', tabId, storageOp: 'clear', storageType: 'cookies', key: 'ui_theme', clientId: 'g3' });
    assert.match(storeClear.text, /cleared 1 cookie/);
    assert.equal(deletedCookies.length, 1);
    assert.equal(deletedCookies[0].name, 'ui_theme');

    // 5. run() sandbox exposes page.downloads() and page.storage()
    const runRes = await daemon.handleRun({
      tabId,
      code: `return { dl: await page.downloads(), st: await page.storage({ type: 'localStorage' }) };`,
      clientId: 'g3',
    });
    assert.match(runRes.text, /report\.csv/);
    assert.match(runRes.text, /theme = dark/);
    assert.doesNotMatch(runRes.text, /raw-auth-token-999/);
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('Quiet Mode cross-origin iframes run snapshot, text, markdown, fill, select, click, and scroll with ZERO CDP calls while escalating canvas/contentEditable clicks', async () => {
  const token = '1'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  const cdpCalls = [];
  const frameOps = [];
  ext.connect = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, {
        headers: { Origin: `chrome-extension://${PINNED_EXTENSION_ID}` },
      });
      ext.ws = ws;
      ws.on('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            token,
            extensionId: PINNED_EXTENSION_ID,
            version: '0.1.0',
            capabilities: { scopedTabs: true, debuggerConsent: true, scriptingOps: true, scriptingFrames: true },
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
          const p = msg.params || {};
          if (msg.method === 'tabs.open') {
            const tabId = ext.nextTabId++;
            const tab = {
              tabId,
              windowId: 1,
              index: 1,
              url: p.url,
              title: 'Shop',
              active: true,
              pinned: false,
              groupId: 901,
              groupTitle: p.task,
              ownership: 'owned',
              task: p.task,
              attached: false,
            };
            ext.tabs.set(tabId, tab);
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: tab }));
            return;
          }
          if (msg.method === 'scripting.listFrames') {
            ws.send(
              JSON.stringify({
                type: 'response',
                id: msg.id,
                ok: true,
                result: [
                  { frameId: 5, parentFrameId: 0, url: 'https://googleads.g.doubleclick.net/ads' },
                  { frameId: 9, parentFrameId: 0, url: 'https://pay.stripe.com/embed' },
                ],
              }),
            );
            return;
          }
          if (msg.method === 'scripting.op') {
            frameOps.push({ frameId: p.frameId ?? 0, op: p.op });
            let result;
            if (p.frameId === 9) {
              if (p.op === 'snapshot') {
                result = {
                  url: 'https://pay.stripe.com/embed',
                  title: 'Stripe',
                  viewport: { width: 320, height: 180, scrollX: 0, scrollY: 0, scrollHeight: 180 },
                  refStart: 2,
                  refEnd: 4,
                  refCount: 3,
                  truncated: false,
                  bodyLines: ['[e2] input "Card"', '[e3] select "Country"', '[e4] button "Pay"'],
                  text: '# Stripe\n\n[e2] input "Card"',
                };
              } else if (p.op === 'text') {
                result = { ok: true, text: '# Stripe\n\nSecure embedded payment widget' };
              } else if (p.op === 'markdown') {
                result = { ok: true, text: '# Stripe\n\n## Embedded Payment' };
              } else if (p.op === 'fill') {
                result = { ok: true, needsInsertText: false };
              } else if (p.op === 'select') {
                result = { ok: true, selectedText: 'Canada' };
              } else if (p.op === 'domClick') {
                result = { ok: true, x: 40, y: 20, tagName: 'BUTTON', name: 'Pay' };
              } else if (p.op === 'scroll') {
                result = { ok: true, mode: 'container', target: 'div.pay', dx: 0, dy: 120, scrollPos: 120, maxScroll: 300, pct: 40, atEdge: null };
              } else {
                result = { ok: true };
              }
            } else {
              if (p.op === 'pageInfo') {
                result = { readyState: 'complete', url: 'https://shop.example/', title: 'Shop', viewport: { w: 1200, h: 800, sx: 0, sy: 0 }, liveRefCount: 1, hasCrossOriginIframes: true };
              } else if (p.op === 'snapshot') {
                result = {
                  url: 'https://shop.example/',
                  title: 'Shop',
                  viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 800 },
                  refStart: 1,
                  refEnd: 1,
                  refCount: 1,
                  truncated: false,
                  hasCrossOriginIframes: true,
                  bodyLines: ['[e1] button "Help"', '<cross-origin-iframe "https://pay.stripe.com/embed">'],
                  text: '# Shop — https://shop.example/\nviewport: 1200x800 | refs: 1\n\n[e1] button "Help"\n<cross-origin-iframe "https://pay.stripe.com/embed">',
                };
              } else if (p.op === 'text') {
                result = { ok: true, url: 'https://shop.example/', text: '# Shop — https://shop.example/\n\nMain shop summary', hasMore: false };
              } else if (p.op === 'markdown') {
                result = { ok: true, url: 'https://shop.example/', text: '# Shop — https://shop.example/\n\n## Shop', hasMore: false };
              } else if (p.op === 'domClick' && p.args?.selector === 'canvas#board') {
                result = { ok: false, reason: 'needs_cdp_trusted', error: 'Canvas requires CDP' };
              } else if (p.op === 'resolveTarget') {
                result = { ok: true, x: 200, y: 150, width: 400, height: 300, tagName: 'CANVAS' };
              } else {
                result = { ok: true };
              }
            }
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result }));
            return;
          }
          if (msg.method === 'debugger.send') cdpCalls.push(p.method);
          ext.handleRequest(msg);
        }
      });
      ws.on('error', reject);
    });

  try {
    await ext.connect();
    const open = await daemon.handleTabs({ action: 'open', url: 'https://shop.example/', task: 'QuietFrame' });
    const tabId = open.tabId;

    // 1. Cross-origin iframe snapshot + text + markdown + actions all run with ZERO CDP calls!
    const snap = await daemon.handleView({ tabId, mode: 'snapshot' });
    assert.match(snap.text, /\[e4\] button "Pay"/);
    assert.equal(frameOps.some((o) => o.frameId === 5), false, 'ad iframe must be skipped');

    const txt = await daemon.handleView({ tabId, mode: 'text' });
    assert.match(txt.text, /--- iframe: pay\.stripe\.com ---/);
    assert.match(txt.text, /Secure embedded payment widget/);

    const md = await daemon.handleView({ tabId, mode: 'markdown' });
    assert.match(md.text, /--- iframe: pay\.stripe\.com ---/);
    assert.match(md.text, /Embedded Payment/);

    const actRes = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'fill', ref: 'e2', value: '4242' },
        { action: 'select', ref: 'e3', value: 'Canada' },
        { action: 'click', ref: 'e4' },
        { action: 'scroll', ref: 'e4', direction: 'down' },
      ],
      returnView: 'none',
    });
    assert.match(actRes.text, /fill e2.*in iframe pay\.stripe\.com/);
    assert.match(actRes.text, /select e3.*in iframe pay\.stripe\.com/);
    assert.match(actRes.text, /click e4.*in iframe pay\.stripe\.com/);
    assert.match(actRes.text, /scroll down.*in iframe pay\.stripe\.com/);
    assert.equal(cdpCalls.length, 0, `Expected ZERO CDP calls for quiet cross-origin iframe flow, got: ${cdpCalls.join(', ')}`);

    // 2. Canvas/contentEditable click automatically escalates to CDP without failing
    await daemon.handleAct({ tabId, steps: [{ action: 'click', selector: 'canvas#board' }], returnView: 'none' });
    assert.ok(cdpCalls.includes('Input.dispatchMouseEvent'), 'needs_cdp_trusted must escalate seamlessly to CDP');
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('Push 3 primitives: storage set (localStorage/cookies with redaction) and CDP Fetch route mocking/blocking with Fetch.disable cleanup', async () => {
  const token = '2'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  const fetchCalls = [];
  const cookieSets = [];
  const origHandleCdp = ext.handleCdp.bind(ext);
  ext.handleCdp = (tabId, method, params) => {
    if (method.startsWith('Fetch.')) {
      fetchCalls.push({ method, params });
      return {};
    }
    if (method === 'Network.setCookie') {
      cookieSets.push(params);
      return { success: true };
    }
    if (method === 'Runtime.evaluate' && String(params.expression || '').includes('__t3bRunOp("storage"')) {
      return { result: { value: { ok: true, origin: 'https://example.com', setLocal: 'feature_flag' } } };
    }
    return origHandleCdp(tabId, method, params);
  };

  try {
    await ext.connect();
    const open = await daemon.handleTabs({ action: 'open', url: 'https://example.com/app', task: 'P3' });
    const tabId = open.tabId;

    // 1. storage set (localStorage + cookie, with secret redaction in confirmation text!)
    const setLocal = await daemon.handleManage({
      action: 'storage',
      tabId,
      storageOp: 'set',
      storageType: 'localStorage',
      key: 'feature_flag',
      value: 'v2',
    });
    assert.match(setLocal.text, /localStorage: set feature_flag = v2/);

    const setCookie = await daemon.handleManage({
      action: 'storage',
      tabId,
      storageOp: 'set',
      storageType: 'cookies',
      key: 'auth_token',
      value: 'super-secret-value-123',
    });
    assert.match(setCookie.text, /cookies: set auth_token = \[REDACTED\]/);
    assert.doesNotMatch(setCookie.text, /super-secret-value-123/);
    assert.equal(cookieSets.length, 1);
    assert.equal(cookieSets[0].name, 'auth_token');
    assert.equal(cookieSets[0].value, 'super-secret-value-123');

    // 2. route add validates required block or mock status/body
    await assert.rejects(
      () => daemon.handleManage({ action: 'route', tabId, routeOp: 'add', urlPattern: '/api/empty' }),
      /block: true.*status.*body/i,
    );

    // 3. route add (mock + block) enables Fetch.enable and holds CDP open
    await daemon.handleManage({
      action: 'route',
      tabId,
      routeOp: 'add',
      urlPattern: '/api/config',
      status: 200,
      body: '{"beta":true}',
      headers: { 'content-type': 'application/vnd.custom+json', 'X-Mock': '1' },
    });
    await daemon.handleManage({
      action: 'route',
      tabId,
      routeOp: 'add',
      urlPattern: '*://tracker.example/*',
      block: true,
    });
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), true);
    const enableCall = fetchCalls.filter((c) => c.method === 'Fetch.enable').pop();
    assert.deepEqual(enableCall.params.patterns, [
      { urlPattern: '*/api/config*' },
      { urlPattern: '*://tracker.example/*' },
    ]);

    // 4. Fetch.requestPaused fulfills mock (with case-insensitive Content-Type dedup), blocks tracker, and continues unmatched URLs cleanly
    ext.emitEvent('cdp', {
      tabId,
      method: 'Fetch.requestPaused',
      params: { requestId: 'p1', request: { url: 'https://example.com/api/config?v=1' } },
    });
    ext.emitEvent('cdp', {
      tabId,
      method: 'Fetch.requestPaused',
      params: { requestId: 'p2', request: { url: 'https://tracker.example/pixel.gif' } },
    });
    ext.emitEvent('cdp', {
      tabId,
      method: 'Fetch.requestPaused',
      params: { requestId: 'p3', request: { url: 'https://example.com/static/app.js' } },
    });
    await new Promise((r) => setTimeout(r, 40));

    const fulfill = fetchCalls.find((c) => c.method === 'Fetch.fulfillRequest' && c.params.requestId === 'p1');
    assert.ok(fulfill);
    assert.equal(fulfill.params.responseCode, 200);
    assert.equal(Buffer.from(fulfill.params.body, 'base64').toString('utf8'), '{"beta":true}');
    const ctHeaders = fulfill.params.responseHeaders.filter((h) => h.name.toLowerCase() === 'content-type');
    assert.equal(ctHeaders.length, 1, 'must not emit duplicate Content-Type headers');
    assert.equal(ctHeaders[0].value, 'application/vnd.custom+json');

    const fail = fetchCalls.find((c) => c.method === 'Fetch.failRequest' && c.params.requestId === 'p2');
    assert.ok(fail);
    assert.equal(fail.params.errorReason, 'BlockedByClient');

    const cont = fetchCalls.find((c) => c.method === 'Fetch.continueRequest' && c.params.requestId === 'p3');
    assert.ok(cont);

    const listed = await daemon.handleManage({ action: 'route', tabId, routeOp: 'list' });
    assert.match(listed.text, /\[MOCK 200\] \/api\/config \(hits: 1\)/);
    assert.match(listed.text, /\[BLOCK\] \*:\/\/tracker\.example\/\* \(hits: 1\)/);

    // 4. Clearing all routes calls Fetch.disable and releases persistent CDP hold
    const cleared = await daemon.handleManage({ action: 'route', tabId, routeOp: 'clear' });
    assert.match(cleared.text, /Cleared 2 route\(s\)/);
    assert.ok(fetchCalls.some((c) => c.method === 'Fetch.disable'));
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), false);
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('Push 4 safety controls: human-only /safety/* endpoints, presets, last-10 actionLog cap, and zero MCP/sandbox exposure', async () => {
  const token = '3'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);

  let paused = false;
  let protectedDomains = [];
  let actionLog = [];

  const ext = new MockChromeExtension(port, token);
  ext.connect = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`, {
        headers: { Origin: `chrome-extension://${PINNED_EXTENSION_ID}` },
      });
      ext.ws = ws;
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token, extensionId: PINNED_EXTENSION_ID, version: '0.1.0', capabilities: { scopedTabs: true, debuggerConsent: true } }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'hello_ack') {
          resolve();
          return;
        }
        if (msg.type === 'activity') {
          actionLog = [{ label: msg.label, ms: msg.ms, ts: msg.ts }, ...actionLog].slice(0, 10);
          return;
        }
        if (msg.type === 'request') {
          const p = msg.params || {};
          if (msg.method === 'safety.get') {
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, paused, protectedDomains: [...protectedDomains], actionLog: [...actionLog] } }));
            return;
          }
          if (msg.method === 'safety.setPaused') {
            paused = Boolean(p.paused);
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, paused, protectedDomains: [...protectedDomains] } }));
            return;
          }
          if (msg.method === 'safety.addProtected') {
            const norm = String(p.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
            if (!protectedDomains.includes(norm)) protectedDomains = [...protectedDomains, norm].sort();
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, domain: norm, added: [norm], paused, protectedDomains: [...protectedDomains] } }));
            return;
          }
          if (msg.method === 'safety.removeProtected') {
            const target = String(p.domain || '').toLowerCase();
            const existed = protectedDomains.includes(target);
            protectedDomains = protectedDomains.filter((d) => d !== target);
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, removed: existed ? target : undefined, paused, protectedDomains: [...protectedDomains] } }));
            return;
          }
          if (msg.method === 'safety.applyPresets') {
            const presets = ['1password.com', 'bitwarden.com', 'chase.com'];
            const added = presets.filter((d) => !protectedDomains.includes(d));
            protectedDomains = Array.from(new Set([...protectedDomains, ...presets])).sort();
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true, added, paused, protectedDomains: [...protectedDomains] } }));
            return;
          }
          ext.handleRequest(msg);
        }
      });
      ws.on('error', reject);
    });

  const api = async (pathStr, method = 'GET', body, extraHeaders = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathStr}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    await ext.connect();

    // 1. Auth & browser Origin enforcement on /safety/*
    const noAuth = await fetch(`http://127.0.0.1:${port}/safety/status`);
    assert.equal(noAuth.status, 401);
    const badOrigin = await api('/safety/status', 'GET', undefined, { Origin: 'https://evil.example' });
    assert.equal(badOrigin.status, 403);

    // 2. Human CLI /safety/pause & /safety/protect flow
    const pausedRes = await api('/safety/pause', 'POST', { paused: true });
    assert.equal(pausedRes.status, 200);
    assert.equal(pausedRes.json.paused, true);

    const addRes = await api('/safety/protect', 'POST', { op: 'add', domain: 'mybank.example' });
    assert.equal(addRes.status, 200);
    assert.ok(addRes.json.protectedDomains.includes('mybank.example'));

    const presetRes = await api('/safety/protect', 'POST', { op: 'preset' });
    assert.equal(presetRes.status, 200);
    assert.ok(presetRes.json.protectedDomains.includes('chase.com'));
    assert.ok(presetRes.json.protectedDomains.includes('1password.com'));

    const rmRes = await api('/safety/protect', 'POST', { op: 'remove', domain: 'mybank.example' });
    assert.equal(rmRes.status, 200);
    assert.equal(rmRes.json.removed, 'mybank.example');
    assert.equal(rmRes.json.protectedDomains.includes('mybank.example'), false);

    const resumedRes = await api('/safety/pause', 'POST', { paused: false });
    assert.equal(resumedRes.status, 200);
    assert.equal(resumedRes.json.paused, false);

    // 3. Emit 12 tool actions -> rolling actionLog caps cleanly at 10 newest entries
    const opened = await api('/tool/tabs', 'POST', { action: 'open', url: 'https://example.com', task: 'Audit' });
    const tabId = opened.json.tabId;
    for (let i = 0; i < 12; i++) {
      assert.equal((await api('/tool/view', 'POST', { tabId, mode: 'outline' })).status, 200);
    }
    await new Promise((r) => setTimeout(r, 30));
    const statusAfter = await api('/safety/status');
    assert.equal(statusAfter.json.actionLog.length, 10, 'actionLog must cap at 10 entries');
    assert.match(statusAfter.json.actionLog[0].label, /view outline/);

    // 4. Security boundary: MCP tools (all profiles) & run sandbox MUST NOT expose pause/resume/protect controls
    for (const profile of ['standard', 'ultra', 'granular']) {
      const mcp = await queryMcpTools(['--tools', profile]);
      const tools = mcp.listRes.result.tools;
      const toolNames = tools.map((t) => t.name);
      assert.equal(toolNames.some((n) => /pause|resume|protect|safety/i.test(n)), false, `MCP ${profile} must not expose safety tools`);
      const manageTool = tools.find((t) => t.name === 'manage');
      if (manageTool) {
        const manageActions = manageTool.inputSchema?.properties?.action?.enum ?? [];
        assert.equal(manageActions.some((a) => /pause|resume|protect|safety/i.test(a)), false);
      }
    }

    const sandboxKeys = await daemon.handleRun({
      tabId,
      code: 'return { page: Object.keys(page), tabs: Object.keys(tabs) };',
    });
    assert.doesNotMatch(sandboxKeys.text, /pause|resume|protect|safety/i);
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('act pre-arms dialog steps in either order ([dialog, click] and [click, dialog]) without leaking across batches', async () => {
  const token = '4'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  const handledDialogs = [];
  const origHandleCdp = ext.handleCdp.bind(ext);
  ext.handleCdp = (tabId, method, params) => {
    if (method === 'Page.handleJavaScriptDialog') {
      handledDialogs.push(params);
      return {};
    }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      // Simulate synchronous JS dialog opening during click
      ext.emitEvent('cdp', {
        tabId,
        method: 'Page.javascriptDialogOpening',
        params: { type: 'prompt', message: 'Enter code', defaultPrompt: '' },
      });
      return {};
    }
    return origHandleCdp(tabId, method, params);
  };

  try {
    await ext.connect();
    const opened = await daemon.handleTabs({ action: 'open', url: 'https://example.com', task: 'DlgOrder' });
    const tabId = opened.tabId;

    // 1. Playwright-style [dialog, click] order
    const preOrder = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'dialog', accept: true, promptText: 'PRE-42' },
        { action: 'click', selector: '#promptBtn' },
      ],
      returnView: 'none',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(preOrder.text, /dialog pre-armed \(accept\)/);
    assert.match(preOrder.text, /dialog accepted \(handled inline\)/);
    assert.equal(handledDialogs.length, 1);
    assert.equal(handledDialogs[0].promptText, 'PRE-42');

    // 2. Natural [click, dialog] order still works identically
    const postOrder = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'click', selector: '#promptBtn' },
        { action: 'dialog', accept: false },
      ],
      returnView: 'none',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(postOrder.text, /dialog dismissed \(handled inline\)/);
    assert.equal(handledDialogs.length, 2);
    assert.equal(handledDialogs[1].accept, false);

    // 3. Multi-step [dialog, wait, click] keeps pre-arm across intermediate steps & clears on batch exit
    const multiOrder = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'dialog', accept: true, promptText: 'MULTI-7' },
        { action: 'wait', ms: 10 },
        { action: 'click', selector: '#promptBtn' },
      ],
      returnView: 'none',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.match(multiOrder.text, /dialog accepted \(handled inline\)/);
    assert.equal(handledDialogs.length, 3);
    assert.equal(handledDialogs[2].promptText, 'MULTI-7');
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('standalone lightweight dist/mcp.mjs entrypoint boots cleanly and is <15% the size of dist/bin.mjs', async () => {
  const mcpPath = path.resolve(__dirname, '..', 'dist', 'mcp.mjs');
  assert.equal(fs.existsSync(mcpPath), true, 'dist/mcp.mjs must exist after build');
  const binSize = fs.statSync(binPath).size;
  const mcpSize = fs.statSync(mcpPath).size;
  assert.ok(mcpSize < binSize * 0.15, `expected dist/mcp.mjs (${mcpSize}B) < 15% of dist/bin.mjs (${binSize}B)`);

  const child = spawn(process.execPath, [mcpPath, '--tools', 'ultra'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const l of lines) if (l.trim()) responses.push(JSON.parse(l));
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const wait = async (id) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const hit = responses.find((r) => r.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout waiting for id=${id}`);
  };
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'thin-test', version: '1.0' } },
    });
    const init = await wait(1);
    assert.equal(init.result.serverInfo.name, 't3browse');
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const list = await wait(2);
    assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['run', 'tabs']);
  } finally {
    child.stdin.end();
    await Promise.race([
      new Promise((r) => child.on('exit', r)),
      new Promise((r) => setTimeout(() => { child.kill(); r(); }, 1000)),
    ]);
  }
});

test('manage status waits briefly on cold daemon boot instead of falsely reporting NOT CONNECTED', async () => {
  const token = '5'.repeat(64);
  const daemon = new T3BrowseDaemon({ token, writeStateFile: false, daemonIdleShutdownMs: 0, statusWaitMs: 1500 });
  const port = await daemon.start(0);
  const ext = new MockChromeExtension(port, token);

  try {
    // Connect Chrome extension 180ms AFTER manage({ action: "status" }) is called
    setTimeout(() => {
      void ext.connect();
    }, 180);

    const st = await daemon.handleManage({ action: 'status', clientId: 'cold-status' });
    assert.match(st.text, /Extension: connected/);
    assert.equal(st.data.extension.connected, true);
  } finally {
    ext.close();
    await daemon.stop();
  }
});

test('daemon stays resident by default (0ms idle shutdown) and honors T3BROWSE_IDLE_SHUTDOWN_MS override', async () => {
  const prevEnv = process.env.T3BROWSE_IDLE_SHUTDOWN_MS;
  try {
    delete process.env.T3BROWSE_IDLE_SHUTDOWN_MS;
    const resident = new T3BrowseDaemon({ token: '6'.repeat(64), writeStateFile: false });
    assert.equal(resident.daemonIdleShutdownMs, 0);

    process.env.T3BROWSE_IDLE_SHUTDOWN_MS = '60000';
    const override = new T3BrowseDaemon({ token: '6'.repeat(64), writeStateFile: false });
    assert.equal(override.daemonIdleShutdownMs, 60000);

    // Built extension background bundle must contain staggered keepalive alarm scheduling
    const bgSrc = fs.readFileSync(path.resolve('dist/extension/background.js'), 'utf8');
    assert.match(bgSrc, /t3browse-keepalive/);
    assert.match(bgSrc, /delayInMinutes/);
  } finally {
    if (prevEnv === undefined) delete process.env.T3BROWSE_IDLE_SHUTDOWN_MS;
    else process.env.T3BROWSE_IDLE_SHUTDOWN_MS = prevEnv;
  }
});
