import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { T3BrowseDaemon } from '../dist/lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'dist', 'extension');
const binPath = path.join(rootDir, 'dist', 'bin.mjs');

function approxTokens(text) {
  return Math.ceil((text || '').length / 4);
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (url.pathname === '/api/secret') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            access_token: 'tok_live_supersecret_999',
            items: ['alpha', 'beta', 'gamma'],
          }),
        );
        return;
      }

      if (url.pathname === '/user-tab/pr/42') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>PR #42: Existing User Tab</title></head><body>
          <main>
            <h1>Pull Request #42</h1>
            <p id="status">Waiting for review</p>
            <button id="approveBtn" onclick="document.getElementById('status').textContent='Approved by t3Browse'">Approve PR</button>
          </main>
        </body></html>`);
        return;
      }

      if (url.pathname === '/spa') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>SPA Torture Test</title><style>
          body { font-family: sans-serif; padding: 20px; }
          #dropzone { width: 140px; height: 60px; border: 2px dashed #888; margin-top: 10px; }
          #dragitem { width: 80px; height: 30px; background: #2563eb; color: #fff; cursor: grab; }
          #editor { border: 1px solid #444; min-height: 40px; padding: 6px; }
        </style></head><body>
          <main>
            <h1>Interactive SPA</h1>
            <label for="email">Email</label>
            <input id="email" type="email" placeholder="you@example.com" />
            <label for="pw">Password</label>
            <input id="pw" type="password" value="hunter2" />
            <label for="role">Role</label>
            <select id="role">
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
              <option value="admin">Admin</option>
            </select>
            <label><input id="agree" type="checkbox" /> Accept terms</label>
            <div id="editor" contenteditable="true" aria-label="Rich notes">Initial draft</div>
            <input id="uploader" type="file" />
            <button id="submitBtn">Save Profile</button>
            <button id="popupBtn" onclick="window.open('/user-tab/pr/42', '_blank')">Open Popup</button>
            <div id="dragitem" draggable="true">Drag me (HTML5)</div>
            <div id="dropzone">Drop here (HTML5)</div>
            <div id="ptrdrag" style="width:80px;height:28px;background:#16a34a;color:#fff;margin-top:6px;">Drag pointer</div>
            <div id="ptrdrop" style="width:140px;height:40px;border:2px solid #16a34a;margin-top:4px;">Drop pointer</div>
            <pre id="output">idle</pre>
          </main>
          <script>
            const out = document.getElementById('output');
            let inputEvents = 0;
            document.getElementById('email').addEventListener('input', () => inputEvents++);
            document.getElementById('uploader').addEventListener('change', (e) => {
              const names = Array.from(e.target.files || []).map(f => f.name).join(',');
              out.textContent = 'uploaded:' + names;
            });
            document.getElementById('submitBtn').addEventListener('click', () => {
              out.textContent = JSON.stringify({
                email: document.getElementById('email').value,
                role: document.getElementById('role').value,
                agree: document.getElementById('agree').checked,
                notes: document.getElementById('editor').innerText.trim(),
                inputEvents,
              });
            });
            // HTML5 Drag & Drop
            document.getElementById('dragitem').addEventListener('dragstart', (e) => {
              e.dataTransfer.setData('text/plain', 'card-42');
            });
            document.getElementById('dropzone').addEventListener('dragover', (e) => e.preventDefault());
            document.getElementById('dropzone').addEventListener('drop', (e) => {
              e.preventDefault();
              out.textContent = 'html5-dropped:' + e.dataTransfer.getData('text/plain');
            });
            // Pointer mousedown/mouseup drag
            let ptrDragging = false;
            document.getElementById('ptrdrag').addEventListener('mousedown', () => { ptrDragging = true; });
            document.getElementById('ptrdrop').addEventListener('mouseup', () => {
              if (ptrDragging) { out.textContent = 'ptr-dropped!'; ptrDragging = false; }
            });
          </script>
        </body></html>`);
        return;
      }

      if (url.pathname === '/iframe-child') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif">
          <h2>Inside Iframe</h2>
          <input id="frameInput" placeholder="Iframe value" />
          <button id="frameBtn" onclick="document.getElementById('frameRes').textContent='Frame Clicked:' + document.getElementById('frameInput').value">Frame Action</button>
          <div id="frameRes">waiting</div>
        </body></html>`);
        return;
      }

      if (url.pathname === '/nested') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Shadow & Iframe Test</title></head><body style="padding:20px">
          <h1>Shadow DOM + Iframes</h1>
          <div id="shadowHost"></div>
          <div id="shadowResult">shadow-idle</div>
          <div style="height: 200px"></div>
          <iframe id="childFrame" src="/iframe-child" width="420" height="160" style="border:1px solid #333"></iframe>
          <iframe id="sandboxFrame" sandbox="allow-scripts" srcdoc="<p>Sandboxed</p>" width="200" height="60"></iframe>
          <script>
            const host = document.getElementById('shadowHost');
            const sr = host.attachShadow({ mode: 'open' });
            sr.innerHTML = '<style>button{padding:8px 16px;}</style><button id="sbtn">Shadow Button</button>';
            sr.getElementById('sbtn').addEventListener('click', () => {
              document.getElementById('shadowResult').textContent = 'shadow-clicked';
            });
          </script>
        </body></html>`);
        return;
      }

      if (url.pathname === '/dialogs') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Dialog Torture</title></head><body style="padding:20px">
          <h1>Dialogs</h1>
          <button id="alertBtn" onclick="window.alert('Alert Boom!'); document.getElementById('dlgOut').textContent='alert-done';">Trigger Alert</button>
          <button id="confirmBtn" onclick="document.getElementById('dlgOut').textContent = window.confirm('Confirm delete?') ? 'confirmed' : 'cancelled';">Trigger Confirm</button>
          <button id="promptBtn" onclick="document.getElementById('dlgOut').textContent = 'prompt:' + window.prompt('Code?');">Trigger Prompt</button>
          <div id="dlgOut">ready</div>
        </body></html>`);
        return;
      }

      if (url.pathname === '/huge') {
        const rows = Math.min(5000, Math.max(100, Number(url.searchParams.get('rows') || 2000)));
        const navLinks = Array.from({ length: 40 }, (_, i) => `<a href="#nav-${i}">Nav Item ${i}</a>`).join(' ');
        const rowHtml = Array.from(
          { length: rows },
          (_, i) =>
            `<tr id="r${i}"><td>#${i}</td><td>Project Item ${i}</td><td>Active</td><td><button onclick="document.getElementById('sel').textContent='Picked #${i}'">Select ${i}</button></td></tr>`,
        ).join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Huge DOM (${rows} rows)</title></head><body>
          <header><nav>${navLinks}</nav></header>
          <main>
            <h1>Inventory (${rows} items)</h1>
            <div id="sel">none</div>
            <button id="mutateBtn" onclick="document.getElementById('sel').textContent='Mutated Row 0'">Mutate One Row</button>
            <div style="display:none">${'<span class="hidden-junk">Invisible junk node</span>'.repeat(500)}</div>
            <table><tbody>${rowHtml}</tbody></table>
          </main>
          <footer>${navLinks}</footer>
        </body></html>`);
        return;
      }

      if (url.pathname === '/api-lab') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>API & Emulation Lab</title></head><body style="padding:20px">
          <h1>API Lab</h1>
          <button id="fetchBtn">Run Fetch</button>
          <div id="apiOut">idle</div>
          <script>
            document.getElementById('fetchBtn').addEventListener('click', async () => {
              console.log('starting fetch');
              console.warn('sample warning');
              console.error('sample error');
              const r = await fetch('/api/secret', { headers: { Authorization: 'Bearer super-secret-jwt' } });
              const data = await r.json();
              document.getElementById('apiOut').textContent = 'loaded:' + data.items.length;
            });
          </script>
        </body></html>`);
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function measureMcpSchemaTokens() {
  const child = spawn(process.execPath, [binPath, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    throw new Error(`MCP timeout waiting for ${id}`);
  };
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1.0' } },
  });
  const init = await wait(1);
  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const list = await wait(2);
  child.stdin.end();
  await new Promise((r) => child.on('exit', r));

  const toolsJson = JSON.stringify(list.result.tools);
  const instr = init.result.instructions || '';
  return {
    toolCount: list.result.tools.length,
    toolNames: list.result.tools.map((t) => t.name),
    schemaChars: toolsJson.length,
    schemaTokens: approxTokens(toolsJson),
    instructionsTokens: approxTokens(instr),
  };
}

/**
 * Benchmarks t3Browse directly against your CURRENT running Google Chrome instance!
 * NEVER launches a new browser app. Runs all test tabs inside temporary background
 * Chrome tab groups and cleans them all up at the end.
 */
async function main() {
  const { server: fixtureServer, baseUrl } = await startFixtureServer();
  const tokenPath = path.join(os.homedir(), '.t3browse', 'token');
  if (!fs.existsSync(tokenPath)) {
    throw new Error('Token not found. Run `npm.cmd run build` first.');
  }
  const token = fs.readFileSync(tokenPath, 'utf8').trim();

  // If a daemon is already running on 19222, shut it down cleanly so benchmark owns the live socket
  try {
    await fetch('http://127.0.0.1:19222/shutdown', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    await new Promise((r) => setTimeout(r, 300));
  } catch {
    // not running
  }

  const daemon = new T3BrowseDaemon({
    token,
    writeStateFile: false,
    borrowedIdleDetachMs: 1800,
    ownedIdleTtlMs: 300_000,
    clientExitGraceMs: 250,
    daemonIdleShutdownMs: 0,
  });

  const daemonPort = await daemon.start(19222);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3browse-bench-'));
  const uploadTmpFile = path.join(tmpDir, 'hello-upload.txt');
  fs.writeFileSync(uploadTmpFile, 'Uploaded by t3Browse benchmark!\n');
  const pdfOutPath = path.join(tmpDir, 'bench-out.pdf');

  const metrics = [];
  const failures = [];

  async function bench(name, fn) {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const ms = Math.round(performance.now() - t0);
      metrics.push({ name, ok: true, ms, detail: detail || '' });
      console.log(`  PASS  ${name.padEnd(50)} ${String(ms).padStart(5)}ms  ${detail || ''}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const msg = err instanceof Error ? err.message : String(err);
      metrics.push({ name, ok: false, ms, detail: msg });
      failures.push({ name, error: msg });
      console.error(`  FAIL  ${name.padEnd(50)} ${String(ms).padStart(5)}ms  ${msg}`);
    }
  }

  try {
    console.log(`\nt3Browse Live Current-Chrome Benchmark`);
    console.log(`  Daemon:  127.0.0.1:${daemonPort}`);
    console.log(`  Fixture: ${baseUrl}`);

    // 1. Always measure MCP schema tokens first (works even before Chrome connects)
    await bench('1. MCP schema token footprint', async () => {
      const m = await measureMcpSchemaTokens();
      assert.equal(m.toolCount, 5);
      return `5 tools = ~${m.schemaTokens} schema tokens + ~${m.instructionsTokens} instr tokens`;
    });

    // Wait for the user's CURRENT Chrome extension to connect (up to 10s)
    const connStart = performance.now();
    const waitMs = Number(process.env.T3BROWSE_BENCH_WAIT_MS || 10_000);
    const deadline = Date.now() + waitMs;
    while (!daemon.isConnected() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }

    if (!daemon.isConnected()) {
      console.log(`\n  Waiting for t3Browse extension in your current Chrome...`);
      console.log(`  Load unpacked once in chrome://extensions -> ${extDir}`);
      console.log(`  (Then re-run \`npm.cmd run bench\` — never opens a new Chrome app!)\n`);
      process.exitCode = 2;
      return;
    }

    console.log(`  Connected to your current Chrome in ${Math.round(performance.now() - connStart)}ms (zero prompts!)\n`);

    // 2. Existing tab hopping (open a normal ungrouped tab via raw chrome or verify existing tabs list + attach!)
    await bench('2. Existing Chrome tab list & in-place hop', async () => {
      const all = (await daemon.handleTabs({ action: 'list', clientId: 'bench-user' })).data;
      assert.ok(all.length >= 1, 'Expected at least 1 open tab in your current Chrome');

      // Find a non-chrome:// user tab if present, and verify attaching does NOT move or regroup it!
      const candidate = all.find(
        (t) => t.ownership === 'user' && /^https?:\/\//i.test(t.url) && !t.url.includes('chromewebstore'),
      );
      if (candidate) {
        const beforeGroupId = candidate.groupId;
        const beforeGroupTitle = candidate.groupTitle;
        const attached = await daemon.handleTabs({
          action: 'use',
          url: candidate.url,
          clientId: 'bench-user',
        });
        assert.equal(attached.tabId, candidate.tabId);
        assert.equal(attached.data.ownership, 'borrowed');
        assert.equal(attached.data.groupId, beforeGroupId, 'User tab MUST NOT change tab group!');
        assert.equal(attached.data.groupTitle, beforeGroupTitle);

        const snap = await daemon.handleView({
          tabId: candidate.tabId,
          mode: 'snapshot',
          maxChars: 3000,
          clientId: 'bench-user',
        });
        assert.ok(snap.text.length > 20);

        // Release immediately (NEVER closes user tab!)
        await daemon.handleTabs({ action: 'release', tabId: candidate.tabId, clientId: 'bench-user' });
        const after = (await daemon.handleTabs({ action: 'list', clientId: 'bench-user' })).data;
        const stillThere = after.find((t) => t.tabId === candidate.tabId);
        assert.ok(stillThere, 'User tab MUST remain open after release');
        assert.equal(stillThere.attached, false, 'Debugger MUST detach on release');
        assert.equal(stillThere.groupId, beforeGroupId, 'User tab group MUST stay unchanged');
        return `hopped into your live tab #${candidate.tabId} (${approxTokens(snap.text)} tok), released untouched`;
      }
      return `listed ${all.length} tabs (no http(s) user tab open to hop into right now)`;
    });

    // 3. Complex SPA: controlled inputs, password masking, select, checkbox, contenteditable, upload, drag, batch act
    let spaTabId;
    await bench('3. Complex SPA batched flow + upload + drag', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/spa`,
        task: 't3Browse Bench',
        color: 'blue',
        clientId: 'bench-spa',
      });
      spaTabId = opened.tabId;
      assert.equal(opened.data.groupTitle, 't3Browse Bench');
      assert.equal(opened.data.ownership, 'owned');

      const snap = await daemon.handleView({ tabId: spaTabId, mode: 'snapshot', clientId: 'bench-spa' });
      assert.match(snap.text, /val="••••"/, 'Password value MUST be masked in snapshot');
      assert.doesNotMatch(snap.text, /hunter2/, 'Plaintext password MUST NOT leak');

      const emailRef = snap.text.match(/\[(e\d+)\] input:email/)?.[1];
      const roleRef = snap.text.match(/\[(e\d+)\] select/)?.[1];
      const agreeRef = snap.text.match(/\[(e\d+)\] checkbox/)?.[1];
      const editorRef = snap.text.match(/\[(e\d+)\] editable/)?.[1];
      const submitRef = snap.text.match(/\[(e\d+)\] button "Save Profile"/)?.[1];
      assert.ok(emailRef && roleRef && agreeRef && editorRef && submitRef, `Missing refs in:\n${snap.text}`);

      const batchRes = await daemon.handleAct({
        tabId: spaTabId,
        steps: [
          { action: 'fill', ref: emailRef, value: 'alex@t3browse.dev' },
          { action: 'select', ref: roleRef, value: 'Admin' },
          { action: 'check', ref: agreeRef },
          { action: 'fill', ref: editorRef, value: 'Updated rich text!' },
          { action: 'click', ref: submitRef },
        ],
        returnView: 'diff',
        clientId: 'bench-spa',
      });

      const outRaw = await daemon.engine.evalInTab(spaTabId, 'document.getElementById("output").textContent');
      const outJson = JSON.parse(outRaw);
      assert.equal(outJson.email, 'alex@t3browse.dev');
      assert.equal(outJson.role, 'admin');
      assert.equal(outJson.agree, true);
      assert.equal(outJson.notes, 'Updated rich text!');
      assert.ok(outJson.inputEvents >= 1, 'SPA input event must fire');

      await daemon.handleAct({
        tabId: spaTabId,
        action: 'upload',
        selector: '#uploader',
        files: [uploadTmpFile],
        returnView: 'none',
        clientId: 'bench-spa',
      });
      const uploadOut = await daemon.engine.evalInTab(spaTabId, 'document.getElementById("output").textContent');
      assert.equal(uploadOut, 'uploaded:hello-upload.txt');

      await daemon.handleAct({
        tabId: spaTabId,
        action: 'drag',
        selector: '#dragitem',
        toSelector: '#dropzone',
        returnView: 'none',
        clientId: 'bench-spa',
      });
      const html5DragOut = await daemon.engine.evalInTab(spaTabId, 'document.getElementById("output").textContent');
      assert.equal(html5DragOut, 'html5-dropped:card-42');

      await daemon.handleAct({
        tabId: spaTabId,
        action: 'drag',
        selector: '#ptrdrag',
        toSelector: '#ptrdrop',
        returnView: 'none',
        clientId: 'bench-spa',
      });
      const ptrDragOut = await daemon.engine.evalInTab(spaTabId, 'document.getElementById("output").textContent');
      assert.equal(ptrDragOut, 'ptr-dropped!');

      return `5-step batch + upload + HTML5 & pointer drag ok, diff=${approxTokens(batchRes.text)} tok`;
    });

    // 4. Shadow DOM + Nested Same-Origin Iframe coordinates + Cross-Origin Iframe
    await bench('4. Shadow DOM + same-origin iframe click/fill', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/nested`,
        task: 't3Browse Bench',
        clientId: 'bench-spa',
      });
      const tabId = opened.tabId;
      await daemon.handleAct({ tabId, action: 'wait', ms: 300, returnView: 'none', clientId: 'bench-spa' });

      const snap = await daemon.handleView({ tabId, mode: 'snapshot', clientId: 'bench-spa' });
      const shadowBtnRef = snap.text.match(/\[(e\d+)\] button "Shadow Button"/)?.[1];
      const frameInputRef = snap.text.match(/\[(e\d+)\] input "Iframe value"/)?.[1];
      const frameBtnRef = snap.text.match(/\[(e\d+)\] button "Frame Action"/)?.[1];
      assert.ok(shadowBtnRef, `Shadow button missing:\n${snap.text}`);
      assert.ok(frameInputRef && frameBtnRef, `Iframe controls missing:\n${snap.text}`);

      const res = await daemon.handleAct({
        tabId,
        steps: [
          { action: 'click', ref: shadowBtnRef },
          { action: 'fill', ref: frameInputRef, value: 'iframe-ok' },
          { action: 'click', ref: frameBtnRef },
        ],
        returnView: 'none',
        clientId: 'bench-spa',
      });
      assert.doesNotMatch(res.text, /overlapped by/, 'Shadow DOM button must not report false occlusion');

      const shadowResult = await daemon.engine.evalInTab(tabId, 'document.getElementById("shadowResult").textContent');
      assert.equal(shadowResult, 'shadow-clicked');

      const frameRes = await daemon.engine.evalInTab(
        tabId,
        'document.getElementById("childFrame").contentDocument.getElementById("frameRes").textContent',
      );
      assert.equal(frameRes, 'Frame Clicked:iframe-ok');
      return 'shadow click + iframe fill/click exact coords ok';
    });

    // 5. JS Dialog Torture (alert, confirm batch, prompt batch — zero deadlocks!)
    await bench('5. JS alert / confirm / prompt (zero deadlock)', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/dialogs`,
        task: 't3Browse Dialogs',
        clientId: 'bench-dlg',
      });
      const tabId = opened.tabId;
      try {
        const snap = await daemon.handleView({ tabId, mode: 'snapshot', clientId: 'bench-dlg' });
        const alertRef = snap.text.match(/\[(e\d+)\] button "Trigger Alert"/)?.[1];
        const confirmRef = snap.text.match(/\[(e\d+)\] button "Trigger Confirm"/)?.[1];
        const promptRef = snap.text.match(/\[(e\d+)\] button "Trigger Prompt"/)?.[1];
        assert.ok(alertRef && confirmRef && promptRef);

        const alertClick = await daemon.handleAct({ tabId, action: 'click', ref: alertRef, clientId: 'bench-dlg' });
        assert.match(alertClick.text, /JavaScript alert dialog open.*Alert Boom!/);
        await daemon.handleAct({ tabId, action: 'dialog', accept: true, returnView: 'none', clientId: 'bench-dlg' });
        const out1 = await daemon.engine.evalInTab(tabId, 'document.getElementById("dlgOut").textContent');
        assert.equal(out1, 'alert-done');

        await daemon.handleAct({
          tabId,
          steps: [
            { action: 'click', ref: confirmRef },
            { action: 'dialog', accept: true },
          ],
          returnView: 'none',
          clientId: 'bench-dlg',
        });
        const out2 = await daemon.engine.evalInTab(tabId, 'document.getElementById("dlgOut").textContent');
        assert.equal(out2, 'confirmed');

        await daemon.handleAct({
          tabId,
          steps: [
            { action: 'click', ref: promptRef },
            { action: 'dialog', accept: true, promptText: '4242' },
          ],
          returnView: 'none',
          clientId: 'bench-dlg',
        });
        const out3 = await daemon.engine.evalInTab(tabId, 'document.getElementById("dlgOut").textContent');
        assert.equal(out3, 'prompt:4242');
        return 'alert + confirm + prompt handled cleanly without hangs';
      } finally {
        await daemon.handleTabs({ action: 'finish', task: 't3Browse Dialogs', clientId: 'bench-dlg' });
      }
    });

    // 6. Massive 2,000-row DOM (~14,000 nodes) Latency & Token Savings Benchmark
    await bench('6. Huge DOM (2,000 rows / ~14k nodes) speed & tokens', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/huge?rows=2000`,
        task: 't3Browse HugeDOM',
        clientId: 'bench-huge',
      });
      const tabId = opened.tabId;
      try {
        const rawHtmlLen = await daemon.engine.evalInTab(tabId, 'document.documentElement.outerHTML.length');

        const tSnap = performance.now();
        const snap = await daemon.handleView({ tabId, mode: 'snapshot', maxChars: 10000, clientId: 'bench-huge' });
        const snapMs = Math.round(performance.now() - tSnap);

        assert.doesNotMatch(snap.text, /Invisible junk node/, 'Hidden display:none nodes must be skipped');
        assert.ok(snap.text.length <= 10600, `Snapshot exceeded budget: ${snap.text.length}`);

        const mutRef = snap.text.match(/\[(e\d+)\] button "Mutate One Row"/)?.[1];
        assert.ok(mutRef, 'Mutate button should be found');

        const tDiff = performance.now();
        const diffAct = await daemon.handleAct({
          tabId,
          action: 'click',
          ref: mutRef,
          returnView: 'diff',
          clientId: 'bench-huge',
        });
        const diffMs = Math.round(performance.now() - tDiff);
        assert.match(diffAct.text, /\+ .*Mutated Row 0/);

        const rawTok = approxTokens('x'.repeat(rawHtmlLen));
        const snapTok = approxTokens(snap.text);
        const diffTok = approxTokens(diffAct.text);
        const savingsPct = Math.round((1 - diffTok / snapTok) * 100);
        return `snap=${snapMs}ms (${snapTok} tok vs ${rawTok} raw HTML tok), diff=${diffMs}ms (${diffTok} tok, -${savingsPct}%)`;
      } finally {
        await daemon.handleTabs({ action: 'finish', task: 't3Browse HugeDOM', clientId: 'bench-huge' });
      }
    });

    // 7. Network Body Redaction + Console + Emulation/Resize + Screenshot + PDF
    await bench('7. Network bodies, console, resize, screenshot, PDF', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/api-lab`,
        task: 't3Browse API',
        clientId: 'bench-api',
      });
      const tabId = opened.tabId;

      try {
        await daemon.handleManage({ action: 'capture_start', tabId, clientId: 'bench-api' });
        await daemon.handleManage({
          action: 'resize',
          tabId,
          width: 640,
          height: 480,
          clientId: 'bench-api',
        });
        const desktopW = await daemon.engine.evalInTab(tabId, 'window.innerWidth');
        assert.equal(desktopW, 640);

        await daemon.handleManage({
          action: 'emulate',
          tabId,
          width: 390,
          height: 844,
          mobile: true,
          colorScheme: 'dark',
          clientId: 'bench-api',
        });

        const dims = await daemon.engine.evalInTab(
          tabId,
          '({ w: window.innerWidth, dark: window.matchMedia("(prefers-color-scheme: dark)").matches })',
        );
        assert.equal(dims.w, 390);
        assert.equal(dims.dark, true);

        await daemon.handleAct({
          tabId,
          steps: [
            { action: 'click', selector: '#fetchBtn' },
            { action: 'wait', text: 'loaded:3' },
          ],
          returnView: 'none',
          clientId: 'bench-api',
        });

        const net = await daemon.handleView({
          tabId,
          mode: 'network',
          filter: '/api/secret',
          includeBodies: true,
          clientId: 'bench-api',
        });
        assert.match(net.text, /GET 200/);
        assert.match(net.text, /\[REDACTED\]/, 'access_token in JSON body must be redacted');
        assert.doesNotMatch(net.text, /tok_live_supersecret_999/);
        assert.equal(net.data[0].requestHeaders.Authorization, '[REDACTED]');

        const con = await daemon.handleView({ tabId, mode: 'console', clientId: 'bench-api' });
        assert.match(con.text, /starting fetch/);
        assert.match(con.text, /sample error/);

        const shot = await daemon.handleView({ tabId, mode: 'screenshot', clientId: 'bench-api' });
        assert.ok(shot.image?.base64 && shot.image.base64.length > 500);
        const shotKb = Math.round((shot.image.base64.length * 3) / 4 / 1024);

        await daemon.handleView({ tabId, mode: 'pdf', savePath: pdfOutPath, clientId: 'bench-api' });
        assert.ok(fs.existsSync(pdfOutPath));
        assert.equal(fs.readFileSync(pdfOutPath).subarray(0, 5).toString('ascii'), '%PDF-');

        return `640px+390px dark ok, net redacted, shot=${shotKb}KB, PDF ok`;
      } finally {
        await daemon.handleTabs({ action: 'finish', task: 't3Browse API', clientId: 'bench-api' });
      }
    });

    // 8. Concurrent Multi-Agent Storm + Group Rename/Collapse + Popup Adoption + Code-Mode Run + Full Cleanup!
    await bench('8. Concurrency (5 parallel tabs) + group + popup + cleanup', async () => {
      const opened = await Promise.all([
        daemon.handleTabs({ action: 'open', url: `${baseUrl}/spa`, task: 'Storm A', clientId: 'cA' }),
        daemon.handleTabs({ action: 'open', url: `${baseUrl}/spa`, task: 'Storm A', clientId: 'cA' }),
        daemon.handleTabs({ action: 'open', url: `${baseUrl}/spa`, task: 'Storm A', clientId: 'cA' }),
        daemon.handleTabs({ action: 'open', url: `${baseUrl}/dialogs`, task: 'Storm B', clientId: 'cB' }),
        daemon.handleTabs({ action: 'open', url: `${baseUrl}/dialogs`, task: 'Storm B', clientId: 'cB' }),
      ]);

      const groupIdsA = new Set(opened.slice(0, 3).map((r) => r.data.groupId));
      const groupIdsB = new Set(opened.slice(3, 5).map((r) => r.data.groupId));
      assert.equal(groupIdsA.size, 1, `Expected 1 Chrome tab group for Storm A, got ${groupIdsA.size}`);
      assert.equal(groupIdsB.size, 1, `Expected 1 Chrome tab group for Storm B, got ${groupIdsB.size}`);
      assert.notEqual([...groupIdsA][0], [...groupIdsB][0]);

      const grpUpd = await daemon.handleTabs({
        action: 'group',
        task: 'Storm A',
        newTitle: 'Storm A Renamed',
        collapsed: true,
        color: 'purple',
        clientId: 'cA',
      });
      assert.equal(grpUpd.data.title, 'Storm A Renamed');
      assert.equal(grpUpd.data.collapsed, true);

      const stormTab0 = opened[0].tabId;
      await daemon.handleAct({ tabId: stormTab0, action: 'click', selector: '#popupBtn', returnView: 'none', clientId: 'cA' });
      await new Promise((r) => setTimeout(r, 500));
      const allTabs = (await daemon.handleTabs({ action: 'list', clientId: 'cA' })).data;
      const ownedStormA = allTabs.filter((t) => t.ownership === 'owned' && t.task === 'Storm A Renamed');
      assert.ok(ownedStormA.length >= 4, `Expected popup adopted into Storm A Renamed (>=4 tabs), got ${ownedStormA.length}`);

      const runRes = await daemon.handleRun({
        tabId: opened[3].tabId,
        code: `
          const t = await page.title();
          await tabs.finish('Storm A Renamed');
          await tabs.finish('Storm B');
          await tabs.finish('t3Browse Bench');
          return { title: t, cleaned: true };
        `,
        clientId: 'cB',
      });
      assert.match(runRes.text, /"cleaned": true/);

      const afterTabs = (await daemon.handleTabs({ action: 'list', clientId: 'bench-user' })).data;
      const remainingOwned = afterTabs.filter((t) => t.ownership === 'owned');
      assert.equal(remainingOwned.length, 0, `Expected 0 leftover owned tabs, found ${remainingOwned.length}`);
      return '5 concurrent tabs -> 2 groups, popup adopted, 0 leaked tabs';
    });

    // 9. Rapid 20-step throughput stress loop (p50 / p95 ms per operation)
    await bench('9. Rapid 20-op throughput stress (fill + click + diff)', async () => {
      const opened = await daemon.handleTabs({
        action: 'open',
        url: `${baseUrl}/spa`,
        task: 't3Browse Speed',
        clientId: 'bench-speed',
      });
      const tabId = opened.tabId;
      try {
        const snap = await daemon.handleView({ tabId, mode: 'snapshot', clientId: 'bench-speed' });
        const emailRef = snap.text.match(/\[(e\d+)\] input:email/)?.[1];
        const submitRef = snap.text.match(/\[(e\d+)\] button "Save Profile"/)?.[1];
        assert.ok(emailRef && submitRef);

        const times = [];
        for (let i = 0; i < 20; i++) {
          const t0 = performance.now();
          await daemon.handleAct({
            tabId,
            steps: [
              { action: 'fill', ref: emailRef, value: `user${i}@t3browse.dev` },
              { action: 'click', ref: submitRef },
            ],
            returnView: 'none',
            clientId: 'bench-speed',
          });
          times.push(performance.now() - t0);
        }
        times.sort((a, b) => a - b);
        const p50 = Math.round(times[Math.floor(times.length * 0.5)]);
        const p95 = Math.round(times[Math.floor(times.length * 0.95)]);
        const finalOut = await daemon.engine.evalInTab(tabId, 'JSON.parse(document.getElementById("output").textContent).email');
        assert.equal(finalOut, 'user19@t3browse.dev');
        return `20x (fill+click): p50=${p50}ms, p95=${p95}ms`;
      } finally {
        await daemon.handleTabs({ action: 'finish', task: 't3Browse Speed', clientId: 'bench-speed' });
      }
    });

    console.log('\n────────────────────────────────────────────────────────────');
    console.log(`Passed: ${metrics.filter((m) => m.ok).length}/${metrics.length} live Chrome benchmark tests`);
    if (failures.length > 0) {
      console.error('\nFAILURES:');
      for (const f of failures) console.error(`  - ${f.name}: ${f.error}`);
      process.exitCode = 1;
    }
  } finally {
    // Safety cleanup: make sure zero benchmark owned tabs remain in user's Chrome!
    if (daemon.isConnected()) {
      for (const task of ['t3Browse Bench', 't3Browse Dialogs', 't3Browse HugeDOM', 't3Browse API', 't3Browse Speed', 'Storm A', 'Storm A Renamed', 'Storm B']) {
        await daemon.handleTabs({ action: 'finish', task, clientId: 'cleanup' }).catch(() => undefined);
      }
    }
    await daemon.stop();
    fixtureServer.closeAllConnections?.();
    fixtureServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
