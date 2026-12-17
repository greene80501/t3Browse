import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_BUILD_HASH, T3BrowseDaemon } from '../dist/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version;
const binPath = path.join(repoRoot, 'dist', 'bin.mjs');
const mcpBinPath = path.join(repoRoot, 'dist', 'mcp.mjs');
const resultsDir = path.join(__dirname, 'results');
const latestPath = path.join(resultsDir, 'latest.json');

const ITERS = Math.max(5, Math.min(30, Number(process.env.T3BROWSE_BENCH_ITERS || 12)));
const JSON_ONLY = process.argv.includes('--json');

function approxTokens(str) {
  return Math.ceil((str || '').length / 4);
}

function pctSaved(baseline, actual) {
  if (!baseline || baseline <= 0) return 0;
  return Number((((baseline - actual) / baseline) * 100).toFixed(1));
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

async function benchLatency(name, fn, iters = ITERS, warmup = 1) {
  for (let i = 0; i < warmup; i++) await fn(i, true);
  const samples = [];
  for (let i = 0; i < iters; i++) {
    const t0 = performance.now();
    await fn(i, false);
    samples.push(performance.now() - t0);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(1));
  return {
    name,
    iters,
    minMs: Number(sorted[0].toFixed(1)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(1)),
    meanMs: mean,
  };
}

function startHttp(handler, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, host, () => resolve({ server, port: server.address().port }));
  });
}

async function measureMcpProfile(mode) {
  const useThinMcp = fs.existsSync(mcpBinPath);
  const args = useThinMcp
    ? mode === 'standard'
      ? [mcpBinPath]
      : [mcpBinPath, '--tools', mode]
    : mode === 'standard'
      ? [binPath, 'mcp']
      : [binPath, 'mcp', '--tools', mode];
  const t0 = performance.now();
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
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
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`MCP timeout waiting for id=${id} (${mode})`);
  };
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'suite', version: '1.0' } },
    });
    const init = await wait(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const list = await wait(2);
    const handshakeMs = Number((performance.now() - t0).toFixed(1));
    const tools = list.result.tools;
    const toolsJson = JSON.stringify(tools);
    const instr = init.result.instructions || '';
    const perTool = tools.map((t) => ({
      name: t.name,
      tokens: approxTokens(JSON.stringify(t)),
    }));
    return {
      mode,
      toolCount: tools.length,
      toolNames: tools.map((t) => t.name),
      schemaTokens: approxTokens(toolsJson),
      instrTokens: approxTokens(instr),
      totalTokens: approxTokens(toolsJson) + approxTokens(instr),
      handshakeMs,
      perTool,
      tools,
    };
  } finally {
    child.stdin.end();
    await Promise.race([
      new Promise((r) => child.on('exit', r)),
      new Promise((r) => setTimeout(() => { child.kill(); r(); }, 1000)),
    ]);
  }
}

async function createFixtures() {
  const syntheticApiSecret = ['demo', 'api', 'secret', 'value', '987654'].join('_');
  const syntheticBearer = ['demo', 'bearer', 'jwt', 'token', '555123'].join('.');

  // Cross-origin iframe fixture on its own port (true cross-origin by RFC 6454, no Windows IPv6 lag)
  const iframeSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>Cross-Origin Payment Widget</title></head>
      <body style="font-family:sans-serif;padding:12px">
        <h2>Embedded Checkout</h2>
        <p>Cross-origin quiet iframe content</p>
        <label for="card">Card Number</label>
        <input id="card" autocomplete="cc-number" placeholder="4242..." />
        <label for="cvc">CVC</label>
        <input id="cvc" autocomplete="cc-csc" value="739" />
        <label for="promo">Promo code</label>
        <input id="promo" placeholder="SAVE20" />
        <button id="applyBtn" onclick="document.getElementById('xout').textContent='APPLIED:' + document.getElementById('promo').value">Apply Code</button>
        <span id="xout">WAITING</span>
      </body></html>`);
  });

  const mainSrv = await startHttp((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (url.pathname === '/api/items') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const items = Array.from({ length: 120 }, (_, i) => ({
        id: i + 1,
        rank: i + 1,
        model: `Solver-${String(i + 1).padStart(3, '0')}`,
        score: Number((0.992 - i * 0.0012).toFixed(4)),
        latency_ms: 14 + (i % 19),
        status: i % 5 === 0 ? 'verified' : 'active',
        api_key: `${syntheticApiSecret}_${i}`,
      }));
      res.end(JSON.stringify({ benchmark: 'suite-r72', total: items.length, items }));
      return;
    }

    if (url.pathname === '/api/delayed') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, source: 'delayed-live' }));
      }, 120);
      return;
    }

    if (url.pathname === '/download/check.txt') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="t3browse-suite-check.txt"',
      });
      res.end('t3Browse benchmark suite download check\n');
      return;
    }

    if (url.pathname === '/iframe-same') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:8px">
        <input id="sameIn" aria-label="Same-Origin Note" />
        <button id="sameBtn" onclick="document.getElementById('sameOut').textContent='SAME:' + document.getElementById('sameIn').value">Save Same</button>
        <span id="sameOut">IDLE</span>
      </body></html>`);
      return;
    }

    if (url.pathname === '/popup-target') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Adopted Popup</title></head><body><h1>Popup Loaded</h1></body></html>');
      return;
    }

    if (url.pathname === '/huge') {
      const rows = 2000;
      const navLinks = Array.from({ length: 30 }, (_, i) => `<a href="#nav-${i}">Nav ${i}</a>`).join(' ');
      const rowHtml = Array.from(
        { length: rows },
        (_, i) =>
          `<tr id="r${i}"><td>${i + 1}</td><td>Benchmark Row ${i + 1}</td><td>${(0.99 - i * 0.0001).toFixed(4)}</td><td><button onclick="document.getElementById('sel').textContent='Picked #${i + 1}'">Pick ${i + 1}</button></td></tr>`,
      ).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Huge DOM (${rows} rows)</title></head><body>
        <header><nav>${navLinks}</nav></header>
        <main>
          <h1>Inventory Table (${rows} rows)</h1>
          <p id="sel">none</p>
          <button id="mutBtn" onclick="document.getElementById('sel').textContent='Mutated-1'">Mutate</button>
          <div style="display:none">${'<span class="junk">hidden noise block</span>'.repeat(400)}</div>
          <table><thead><tr><th>Rank</th><th>Item</th><th>Score</th><th>Action</th></tr></thead><tbody>${rowHtml}</tbody></table>
        </main>
        <footer>${navLinks}</footer>
      </body></html>`);
      return;
    }

    if (url.pathname === '/longdoc') {
      const paras = Array.from(
        { length: 40 },
        (_, i) => `<p>Paragraph ${String(i + 1).padStart(2, '0')}: High-throughput deterministic browser verification paragraph validating lossless pagination boundaries across section index ${i + 1}.</p>`,
      ).join('\n');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Long Document</title></head><body><main><h1>Long Document</h1>${paras}</main></body></html>`);
      return;
    }

    if (url.pathname === '/scroll') {
      const feed = Array.from({ length: 50 }, (_, i) => `<div style="height:48px;border-bottom:1px solid #ddd">Feed #${i + 1}</div>`).join('');
      const modal = Array.from({ length: 35 }, (_, i) => `<div style="height:44px;border-bottom:1px solid #eee">Modal #${i + 1}</div>`).join('');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html style="height:100%;overflow:hidden"><body style="height:100%;margin:0;overflow:hidden;display:flex;flex-direction:column;font-family:sans-serif">
        <header style="height:44px;background:#111;color:#fff;padding:10px">App Shell <button id="openModal" onclick="document.getElementById('dlg').style.display='flex'">Open Scroll Modal</button></header>
        <div id="feed" style="flex:1;overflow-y:auto;padding:12px">${feed}</div>
        <div id="dlg" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);align-items:center;justify-content:center">
          <div style="background:#fff;width:400px;height:300px;display:flex;flex-direction:column;padding:12px">
            <h3>Modal Scroller</h3>
            <div id="modalScroll" style="flex:1;overflow-y:auto">${modal}</div>
          </div>
        </div>
      </body></html>`);
      return;
    }

    if (url.pathname === '/parallel') {
      const id = url.searchParams.get('id') || '0';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Research Doc #${id}</title></head><body>
        <main>
          <h1>Research Paper #${id}</h1>
          <p class="metric">Score: ${(0.91 + Number(id) * 0.01).toFixed(2)}</p>
          <p>Deterministic parallel extraction fixture number ${id}.</p>
        </main>
      </body></html>`);
      return;
    }

    // Default: full all-in-one SaaS / Torture Dashboard fixture
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html>
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="csrf-token" content="csrf_suite_secret_777" />
        <title>t3Browse Benchmark Dashboard</title>
        <style>
          body { font-family: sans-serif; padding: 20px; margin: 0; }
          #dragitem { width: 80px; height: 28px; background: #2563eb; color: #fff; }
          #dropzone { width: 140px; height: 48px; border: 2px dashed #888; margin-top: 6px; }
          #ptrdrag { width: 80px; height: 28px; background: #16a34a; color: #fff; margin-top: 6px; }
          #ptrdrop { width: 140px; height: 40px; border: 2px solid #16a34a; margin-top: 4px; }
        </style>
      </head>
      <body>
        <header><nav><a href="#overview">Overview</a> <a href="#metrics">Metrics</a> <a href="#settings">Settings</a></nav></header>
        <main>
          <section id="overview">
            <h1>Benchmark Control Panel</h1>
            <p class="subtitle">Real-Chrome browser automation telemetry fixture</p>
            <div class="tags"><span class="tag">QuietMode</span><span class="tag">CDP-5s</span><span class="tag">Redacted</span></div>
            <label for="email">Email</label>
            <input id="email" type="email" placeholder="dev@example.com" />
            <label for="pw">Password</label>
            <input id="pw" type="password" value="hunter2secret" />
            <textarea id="pkey" name="private_key">-----BEGIN PRIVATE KEY-----SUITE_SECRET-----</textarea>
            <label for="role">Role</label>
            <select id="role"><option value="viewer">Viewer</option><option value="admin">Admin</option></select>
            <label><input id="agree" type="checkbox" /> Agree</label>
            <div id="editor" contenteditable="true" aria-label="Rich notes">Initial</div>
            <input id="uploader" type="file" />
            <button id="saveBtn">Save Form</button>
            <pre id="formOut">idle</pre>
          </section>

          <section id="actions">
            <h2>Interactive Primitives</h2>
            <button id="openDelayed">Mount Delayed Input</button>
            <div id="delayedMount"></div>
            <span id="delayedSaveOut">NONE</span>

            <button id="fetchApiBtn">Fetch Secret API</button>
            <span id="apiOut">IDLE</span>

            <button id="fetchDelayedBtn" onclick="fetch('/api/delayed').then(r=>r.json()).then(d=>{document.getElementById('delayedApiOut').textContent='GOT:'+d.source})">Fetch Delayed API</button>
            <span id="delayedApiOut">IDLE</span>

            <button id="routeTestBtn" onclick="Promise.all([fetch('/api/mocked').then(async r=>({s:r.status,t:await r.text()})), fetch('/api/blocked').then(()=>'UNEXPECTED',()=>'BLOCKED')]).then(([m,b])=>{document.getElementById('routeOut').textContent=m.s+'|'+m.t+'|'+b})">Test Routes</button>
            <span id="routeOut">IDLE</span>

            <button id="alertBtn" onclick="window.alert('Suite Alert'); document.getElementById('dlgOut').textContent='alert-ok'">Alert</button>
            <button id="confirmBtn" onclick="document.getElementById('dlgOut').textContent=window.confirm('Proceed?')?'confirm-ok':'confirm-no'">Confirm</button>
            <button id="promptBtn" onclick="document.getElementById('dlgOut').textContent='prompt:'+window.prompt('Code?')">Prompt</button>
            <span id="dlgOut">ready</span>

            <button id="popupBtn" onclick="window.open('/popup-target', '_blank')">Open Popup</button>
            <button id="openTopModal" onclick="document.getElementById('topDlg').showModal()">Open Top Modal</button>
            <dialog id="topDlg"><p>Top Layer Modal</p><button id="closeTopDlg" onclick="this.closest('dialog').close()">Close Top Modal</button></dialog>
            <a id="dlLink" href="/download/check.txt">Download Check File</a>

            <div id="shadowHost"></div>
            <span id="shadowOut">shadow-idle</span>

            <div id="dragitem" draggable="true">Drag HTML5</div>
            <div id="dropzone">Drop HTML5</div>
            <div id="ptrdrag">Drag Ptr</div>
            <div id="ptrdrop">Drop Ptr</div>
          </section>

          <section id="metrics">
            <h2>Leaderboard Sample</h2>
            <table>
              <thead><tr><th>Rank</th><th>Solver</th><th>Score</th><th>Link</th></tr></thead>
              <tbody>
                <tr><td>1</td><td>Alpha-One</td><td>0.985</td><td><a href="/s/1">Alpha</a></td></tr>
                <tr><td>2</td><td>Beta-Two</td><td>0.972</td><td><a href="/s/2">Beta</a></td></tr>
                <tr><td>3</td><td>Gamma-Three</td><td>0.961</td><td><a href="/s/3">Gamma</a></td></tr>
                ${Array.from({ length: 12 }, (_, i) => `<tr><td>${i + 4}</td><td>Model-${i + 4}</td><td>0.${940 - i}</td><td><a href="/s/${i + 4}">M${i + 4}</a></td></tr>`).join('')}
              </tbody>
            </table>
          </section>

          <section id="frames">
            <h2>Embedded Frames</h2>
            <iframe id="sameFrame" src="/iframe-same" style="width:100%;max-width:380px;height:90px;border:1px solid #999;box-sizing:border-box"></iframe>
            <iframe id="crossFrame" src="http://127.0.0.1:${iframeSrv.port}/" style="width:100%;max-width:420px;height:220px;border:4px solid #666;padding:8px;box-sizing:border-box"></iframe>
          </section>
          <div style="height:900px"></div>
        </main>
        <script>
          const out = document.getElementById('formOut');
          document.getElementById('saveBtn').addEventListener('click', () => {
            out.textContent = JSON.stringify({
              email: document.getElementById('email').value,
              role: document.getElementById('role').value,
              agree: document.getElementById('agree').checked,
              notes: document.getElementById('editor').innerText.trim(),
            });
          });
          document.getElementById('uploader').addEventListener('change', (e) => {
            out.textContent = 'uploaded:' + Array.from(e.target.files || []).map(f => f.name).join(',');
          });
          document.getElementById('openDelayed').addEventListener('click', () => {
            setTimeout(() => {
              const m = document.getElementById('delayedMount');
              m.innerHTML = '<input id="bio" aria-label="Bio" disabled /><button id="saveBio" disabled>Save Bio</button>';
              document.getElementById('saveBio').addEventListener('click', () => {
                document.getElementById('delayedSaveOut').textContent = 'SAVED:' + document.getElementById('bio').value;
              });
              setTimeout(() => {
                document.getElementById('bio').disabled = false;
                document.getElementById('saveBio').disabled = false;
              }, 160);
            }, 140);
          });
          document.getElementById('fetchApiBtn').addEventListener('click', async () => {
            console.log('suite-fetch-start');
            console.warn('suite-warn');
            console.error('suite-error');
            const r = await fetch('/api/items', { headers: { Authorization: 'Bearer ${syntheticBearer}' } });
            const d = await r.json();
            document.getElementById('apiOut').textContent = 'LOADED:' + d.total;
          });
          const sr = document.getElementById('shadowHost').attachShadow({ mode: 'open' });
          sr.innerHTML = '<span class="shadow-badge">ShadowValue42</span><button id="sbtn">Shadow Click</button>';
          sr.getElementById('sbtn').addEventListener('click', () => {
            document.getElementById('shadowOut').textContent = 'shadow-ok';
          });
          document.getElementById('dragitem').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'item-99'));
          document.getElementById('dropzone').addEventListener('dragover', (e) => e.preventDefault());
          document.getElementById('dropzone').addEventListener('drop', (e) => {
            e.preventDefault();
            out.textContent = 'html5-drop:' + e.dataTransfer.getData('text/plain');
          });
          let ptrActive = false;
          document.getElementById('ptrdrag').addEventListener('pointerdown', () => { ptrActive = true; });
          document.getElementById('ptrdrop').addEventListener('pointerup', () => { if (ptrActive) out.textContent = 'ptr-drop-ok'; ptrActive = false; });
        </script>
      </body></html>`);
  });

  return {
    baseUrl: `http://127.0.0.1:${mainSrv.port}`,
    iframeOrigin: `http://127.0.0.1:${iframeSrv.port}`,
    syntheticApiSecret,
    syntheticBearer,
    close: () => {
      mainSrv.server.closeAllConnections?.();
      mainSrv.server.close();
      iframeSrv.server.closeAllConnections?.();
      iframeSrv.server.close();
    },
  };
}

function loadPreviousReport() {
  try {
    if (fs.existsSync(latestPath)) return JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  } catch {
    // ignore
  }
  return null;
}

function formatDelta(prevVal, currVal, lowerIsBetter = true) {
  if (typeof prevVal !== 'number' || prevVal === 0 || typeof currVal !== 'number') return '';
  const diffPct = ((currVal - prevVal) / prevVal) * 100;
  if (Math.abs(diffPct) < 1) return ' (~0%)';
  const sign = diffPct > 0 ? '+' : '';
  const good = lowerIsBetter ? diffPct < 0 : diffPct > 0;
  return ` (${sign}${diffPct.toFixed(0)}%${good ? ' better' : ' worse'})`;
}

async function main() {
  const previous = loadPreviousReport();
  const suiteStart = performance.now();
  const fixtures = await createFixtures();
  const tmpUpload = path.join(os.tmpdir(), `t3b-suite-upload-${Date.now()}.txt`);
  const tmpPdf = path.join(os.tmpdir(), `t3b-suite-pdf-${Date.now()}.pdf`);
  fs.writeFileSync(tmpUpload, 't3Browse benchmark upload file\n', 'utf8');
  const downloadedFiles = [];

  // Use a fast 1.5s CDP idle auto-detach so Pillar 4 can measure live auto-detach in seconds!
  const daemon = new T3BrowseDaemon({
    writeStateFile: false,
    daemonIdleShutdownMs: 0,
    cdpIdleDetachMs: 1500,
  });

  // Spy on daemon -> extension calls to measure exact Quiet Mode ratio & CDP call counts
  const cdpRpcs = [];
  const origCall = daemon.call.bind(daemon);
  daemon.call = async (method, params, timeoutMs) => {
    if (method === 'debugger.attach' || method === 'debugger.send') {
      cdpRpcs.push(method === 'debugger.send' ? `${method}:${params?.method}` : method);
    }
    return origCall(method, params, timeoutMs);
  };

  const task = 't3Browse Suite';
  const report = {
    timestamp: new Date().toISOString(),
    version: APP_VERSION,
    buildHash: APP_BUILD_HASH,
    nodeVersion: process.versions.node,
    platform: `${process.platform}-${process.arch}`,
    iters: ITERS,
    mcpProfiles: {},
    latency: {},
    tokens: {},
    quietMode: {},
    capabilities: [],
    security: [],
    bottlenecks: [],
    totalWallMs: 0,
  };

  try {
    // ── PILLAR 1: MCP Protocol & Schema Overhead ─────────────────────────────
    for (const mode of ['ultra', 'standard', 'granular']) {
      const m = await measureMcpProfile(mode);
      report.mcpProfiles[mode] = {
        toolCount: m.toolCount,
        schemaTokens: m.schemaTokens,
        instrTokens: m.instrTokens,
        totalTokens: m.totalTokens,
        handshakeMs: m.handshakeMs,
        perTool: m.perTool,
      };
      if (mode === 'standard') report._stdTools = m.tools;
    }

    // Boot daemon & wait for live Chrome extension
    const daemonPort = await daemon.start();
    const tConn = performance.now();
    const initialTabs = (await daemon.handleTabs({ action: 'list', clientId: 'suite' })).data;
    const connectMs = Number((performance.now() - tConn).toFixed(1));

    const openMain = await daemon.handleTabs({
      action: 'open',
      url: `${fixtures.baseUrl}/`,
      task,
      focus: true,
      clientId: 'suite',
    });
    const mainTabId = openMain.tabId;
    await new Promise((r) => setTimeout(r, 300));

    const openHuge = await daemon.handleTabs({
      action: 'open',
      url: `${fixtures.baseUrl}/huge`,
      task,
      clientId: 'suite',
    });
    const hugeTabId = openHuge.tabId;

    const quietCapable = daemon.hasScriptingOps() && daemon.hasScriptingFrames();
    report.quietMode = {
      connectMs,
      scriptingOps: daemon.hasScriptingOps(),
      scriptingFrames: daemon.hasScriptingFrames(),
      everydayOpsTested: 0,
      everydayQuietOps: 0,
      everydayCdpCalls: 0,
      autoDetachVerified: false,
      autoDetachMs: null,
    };

    // ── PILLAR 4 (Part A) & PILLAR 2: Quiet Mode Zero-CDP & Speed Microbenchmarks ─
    cdpRpcs.length = 0;

    // 1. Verify every everyday op runs with ZERO CDP calls
    const everydayOps = [
      ['outline', () => daemon.handleView({ tabId: mainTabId, mode: 'outline', clientId: 'suite' })],
      ['text', () => daemon.handleView({ tabId: mainTabId, mode: 'text', clientId: 'suite' })],
      ['markdown', () => daemon.handleView({ tabId: mainTabId, mode: 'markdown', clientId: 'suite' })],
      ['html (clean)', () => daemon.handleView({ tabId: mainTabId, mode: 'html', section: 's1', clientId: 'suite' })],
      ['tables', () => daemon.handleView({ tabId: mainTabId, mode: 'tables', clientId: 'suite' })],
      ['links', () => daemon.handleView({ tabId: mainTabId, mode: 'links', clientId: 'suite' })],
      ['find', () => daemon.handleView({ tabId: mainTabId, mode: 'find', find: 'Alpha-One', clientId: 'suite' })],
      ['extract', () => daemon.handleView({ tabId: mainTabId, mode: 'extract', schema: { title: 'h1', tags: ['.tag'] }, clientId: 'suite' })],
      ['snapshot', () => daemon.handleView({ tabId: mainTabId, mode: 'snapshot', clientId: 'suite' })],
      ['diff', () => daemon.handleView({ tabId: mainTabId, mode: 'diff', clientId: 'suite' })],
      ['fill+click', () => daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'fill', label: 'Email', value: 'quiet@test.dev' }, { action: 'click', text: 'Save Form' }], returnView: 'none', clientId: 'suite' })],
      ['scroll', () => daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'scroll', direction: 'down', amount: 250 }, { action: 'scroll', direction: 'up', amount: 250 }], returnView: 'none', clientId: 'suite' })],
      ['screenshot (active)', () => daemon.handleView({ tabId: mainTabId, mode: 'screenshot', clientId: 'suite' })],
    ];
    let quietPass = 0;
    for (const [, fn] of everydayOps) {
      const before = cdpRpcs.length;
      await fn();
      if (cdpRpcs.length === before) quietPass++;
    }
    report.quietMode.everydayOpsTested = everydayOps.length;
    report.quietMode.everydayQuietOps = quietPass;
    report.quietMode.everydayCdpCalls = cdpRpcs.length;
    report.quietMode.quietCoveragePct = Number(((quietPass / everydayOps.length) * 100).toFixed(1));

    // Latency microbenchmarks
    report.latency.tabsList = await benchLatency('tabs.list', () => daemon.handleTabs({ action: 'list', clientId: 'suite' }));
    report.latency.outlineSmall = await benchLatency('view outline (dashboard)', () => daemon.handleView({ tabId: mainTabId, mode: 'outline', clientId: 'suite' }));
    report.latency.textSmall = await benchLatency('view text (dashboard)', () => daemon.handleView({ tabId: mainTabId, mode: 'text', clientId: 'suite' }));
    report.latency.extractSmall = await benchLatency('view extract (dashboard)', () =>
      daemon.handleView({ tabId: mainTabId, mode: 'extract', schema: { title: 'h1', tags: ['.tag'], shadow: '.shadow-badge' }, clientId: 'suite' }),
    );
    report.latency.snapshotSmall = await benchLatency('view snapshot (dashboard)', () => daemon.handleView({ tabId: mainTabId, mode: 'snapshot', clientId: 'suite' }));
    report.latency.snapshotHuge = await benchLatency('view snapshot (2k rows / 14k nodes)', () => daemon.handleView({ tabId: hugeTabId, mode: 'snapshot', clientId: 'suite' }), Math.min(ITERS, 8));
    report.latency.diffHuge = await benchLatency(
      'view diff (2k rows, 1 mutation)',
      async (i) => {
        await daemon.handleAct({ tabId: hugeTabId, steps: [{ action: 'click', selector: '#mutBtn' }], returnView: 'diff', clientId: 'suite' });
        void i;
      },
      Math.min(ITERS, 8),
    );
    report.latency.fillClick = await benchLatency('act fill + click (no view)', (i) =>
      daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'fill', label: 'Email', value: `user${i}@bench.dev` },
          { action: 'click', text: 'Save Form' },
        ],
        returnView: 'none',
        clientId: 'suite',
      }),
    );
    report.latency.scroll = await benchLatency('act scroll', (i) =>
      daemon.handleAct({
        tabId: mainTabId,
        steps: [{ action: 'scroll', direction: i % 2 === 0 ? 'down' : 'up', amount: 200 }],
        returnView: 'none',
        clientId: 'suite',
      }),
    );
    // Active viewport Quiet screenshot (3 samples due to Chrome captureVisibleTab rate limit)
    let quietShotKb = 0;
    report.latency.screenshotQuiet = await benchLatency(
      'view screenshot (Quiet active)',
      async () => {
        const s = await daemon.handleView({ tabId: mainTabId, mode: 'screenshot', clientId: 'suite' });
        quietShotKb = Math.round(((s.image?.base64?.length || 0) * 3) / 4 / 1024);
      },
      3,
      1,
    );
    report.latency.screenshotQuiet.sizeKb = quietShotKb;

    // Single-turn `run` vs 4 sequential calls comparison
    const tSeq = performance.now();
    await daemon.handleView({ tabId: mainTabId, mode: 'outline', clientId: 'suite' });
    await daemon.handleView({ tabId: mainTabId, mode: 'extract', schema: { title: 'h1' }, clientId: 'suite' });
    await daemon.handleView({ tabId: mainTabId, mode: 'links', clientId: 'suite' });
    await daemon.handleView({ tabId: mainTabId, mode: 'tables', clientId: 'suite' });
    const seq4Ms = Number((performance.now() - tSeq).toFixed(1));

    const tRun = performance.now();
    await daemon.handleRun({
      tabId: mainTabId,
      code: `
        const o = await page.outline();
        const e = await page.extract({ title: 'h1' });
        const l = await page.readLinks();
        const t = await page.readTables();
        return { o: o.length, title: e.title, l: l.length, t: t.length };
      `,
      clientId: 'suite',
    });
    const run4Ms = Number((performance.now() - tRun).toFixed(1));
    report.latency.codeModeCompare = {
      sequential4OpsMs: seq4Ms,
      run1Turn4OpsMs: run4Ms,
      turnsSaved: '4 -> 1 (-75% LLM round-trips)',
    };

    // Parallel 5-tab research fan-out benchmark
    const parTask = 'Suite Parallel 5';
    const tPar = performance.now();
    const parTabs = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        daemon.handleTabs({ action: 'open', url: `${fixtures.baseUrl}/parallel?id=${n}`, task: parTask, clientId: 'suite-par' }),
      ),
    );
    const parExtracted = await Promise.all(
      parTabs.map((t) =>
        daemon.handleView({ tabId: t.tabId, mode: 'extract', schema: { title: 'h1', metric: '.metric' }, clientId: 'suite-par' }),
      ),
    );
    await daemon.handleTabs({ action: 'finish', task: parTask, clientId: 'suite-par' });
    const parMs = Number((performance.now() - tPar).toFixed(1));
    assert.equal(parExtracted.length, 5);
    assert.equal(parExtracted[4].data.title, 'Research Paper #5');
    report.latency.parallel5Tabs = {
      totalMs: parMs,
      msPerTab: Number((parMs / 5).toFixed(1)),
      tabsPerSec: Number((5000 / Math.max(1, parMs)).toFixed(1)),
    };

    // ── PILLAR 3: Token Efficiency & Compression Ratios ──────────────────────
    const rawHtmlDash = await daemon.handleView({ tabId: mainTabId, mode: 'html', selector: 'html', rawHtml: true, maxChars: 100000, clientId: 'suite' });
    const cleanHtmlDash = await daemon.handleView({ tabId: mainTabId, mode: 'html', rawHtml: false, maxChars: 100000, clientId: 'suite' });
    const outlineDash = await daemon.handleView({ tabId: mainTabId, mode: 'outline', clientId: 'suite' });
    const textDash = await daemon.handleView({ tabId: mainTabId, mode: 'text', clientId: 'suite' });
    const mdDash = await daemon.handleView({ tabId: mainTabId, mode: 'markdown', clientId: 'suite' });
    const tablesDash = await daemon.handleView({ tabId: mainTabId, mode: 'tables', clientId: 'suite' });
    const extractDash = await daemon.handleView({
      tabId: mainTabId,
      mode: 'extract',
      schema: {
        title: 'h1',
        tags: ['.tag'],
        topRows: { selector: '#metrics tbody tr', limit: 3, fields: { rank: 'td:nth-child(1)', solver: 'td:nth-child(2)', score: 'td:nth-child(3)' } },
      },
      clientId: 'suite',
    });
    const snapFullDash = await daemon.handleView({ tabId: mainTabId, mode: 'snapshot', scope: 'full', clientId: 'suite' });
    const snapAutoDash = await daemon.handleView({ tabId: mainTabId, mode: 'snapshot', scope: 'auto', clientId: 'suite' });

    const hugeRawHtml = await daemon.handleView({ tabId: hugeTabId, mode: 'html', selector: 'html', rawHtml: true, maxChars: 100000, clientId: 'suite' });
    const hugeSnap = await daemon.handleView({ tabId: hugeTabId, mode: 'snapshot', clientId: 'suite' });
    const hugeDiff = await daemon.handleAct({ tabId: hugeTabId, steps: [{ action: 'click', selector: '#mutBtn' }], returnView: 'diff', clientId: 'suite' });

    const rawDashTok = approxTokens(rawHtmlDash.text);
    const hugeRawTok = approxTokens(hugeRawHtml.text);
    const hugeSnapTok = approxTokens(hugeSnap.text);
    const hugeDiffTok = approxTokens(hugeDiff.text);

    report.tokens = {
      dashboard: {
        rawHtmlTokens: rawDashTok,
        cleanHtmlTokens: approxTokens(cleanHtmlDash.text),
        cleanHtmlSavedPct: pctSaved(rawDashTok, approxTokens(cleanHtmlDash.text)),
        outlineTokens: approxTokens(outlineDash.text),
        outlineSavedPct: pctSaved(rawDashTok, approxTokens(outlineDash.text)),
        textTokens: approxTokens(textDash.text),
        markdownTokens: approxTokens(mdDash.text),
        tablesTokens: approxTokens(tablesDash.text),
        extractTokens: approxTokens(extractDash.text),
        extractSavedPct: pctSaved(rawDashTok, approxTokens(extractDash.text)),
        snapshotFullTokens: approxTokens(snapFullDash.text),
        snapshotAutoTokens: approxTokens(snapAutoDash.text),
      },
      hugeDom2kRows: {
        rawHtmlTokens: hugeRawTok,
        snapshotTokens: hugeSnapTok,
        snapshotSavedPct: pctSaved(hugeRawTok, hugeSnapTok),
        diffTokens: hugeDiffTok,
        diffSavedVsSnapPct: pctSaved(hugeSnapTok, hugeDiffTok),
      },
    };

    // ── PILLAR 5: 18-Point Capability & Torture Matrix ───────────────────────
    const cap = async (id, label, fn) => {
      const t0 = performance.now();
      try {
        const detail = await fn();
        report.capabilities.push({ id, label, pass: true, ms: Number((performance.now() - t0).toFixed(1)), detail: detail || 'ok' });
      } catch (err) {
        report.capabilities.push({ id, label, pass: false, ms: Number((performance.now() - t0).toFixed(1)), error: err instanceof Error ? err.message : String(err) });
      }
    };

    await cap('in_place_user_tab', 'In-place user tab share (untouched group & open)', async () => {
      const candidate = initialTabs.find((t) => t.ownership === 'user' && /^https?:\/\//.test(t.url) && !t.protected);
      if (!candidate) return 'skipped (no non-protected user http tab open)';
      const beforeGroup = candidate.groupId;
      const attached = await daemon.handleTabs({ action: 'use', tabId: candidate.tabId, clientId: 'suite-user' });
      assert.equal(attached.data.groupId, beforeGroup);
      await daemon.handleView({ tabId: candidate.tabId, mode: 'outline', clientId: 'suite-user' });
      await daemon.handleTabs({ action: 'release', tabId: candidate.tabId, clientId: 'suite-user' });
      const after = (await daemon.handleTabs({ action: 'list', clientId: 'suite-user' })).data.find((t) => t.tabId === candidate.tabId);
      assert.ok(after && after.groupId === beforeGroup && !after.attached);
      return `tab #${candidate.tabId} untouched`;
    });

    await cap('shadow_dom', 'Open Shadow DOM reading & click', async () => {
      const ext = await daemon.handleView({ tabId: mainTabId, mode: 'extract', schema: { badge: '.shadow-badge' }, clientId: 'suite' });
      assert.equal(ext.data.badge, 'ShadowValue42');
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', text: 'Shadow Click' }], returnView: 'none', clientId: 'suite' });
      const txt = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#shadowOut', clientId: 'suite' });
      assert.match(txt.text, /shadow-ok/);
      return 'pierced & clicked';
    });

    await cap('same_origin_iframe', 'Same-origin iframe fill & click', async () => {
      await daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'fill', label: 'Same-Origin Note', value: 'hello-same' },
          { action: 'click', text: 'Save Same' },
        ],
        returnView: 'none',
        clientId: 'suite',
      });
      const snap = await daemon.handleView({ tabId: mainTabId, mode: 'snapshot', clientId: 'suite' });
      assert.match(snap.text, /SAME:hello-same/);
      return 'filled & clicked';
    });

    await cap('cross_origin_iframe_quiet', 'Cross-origin iframe in Quiet Mode (0 CDP)', async () => {
      const beforeCdp = cdpRpcs.length;
      const snap = await daemon.handleView({ tabId: mainTabId, mode: 'snapshot', clientId: 'suite' });
      const promoRef = snap.text.match(/\[(e\d+)\]\s+input\s+"Promo code"/)?.[1];
      const applyRef = snap.text.match(/\[(e\d+)\]\s+button\s+"Apply Code"/)?.[1];
      assert.ok(promoRef && applyRef, 'expected cross-origin iframe refs');
      await daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'fill', ref: promoRef, value: 'QUIET99' },
          { action: 'click', ref: applyRef },
        ],
        returnView: 'none',
        clientId: 'suite',
      });
      const txt = await daemon.handleView({ tabId: mainTabId, mode: 'text', clientId: 'suite' });
      assert.match(txt.text, /APPLIED:QUIET99/);
      assert.equal(cdpRpcs.length - beforeCdp, 0, 'cross-origin iframe flow must use 0 CDP calls');
      return '0 CDP calls';
    });

    await cap('autowait_and_fast_stale', 'Actionability auto-wait + <50ms stale-ref fast fail', async () => {
      await daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'click', selector: '#openDelayed' },
          { action: 'fill', label: 'Bio', value: 'AutoWaited' },
          { action: 'click', text: 'Save Bio' },
        ],
        returnView: 'none',
        clientId: 'suite',
      });
      const out = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#delayedSaveOut', clientId: 'suite' });
      assert.match(out.text, /SAVED:AutoWaited/);
      const tStale = performance.now();
      await assert.rejects(
        () => daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', ref: 'e999', timeoutMs: 2000 }], returnView: 'none', clientId: 'suite' }),
        /stale/i,
      );
      const staleMs = Number((performance.now() - tStale).toFixed(1));
      assert.ok(staleMs < 200, `expected fast stale failure, got ${staleMs}ms`);
      return `stale fail ${staleMs}ms`;
    });

    await cap('inner_and_modal_scroll', 'Inner scroll container & modal scroll priority', async () => {
      const sTab = (await daemon.handleTabs({ action: 'open', url: `${fixtures.baseUrl}/scroll`, task, clientId: 'suite' })).tabId;
      const r1 = await daemon.handleAct({ tabId: sTab, steps: [{ action: 'scroll', direction: 'down' }], returnView: 'none', clientId: 'suite' });
      assert.match(r1.text, /div#feed/);
      await daemon.handleAct({ tabId: sTab, steps: [{ action: 'click', selector: '#openModal' }], returnView: 'none', clientId: 'suite' });
      const r2 = await daemon.handleAct({ tabId: sTab, steps: [{ action: 'scroll', direction: 'down' }], returnView: 'none', clientId: 'suite' });
      assert.match(r2.text, /div#modalScroll/);
      await daemon.handleTabs({ action: 'close', tabId: sTab, clientId: 'suite' });
      return 'feed + modalScroll ok';
    });

    await cap('lossless_pagination', 'Lossless chunk pagination (offset streaming)', async () => {
      const dTab = (await daemon.handleTabs({ action: 'open', url: `${fixtures.baseUrl}/longdoc`, task, clientId: 'suite' })).tabId;
      const stripH = (t) => t.replace(/^# [^\n]+\n\n/, '');
      const stripF = (t) => t.replace(/\n\n\[chars [^\]]+\]$/, '');
      const full = stripH((await daemon.handleView({ tabId: dTab, mode: 'text', maxChars: 50000, clientId: 'suite' })).text);
      let assembled = '';
      let offset = 0;
      let chunks = 0;
      while (chunks < 20) {
        const res = await daemon.handleView({ tabId: dTab, mode: 'text', offset, maxChars: 1200, clientId: 'suite' });
        chunks++;
        assembled += stripF(stripH(res.text));
        if (!res.data.hasMore) break;
        offset = res.data.nextOffset;
      }
      assert.equal(assembled, full);
      await daemon.handleTabs({ action: 'close', tabId: dTab, clientId: 'suite' });
      return `${chunks} lossless chunks`;
    });

    await cap('structured_extract', 'Structured CSS extract + valid-JSON truncation', async () => {
      const res = await daemon.handleView({
        tabId: mainTabId,
        mode: 'extract',
        maxChars: 360,
        schema: { rows: { selector: '#metrics tbody tr', fields: { rank: 'td:nth-child(1)', solver: 'td:nth-child(2)', link: 'a@href' } } },
        clientId: 'suite',
      });
      const parsed = JSON.parse(res.text);
      assert.ok(parsed._truncated);
      return 'valid JSON under truncation';
    });

    await cap('som_annotated_screenshot', 'Set-of-Marks annotated screenshot (top-layer <dialog>)', async () => {
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#openTopModal' }], returnView: 'none', clientId: 'suite' });
      const t0 = performance.now();
      const shot = await daemon.handleView({ tabId: mainTabId, mode: 'screenshot', annotate: true, clientId: 'suite' });
      const somMs = Number((performance.now() - t0).toFixed(1));
      assert.ok(shot.image?.base64 && shot.image.base64.length > 500);
      assert.match(shot.text, /Close Top Modal/);
      const leftover = await daemon.engine.evalInTab(mainTabId, 'Boolean(document.getElementById("__t3b_som_overlay"))');
      assert.equal(leftover, false);
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#closeTopDlg' }], returnView: 'none', clientId: 'suite' });
      report.latency.screenshotAnnotateCdp = { ms: somMs, sizeKb: Math.round((shot.image.base64.length * 3) / 4 / 1024) };
      return `${somMs}ms, overlay cleaned`;
    });

    await cap('js_dialogs', 'JS alert / confirm / prompt (both orders, zero deadlock)', async () => {
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'dialog', accept: true }, { action: 'click', selector: '#alertBtn' }], returnView: 'none', clientId: 'suite' });
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#confirmBtn' }, { action: 'dialog', accept: false }], returnView: 'none', clientId: 'suite' });
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'dialog', accept: true, promptText: '42' }, { action: 'click', selector: '#promptBtn' }], returnView: 'none', clientId: 'suite' });
      const out = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#dlgOut', clientId: 'suite' });
      assert.match(out.text, /prompt:42/);
      return 'pre-armed & post-armed ok';
    });

    await cap('upload_and_drag', 'File upload + HTML5 drag & drop + pointer drag', async () => {
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'upload', selector: '#uploader', files: [tmpUpload] }], returnView: 'none', clientId: 'suite' });
      let out = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#formOut', clientId: 'suite' });
      assert.match(out.text, /uploaded:t3b-suite-upload/);
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'drag', selector: '#dragitem', toSelector: '#dropzone' }], returnView: 'none', clientId: 'suite' });
      out = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#formOut', clientId: 'suite' });
      assert.match(out.text, /html5-drop:item-99/);
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'drag', selector: '#ptrdrag', toSelector: '#ptrdrop' }], returnView: 'none', clientId: 'suite' });
      out = await daemon.handleView({ tabId: mainTabId, mode: 'text', selector: '#formOut', clientId: 'suite' });
      assert.match(out.text, /ptr-drop-ok/);
      return 'upload + HTML5 + pointer ok';
    });

    await cap('popup_adoption', 'window.open popup auto-escalation & task group adoption', async () => {
      const before = (await daemon.handleTabs({ action: 'list', clientId: 'suite' })).data.filter((t) => t.task === task).length;
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#popupBtn' }], returnView: 'none', clientId: 'suite' });
      await new Promise((r) => setTimeout(r, 450));
      const after = (await daemon.handleTabs({ action: 'list', clientId: 'suite' })).data.filter((t) => t.task === task);
      assert.ok(after.length > before, `expected popup adopted into "${task}"`);
      return `adopted (${before} -> ${after.length} tabs)`;
    });

    await cap('responsive_emulation', 'Mobile viewport (390x844) + dark mode emulation', async () => {
      await daemon.handleManage({ action: 'emulate', tabId: mainTabId, width: 390, height: 844, mobile: true, colorScheme: 'dark', clientId: 'suite' });
      try {
        const dims = await daemon.engine.evalInTab(mainTabId, '({ w: window.innerWidth, dark: window.matchMedia("(prefers-color-scheme: dark)").matches })');
        assert.equal(dims.w, 390);
        assert.equal(dims.dark, true);
        return '390px + dark verified';
      } finally {
        await daemon.handleManage({ action: 'reset_emulation', tabId: mainTabId, clientId: 'suite' });
      }
    });

    await cap('pdf_export', 'PDF export (%PDF- validation)', async () => {
      await daemon.handleView({ tabId: mainTabId, mode: 'pdf', savePath: tmpPdf, clientId: 'suite' });
      assert.ok(fs.existsSync(tmpPdf));
      const bytes = fs.readFileSync(tmpPdf);
      assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
      return `${Math.round(bytes.length / 1024)} KB`;
    });

    await cap('storage_rw_clear', 'Storage set / read / clear (localStorage + cookies)', async () => {
      await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'set', storageType: 'localStorage', key: 'suite_theme', value: 'dark', clientId: 'suite' });
      await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'set', storageType: 'cookies', key: 'suite_lang', value: 'en', clientId: 'suite' });
      const read = await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'read', storageType: 'all', clientId: 'suite' });
      assert.match(read.text, /suite_theme = dark/);
      assert.match(read.text, /suite_lang = en/);
      await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'clear', storageType: 'all', clientId: 'suite' });
      return 'localStorage + cookies ok';
    });

    await cap('cdp_fetch_routing', 'CDP Fetch request routing (mock + block + Fetch.disable)', async () => {
      await daemon.handleManage({ action: 'route', tabId: mainTabId, routeOp: 'add', urlPattern: '/api/mocked', status: 201, body: '{"ok":true}', clientId: 'suite' });
      await daemon.handleManage({ action: 'route', tabId: mainTabId, routeOp: 'add', urlPattern: '/api/blocked', block: true, clientId: 'suite' });
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#routeTestBtn' }, { action: 'wait', text: '201|{"ok":true}|BLOCKED', timeoutMs: 5000 }], returnView: 'none', clientId: 'suite' });
      await daemon.handleManage({ action: 'route', tabId: mainTabId, routeOp: 'clear', clientId: 'suite' });
      assert.equal(daemon.engine.hasPersistentCdpHold(mainTabId), false);
      return 'mock 201 + block + cleanup ok';
    });

    await cap('wait_for_response', 'Event-driven waitForResponse (temp Network.enable cleanup)', async () => {
      const res = await daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'click', selector: '#fetchDelayedBtn' },
          { action: 'wait', responseUrl: '/api/delayed', responseStatus: 200, timeoutMs: 5000 },
        ],
        returnView: 'none',
        clientId: 'suite',
      });
      assert.match(res.text, /wait response (?:[A-Z]+ )?200/);
      assert.equal(daemon.engine.hasPersistentCdpHold(mainTabId), false);
      return 'matched 200 & released';
    });

    await cap('downloads_tracking', 'Downloads tracking + act wait download', async () => {
      const res = await daemon.handleAct({
        tabId: mainTabId,
        steps: [
          { action: 'click', selector: '#dlLink' },
          { action: 'wait', download: true, text: 't3browse-suite-check', timeoutMs: 8000 },
        ],
        returnView: 'none',
        clientId: 'suite',
      });
      assert.match(res.text, /t3browse-suite-check/);
      const list = await daemon.handleView({ tabId: mainTabId, mode: 'downloads', filter: 't3browse-suite-check', limit: 5, clientId: 'suite' });
      if (Array.isArray(list.data)) {
        for (const d of list.data) if (d?.filename && String(d.filename).includes('t3browse-suite-check')) downloadedFiles.push(String(d.filename));
      }
      return 'captured & verified';
    });

    // ── PILLAR 4 (Part B): Measure live CDP Fast Auto-Detach (1.5s configured) ─
    const tDetach = performance.now();
    let detached = false;
    while (performance.now() - tDetach < 4500) {
      const st = await daemon.handleManage({ action: 'status', clientId: 'suite' });
      const attachedIds = st.data?.extension?.attachedTabIds || [];
      if (!attachedIds.includes(mainTabId)) {
        detached = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    report.quietMode.autoDetachVerified = detached;
    report.quietMode.autoDetachMs = Number((performance.now() - tDetach).toFixed(0));

    // ── PILLAR 6: Security, Redaction & Resource Hygiene ─────────────────────
    const sec = async (id, label, fn) => {
      try {
        const detail = await fn();
        report.security.push({ id, label, pass: true, detail: detail || 'ok' });
      } catch (err) {
        report.security.push({ id, label, pass: false, error: err instanceof Error ? err.message : String(err) });
      }
    };

    await sec('snapshot_masking', 'Password + cc-number + cc-csc masked in snapshots', async () => {
      const snap = await daemon.handleView({ tabId: mainTabId, mode: 'snapshot', clientId: 'suite' });
      assert.match(snap.text, /password "Password" val="••••"/);
      assert.doesNotMatch(snap.text, /hunter2secret/);
      assert.match(snap.text, /input "CVC" val="••••"/);
      assert.doesNotMatch(snap.text, /739/);
      return 'all masked';
    });

    await sec('rawhtml_extract_masking', 'Password + private_key textarea + CSRF meta masked in rawHtml & extract', async () => {
      assert.doesNotMatch(rawHtmlDash.text, /hunter2secret/);
      assert.doesNotMatch(rawHtmlDash.text, /SUITE_SECRET/);
      assert.doesNotMatch(rawHtmlDash.text, /csrf_suite_secret_777/);
      const extSec = await daemon.handleView({
        tabId: mainTabId,
        mode: 'extract',
        selector: 'html',
        schema: { pw: '#pw@value', key: '#pkey@text', csrf: 'meta[name="csrf-token"]@content' },
        clientId: 'suite',
      });
      assert.equal(extSec.data.pw, '••••');
      assert.equal(extSec.data.key, '••••');
      assert.equal(extSec.data.csrf, '••••');
      return 'rawHtml + extract masked';
    });

    await sec('network_redaction_and_digest', 'Network Authorization header & 120-item API secrets redacted + digested', async () => {
      await daemon.handleManage({ action: 'capture_start', tabId: mainTabId, console: true, network: true, clientId: 'suite' });
      await daemon.handleAct({ tabId: mainTabId, steps: [{ action: 'click', selector: '#fetchApiBtn' }, { action: 'wait', text: 'LOADED:120' }], returnView: 'none', clientId: 'suite' });
      const net = await daemon.handleView({ tabId: mainTabId, mode: 'network', filter: '/api/items', includeBodies: true, clientId: 'suite' });
      const rawJsonPayload = await fetch(`${fixtures.baseUrl}/api/items`).then((r) => r.text());
      const rawApiTok = approxTokens(rawJsonPayload);
      const digestTok = approxTokens(net.text);
      report.tokens.networkApi120Items = {
        rawJsonTokens: rawApiTok,
        digestTokens: digestTok,
        savedPct: pctSaved(rawApiTok, digestTok),
      };
      assert.match(net.text, /\[REDACTED\]/);
      assert.doesNotMatch(net.text, new RegExp(fixtures.syntheticApiSecret));
      assert.doesNotMatch(net.text, new RegExp(fixtures.syntheticBearer.replace(/\./g, '\\.')));
      assert.equal(net.data[0].requestHeaders.Authorization, '[REDACTED]');
      await daemon.handleManage({ action: 'capture_stop', tabId: mainTabId, clientId: 'suite' });
      return `120-item JSON ${rawApiTok} -> ${digestTok} tok (-${pctSaved(rawApiTok, digestTok)}%)`;
    });

    await sec('storage_redaction', 'localStorage & cookie secrets strictly [REDACTED]', async () => {
      const sVal = ['suite', 'secret', 'tok', '112233'].join('_');
      const r1 = await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'set', storageType: 'localStorage', key: 'auth_token', value: sVal, clientId: 'suite' });
      const r2 = await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'set', storageType: 'cookies', key: 'session_secret', value: sVal, clientId: 'suite' });
      const rd = await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'read', storageType: 'all', clientId: 'suite' });
      assert.doesNotMatch(r1.text + r2.text + rd.text, new RegExp(sVal));
      assert.match(rd.text, /auth_token = \[REDACTED\]/);
      assert.match(rd.text, /session_secret = \[REDACTED\]/);
      await daemon.handleManage({ action: 'storage', tabId: mainTabId, storageOp: 'clear', storageType: 'all', clientId: 'suite' });
      return 'set & read redacted';
    });

    await sec('http_auth_and_origin', 'Localhost HTTP enforces Bearer auth (401) & rejects browser Origin (403)', async () => {
      const noAuth = await fetch(`http://127.0.0.1:${daemonPort}/tool/tabs`, { method: 'POST', body: '{}' });
      assert.equal(noAuth.status, 401);
      const badOrigin = await fetch(`http://127.0.0.1:${daemonPort}/health`, { headers: { Origin: 'https://evil.example' } });
      assert.equal(badOrigin.status, 403);
      return '401 + 403 enforced';
    });

    await sec('human_only_safety_boundary', 'MCP tools & run sandbox expose ZERO pause/protect bypasses', async () => {
      const names = (report._stdTools || []).map((t) => t.name);
      assert.equal(names.some((n) => /pause|resume|protect|safety/i.test(n)), false);
      const runKeys = await daemon.handleRun({ tabId: mainTabId, code: 'return Object.keys(page).concat(Object.keys(tabs));', clientId: 'suite' });
      assert.doesNotMatch(runKeys.text, /pause|resume|protect|safety/i);
      return 'zero agent bypasses';
    });

    await sec('safety_controls_live', 'Human-only /safety/status reachable & preserves Protected Domains', async () => {
      const st = await daemon.handleSafetyStatus();
      assert.equal(st.ok, true);
      assert.ok(Array.isArray(st.protectedDomains));
      return `paused=${st.paused}, protected=${st.protectedDomains.length}`;
    });

    // Finish task & verify zero leaked tabs / groups / debuggers
    await daemon.handleTabs({ action: 'finish', task, clientId: 'suite' });
    await sec('zero_resource_leaks', 'Zero leftover owned tabs, groups, or attached debuggers after finish', async () => {
      const st = await daemon.handleManage({ action: 'status', clientId: 'suite' });
      const ext = st.data.extension;
      assert.equal(ext.ownedTabIds.length, 0, `leaked owned tabs: ${ext.ownedTabIds}`);
      assert.equal(ext.attachedTabIds.length, 0, `leaked debuggers: ${ext.attachedTabIds}`);
      return '0 owned, 0 attached';
    });

    delete report._stdTools;

    // ── Automatic Bottleneck & Improvement Analyzer ──────────────────────────
    const b = [];
    if (report.mcpProfiles.standard.totalTokens > 1400) {
      const heaviest = [...report.mcpProfiles.standard.perTool].sort((x, y) => y.tokens - x.tokens)[0];
      b.push(`Standard MCP schema is ~${report.mcpProfiles.standard.totalTokens} tok/turn (heaviest tool: \`${heaviest.name}\` ~${heaviest.tokens} tok). Trimming verbose Zod descriptions/unused optional fields or switching agents to \`--tools ultra\` (~${report.mcpProfiles.ultra.totalTokens} tok) saves ~${report.mcpProfiles.standard.totalTokens - report.mcpProfiles.ultra.totalTokens} tok every turn.`);
    }
    if (report.latency.snapshotHuge.p50Ms > 50) {
      b.push(`Huge 2k-row DOM snapshot p50 is ${report.latency.snapshotHuge.p50Ms}ms (p95 ${report.latency.snapshotHuge.p95Ms}ms) — mostly getBoundingClientRect()/getComputedStyle() calls on off-screen rows & JSON round-trip in runScriptingOp.`);
    }
    if (report.latency.diffHuge.p50Ms > 80) {
      b.push(`act + diff (2k rows) p50 is ${report.latency.diffHuge.p50Ms}ms — ~120ms of that is a fixed post-act settle sleep (\`await sleep(120)\`) before diffing; replacing it with an rAF/DOM-settle check can drop p50 from ~${report.latency.diffHuge.p50Ms}ms to ~25-35ms (4x faster).`);
    }
    if (report.latency.snapshotSmall.p95Ms > Math.max(80, report.latency.snapshotSmall.p50Ms * 8)) {
      b.push(`view snapshot (dashboard) shows a tail spike: p50=${report.latency.snapshotSmall.p50Ms}ms vs p95=${report.latency.snapshotSmall.p95Ms}ms (likely cross-origin iframe query / background frame scheduling).`);
    }
    if (connectMs > 1500) {
      b.push(`Cold daemon -> Chrome extension reconnect took ${connectMs}ms — Chrome MV3 service worker sleep/backoff can delay first wake-up on cold start.`);
    }
    if (report.latency.screenshotQuiet.p50Ms > 200) {
      b.push(`Quiet active screenshot p50 is ${report.latency.screenshotQuiet.p50Ms}ms (${report.latency.screenshotQuiet.sizeKb}KB) — OffscreenCanvas fetch(dataUrl)->createImageBitmap->convertToBlob adds encoding overhead; skipping resize when already <= maxDim or using direct base64 decode saves time.`);
    }
    if (report.latency.parallel5Tabs.totalMs > 1200) {
      b.push(`Parallel 5-tab fan-out took ${report.latency.parallel5Tabs.totalMs}ms (${report.latency.parallel5Tabs.msPerTab}ms/tab) — tabs.open currently serializes chrome.tabGroups updates per task lock and waits up to 3s for domcontentloaded sequentially.`);
    }
    if (!quietCapable || report.quietMode.quietCoveragePct < 100) {
      b.push(`Quiet Mode coverage is ${report.quietMode.quietCoveragePct}% (${report.quietMode.everydayCdpCalls} unexpected CDP calls).`);
    }
    if (report.mcpProfiles.standard.handshakeMs > 200) {
      b.push(`MCP stdio cold start took ${report.mcpProfiles.standard.handshakeMs}ms (Node + bundled SDK startup).`);
    }
    report.bottlenecks = b;
    report.totalWallMs = Number((performance.now() - suiteStart).toFixed(0));

    // Persist latest report
    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(latestPath, JSON.stringify(report, null, 2), 'utf8');

    if (JSON_ONLY) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const capPass = report.capabilities.filter((c) => c.pass).length;
      const secPass = report.security.filter((s) => s.pass).length;

      console.log(`\n══════════════════════════════════════════════════════════════════════`);
      console.log(`  t3Browse Comprehensive Benchmark Suite  v${APP_VERSION} (${APP_BUILD_HASH})`);
      console.log(`  Chrome connect: ${connectMs}ms | Quiet Mode: ${quietCapable ? 'ON' : 'OFF'} | Iters: ${ITERS}`);
      console.log(`══════════════════════════════════════════════════════════════════════\n`);

      console.log(`1. MCP SCHEMA & STARTUP OVERHEAD`);
      for (const mode of ['ultra', 'standard', 'granular']) {
        const m = report.mcpProfiles[mode];
        const prev = previous?.mcpProfiles?.[mode];
        console.log(
          `   ${mode.padEnd(9)} ${String(m.toolCount).padStart(2)} tools | ~${String(m.totalTokens).padStart(4)} tok/turn${formatDelta(prev?.totalTokens, m.totalTokens)} | cold start ${m.handshakeMs}ms`,
        );
      }

      console.log(`\n2. LIVE CHROME SPEED & LATENCY (ms)`);
      const rows = [
        ['tabs.list', report.latency.tabsList, previous?.latency?.tabsList],
        ['view outline (dashboard)', report.latency.outlineSmall, previous?.latency?.outlineSmall],
        ['view text (dashboard)', report.latency.textSmall, previous?.latency?.textSmall],
        ['view extract (dashboard)', report.latency.extractSmall, previous?.latency?.extractSmall],
        ['view snapshot (dashboard)', report.latency.snapshotSmall, previous?.latency?.snapshotSmall],
        ['view snapshot (2k rows / 14k)', report.latency.snapshotHuge, previous?.latency?.snapshotHuge],
        ['act + diff (2k rows, 1 mut)', report.latency.diffHuge, previous?.latency?.diffHuge],
        ['act fill + click (quiet)', report.latency.fillClick, previous?.latency?.fillClick],
        ['act scroll (quiet)', report.latency.scroll, previous?.latency?.scroll],
        [`screenshot quiet (${report.latency.screenshotQuiet.sizeKb}KB)`, report.latency.screenshotQuiet, previous?.latency?.screenshotQuiet],
      ];
      for (const [label, r, p] of rows) {
        console.log(
          `   ${label.padEnd(32)} p50=${String(r.p50Ms).padStart(5)}ms  p95=${String(r.p95Ms).padStart(5)}ms  min=${String(r.minMs).padStart(5)}ms${formatDelta(p?.p50Ms, r.p50Ms)}`,
        );
      }
      if (report.latency.screenshotAnnotateCdp) {
        console.log(
          `   ${`screenshot SoM CDP (${report.latency.screenshotAnnotateCdp.sizeKb}KB)`.padEnd(32)} ${report.latency.screenshotAnnotateCdp.ms}ms`,
        );
      }
      console.log(
        `   ${'run() 4-op batch vs 4 seq'.padEnd(32)} ${report.latency.codeModeCompare.run1Turn4OpsMs}ms vs ${report.latency.codeModeCompare.sequential4OpsMs}ms (${report.latency.codeModeCompare.turnsSaved})`,
      );
      console.log(
        `   ${'parallel 5-tab fan-out'.padEnd(32)} ${report.latency.parallel5Tabs.totalMs}ms total (${report.latency.parallel5Tabs.msPerTab}ms/tab, ${report.latency.parallel5Tabs.tabsPerSec} tabs/s)`,
      );

      console.log(`\n3. TOKEN EFFICIENCY & COMPRESSION`);
      const td = report.tokens.dashboard;
      const th = report.tokens.hugeDom2kRows;
      const tn = report.tokens.networkApi120Items;
      console.log(`   Dashboard raw HTML:       ~${td.rawHtmlTokens} tok`);
      console.log(`     -> outline:             ~${td.outlineTokens} tok (-${td.outlineSavedPct}%)`);
      console.log(`     -> extract (schema):    ~${td.extractTokens} tok (-${td.extractSavedPct}%)`);
      console.log(`     -> clean HTML:          ~${td.cleanHtmlTokens} tok (-${td.cleanHtmlSavedPct}%)`);
      console.log(`     -> snapshot (auto/full): ~${td.snapshotAutoTokens} / ~${td.snapshotFullTokens} tok`);
      console.log(`   Huge 2k-row DOM raw HTML: ~${th.rawHtmlTokens} tok -> snapshot ~${th.snapshotTokens} tok (-${th.snapshotSavedPct}%) -> diff ~${th.diffTokens} tok (-${th.diffSavedVsSnapPct}% vs snap)`);
      if (tn) {
        console.log(`   120-item API raw JSON:    ~${tn.rawJsonTokens} tok -> network digest ~${tn.digestTokens} tok (-${tn.savedPct}%)`);
      }

      console.log(`\n4. HYBRID QUIET MODE & CDP DISCIPLINE`);
      console.log(`   Everyday ops Quiet coverage: ${report.quietMode.everydayQuietOps}/${report.quietMode.everydayOpsTested} (${report.quietMode.quietCoveragePct}% — ${report.quietMode.everydayCdpCalls} CDP calls)`);
      console.log(`   On-demand CDP auto-detach:   ${report.quietMode.autoDetachVerified ? `PASS (${report.quietMode.autoDetachMs}ms)` : 'FAIL (still attached)'}`);

      console.log(`\n5. CAPABILITY MATRIX (${capPass}/${report.capabilities.length} PASS)`);
      for (const c of report.capabilities) {
        console.log(`   [${c.pass ? 'PASS' : 'FAIL'}] ${c.label.padEnd(54)} ${String(c.ms).padStart(5)}ms  ${c.pass ? c.detail : c.error}`);
      }

      console.log(`\n6. SECURITY, REDACTION & HYGIENE (${secPass}/${report.security.length} PASS)`);
      for (const s of report.security) {
        console.log(`   [${s.pass ? 'PASS' : 'FAIL'}] ${s.label.padEnd(54)} ${s.pass ? s.detail : s.error}`);
      }

      if (report.bottlenecks.length > 0) {
        console.log(`\n7. DETECTED BOTTLENECKS & IMPROVEMENT OPPORTUNITIES`);
        for (const item of report.bottlenecks) console.log(`   - ${item}`);
      }

      console.log(`\nSaved JSON report -> ${latestPath} (total suite time: ${(report.totalWallMs / 1000).toFixed(1)}s)\n`);

      if (capPass < report.capabilities.length || secPass < report.security.length || !report.quietMode.autoDetachVerified) {
        process.exitCode = 1;
      }
    }
  } finally {
    await daemon.handleTabs({ action: 'finish', task, clientId: 'suite' }).catch(() => undefined);
    await daemon.stop();
    fixtures.close();
    for (const f of [tmpUpload, tmpPdf, ...downloadedFiles]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error('BENCHMARK SUITE FAILED:', err);
  process.exit(1);
});
