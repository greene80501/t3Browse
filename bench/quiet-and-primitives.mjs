import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { T3BrowseDaemon } from '../dist/lib.mjs';

function startHttp(handler, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, host, () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function main() {
  // Server B on a separate port of 127.0.0.1 (genuinely cross-origin relative to Server A, without Windows IPv6 localhost lag)
  const iframeSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
      <head><title>Cross-Origin Iframe</title></head>
      <body style="font-family:sans-serif;padding:12px">
        <h2>Embedded Widget</h2>
        <p>Cross-origin quiet iframe content</p>
        <input id="code" aria-label="Promo code" placeholder="Promo code" />
        <button id="applyBtn" onclick="document.getElementById('msg').textContent='APPLIED:' + document.getElementById('code').value">Apply Code</button>
        <span id="msg">WAITING</span>
      </body></html>`);
  }, '127.0.0.1');

  // Server A on 127.0.0.1
  const mainSrv = await startHttp((req, res) => {
    if (req.url === '/api/delayed') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, source: 'live-server' }));
      }, 150);
      return;
    }

    if (req.url === '/download/check.txt') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="t3browse-live-check.txt"',
      });
      res.end('t3Browse live download verification payload\n');
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
      <head><title>t3Browse Quiet & Primitives Lab</title></head>
      <body style="font-family:sans-serif;padding:20px">
        <main>
          <h1>Quiet Mode Lab</h1>
          <p>Primary host page on 127.0.0.1</p>
          <input id="note" aria-label="Note" placeholder="Type note" />
          <button id="saveNote" onclick="document.getElementById('noteOut').textContent='SAVED:' + document.getElementById('note').value">Save Note</button>
          <span id="noteOut">EMPTY</span>

          <hr />
          <button id="delayedBtn" onclick="fetch('/api/delayed').then(r=>r.json()).then(d=>{document.getElementById('delayedOut').textContent='DELAYED:'+d.source})">Fetch Delayed</button>
          <span id="delayedOut">IDLE</span>

          <button id="routeBtn" onclick="Promise.all([fetch('/api/mocked').then(async r=>({s:r.status,t:await r.text()})), fetch('/api/blocked').then(()=>'UNEXPECTED',()=>'BLOCKED')]).then(([m,b])=>{document.getElementById('routeOut').textContent=m.s+'|'+m.t+'|'+b})">Test Routes</button>
          <span id="routeOut">IDLE</span>

          <a id="dlLink" href="/download/check.txt">Download File</a>

          <hr />
          <iframe id="xframe" src="http://127.0.0.1:${iframeSrv.port}/" style="width:420px;height:180px;border:1px solid #999"></iframe>
          <div style="height:1000px"></div>
        </main>
      </body></html>`);
  }, '127.0.0.1');

  const daemon = new T3BrowseDaemon({ writeStateFile: false, daemonIdleShutdownMs: 0 });
  await daemon.start();
  const task = 'Quiet & Primitives Check';
  const out = [];
  const downloadedFiles = [];

  // Spy on daemon -> extension calls to prove Quiet Mode uses ZERO debugger/CDP RPCs
  const cdpRpcs = [];
  const origCall = daemon.call.bind(daemon);
  daemon.call = async (method, params, timeoutMs) => {
    if (method === 'debugger.attach' || method === 'debugger.send') {
      cdpRpcs.push(method === 'debugger.send' ? `${method}:${params?.method}` : method);
    }
    return origCall(method, params, timeoutMs);
  };

  try {
    // 1. Open tab & verify extension supports Hybrid Quiet Mode + Quiet Cross-Origin Frames
    const opened = await daemon.handleTabs({
      action: 'open',
      url: `http://127.0.0.1:${mainSrv.port}/`,
      task,
      focus: true,
    });
    const tabId = opened.tabId;

    assert.equal(
      daemon.hasScriptingOps(),
      true,
      'Chrome extension does not advertise scriptingOps — click Reload on t3Browse in chrome://extensions first!',
    );
    assert.equal(
      daemon.hasScriptingFrames(),
      true,
      'Chrome extension does not advertise scriptingFrames — click Reload on t3Browse in chrome://extensions first!',
    );

    // Wait briefly for cross-origin iframe to finish rendering
    await new Promise((r) => setTimeout(r, 350));

    // 2. Full Quiet Mode suite (reads, extract, snapshot, diff, DOM actions, scroll, active screenshot, cross-origin iframe) -> ZERO CDP!
    cdpRpcs.length = 0;

    const outline = await daemon.handleView({ tabId, mode: 'outline' });
    assert.match(outline.text, /Quiet Mode Lab/);

    const txt = await daemon.handleView({ tabId, mode: 'text' });
    assert.match(txt.text, /Primary host page/);
    assert.match(txt.text, /Cross-origin quiet iframe content/);

    const md = await daemon.handleView({ tabId, mode: 'markdown' });
    assert.match(md.text, /Embedded Widget/);

    const extData = await daemon.handleView({ tabId, mode: 'extract', schema: { heading: 'h1' } });
    assert.equal(extData.data.heading, 'Quiet Mode Lab');

    const snap = await daemon.handleView({ tabId, mode: 'snapshot' });
    assert.match(snap.text, /Save Note/);
    assert.match(snap.text, new RegExp(`<iframe "http://127\\.0\\.0\\.1:${iframeSrv.port}/"`));
    assert.match(snap.text, /Apply Code/);

    // Extract iframe refs for Promo code input and Apply Code button
    const promoRef = snap.text.match(/\[(e\d+)\]\s+(?:text|textbox|input)\s+"Promo code"/)?.[1];
    const applyRef = snap.text.match(/\[(e\d+)\]\s+button\s+"Apply Code"/)?.[1];
    assert.ok(promoRef && applyRef, `Expected quiet iframe refs in snapshot:\n${snap.text}`);

    await daemon.handleAct({
      tabId,
      steps: [
        { action: 'fill', label: 'Note', value: 'hello-quiet' },
        { action: 'click', text: 'Save Note' },
        { action: 'fill', ref: promoRef, value: 'SAVE50' },
        { action: 'click', ref: applyRef },
        { action: 'scroll', direction: 'down', amount: 300 },
        { action: 'scroll', direction: 'up', amount: 300 },
      ],
      returnView: 'none',
    });

    const afterText = await daemon.handleView({ tabId, mode: 'text' });
    assert.match(afterText.text, /SAVED:hello-quiet/);
    assert.match(afterText.text, /APPLIED:SAVE50/);

    const shot = await daemon.handleView({ tabId, mode: 'screenshot' });
    assert.ok(shot.image?.base64 && shot.image.base64.length > 500);

    assert.equal(
      cdpRpcs.length,
      0,
      `Expected ZERO debugger/CDP RPCs during Quiet Mode + cross-origin iframe flow, got: ${cdpRpcs.join(', ')}`,
    );
    out.push('PASS 1. Hybrid Quiet Mode + cross-origin iframe (outline/text/md/extract/snapshot/fill/click/scroll/screenshot: 0 CDP calls)');

    // 3. Storage set / read / clear with automatic secret redaction
    const syntheticSecret = ['demo', 'secret', 'token', '987654321'].join('-');
    const setLocal = await daemon.handleManage({
      action: 'storage',
      tabId,
      storageOp: 'set',
      storageType: 'localStorage',
      key: 'ui_theme',
      value: 'dark',
    });
    assert.match(setLocal.text, /localStorage: set ui_theme = dark/);

    const setSecretLocal = await daemon.handleManage({
      action: 'storage',
      tabId,
      storageOp: 'set',
      storageType: 'localStorage',
      key: 'auth_token',
      value: syntheticSecret,
    });
    assert.match(setSecretLocal.text, /\[REDACTED\]/);
    assert.doesNotMatch(setSecretLocal.text, new RegExp(syntheticSecret));

    const setCookie = await daemon.handleManage({
      action: 'storage',
      tabId,
      storageOp: 'set',
      storageType: 'cookies',
      key: 'session_secret',
      value: syntheticSecret,
    });
    assert.match(setCookie.text, /cookies: set session_secret = \[REDACTED\]/);

    const readAll = await daemon.handleManage({ action: 'storage', tabId, storageOp: 'read', storageType: 'all' });
    assert.match(readAll.text, /ui_theme = dark/);
    assert.match(readAll.text, /auth_token = \[REDACTED\]/);
    assert.match(readAll.text, /session_secret = \[REDACTED\]/);
    assert.doesNotMatch(readAll.text, new RegExp(syntheticSecret));

    await daemon.handleManage({ action: 'storage', tabId, storageOp: 'clear', storageType: 'all' });
    out.push('PASS 2. Storage set/read/clear (localStorage + cookies; safe values visible, secrets strictly [REDACTED])');

    // 4. CDP Fetch request routing (mock + block) & Fetch.disable cleanup
    await daemon.handleManage({
      action: 'route',
      tabId,
      routeOp: 'add',
      urlPattern: '/api/mocked',
      status: 201,
      body: '{"mocked":true}',
    });
    await daemon.handleManage({
      action: 'route',
      tabId,
      routeOp: 'add',
      urlPattern: '/api/blocked',
      block: true,
    });
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), true);

    await daemon.handleAct({
      tabId,
      steps: [
        { action: 'click', selector: '#routeBtn' },
        { action: 'wait', text: '201|{"mocked":true}|BLOCKED', timeoutMs: 5000 },
      ],
      returnView: 'none',
    });

    const routeList = await daemon.handleManage({ action: 'route', tabId, routeOp: 'list' });
    assert.match(routeList.text, /\[MOCK 201\] \/api\/mocked \(hits: 1\)/);
    assert.match(routeList.text, /\[BLOCK\] \/api\/blocked \(hits: 1\)/);

    await daemon.handleManage({ action: 'route', tabId, routeOp: 'clear' });
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), false);
    out.push('PASS 3. CDP Fetch routing (mocked 201 JSON + blocked request + clean Fetch.disable release)');

    // 5. Event-driven waitForResponse with temporary Network.enable cleanup
    const waitRes = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'click', selector: '#delayedBtn' },
        { action: 'wait', responseUrl: '/api/delayed', responseStatus: 200, timeoutMs: 5000 },
      ],
      returnView: 'none',
    });
    assert.match(waitRes.text, /wait response (?:[A-Z]+ )?200/);
    assert.equal(daemon.engine.hasPersistentCdpHold(tabId), false);
    out.push('PASS 4. Event-driven waitForResponse (matched 200 /api/delayed & released temporary Network.enable)');

    // 6. Downloads tracking & act wait download
    const dlAct = await daemon.handleAct({
      tabId,
      steps: [
        { action: 'click', selector: '#dlLink' },
        { action: 'wait', download: true, text: 't3browse-live-check', timeoutMs: 8000 },
      ],
      returnView: 'none',
    });
    assert.match(dlAct.text, /t3browse-live-check/);
    const dlView = await daemon.handleView({ tabId, mode: 'downloads', filter: 't3browse-live-check', limit: 5 });
    assert.match(dlView.text, /t3browse-live-check\.txt/);
    if (Array.isArray(dlView.data)) {
      for (const item of dlView.data) {
        if (item?.filename && String(item.filename).includes('t3browse-live-check')) {
          downloadedFiles.push(String(item.filename));
        }
      }
    }
    out.push('PASS 5. Downloads tracking + act wait download (captured & verified t3browse-live-check.txt)');

    // 7. Human-only safety status & rolling actionLog
    const safety = await daemon.handleSafetyStatus();
    assert.equal(safety.ok, true);
    assert.equal(safety.paused, false);
    assert.ok(Array.isArray(safety.protectedDomains));
    out.push(`PASS 6. Safety status endpoint reachable (paused=${safety.paused}, protected=${safety.protectedDomains.length})`);

    console.log('\nt3Browse Live Quiet Mode & Primitives Verification');
    for (const line of out) console.log('  ' + line);
  } finally {
    await daemon.handleTabs({ action: 'finish', task }).catch(() => undefined);
    await daemon.stop();
    mainSrv.server.closeAllConnections?.();
    mainSrv.server.close();
    iframeSrv.server.closeAllConnections?.();
    iframeSrv.server.close();
    for (const file of downloadedFiles) {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

main().catch((err) => {
  console.error('QUIET & PRIMITIVES VERIFICATION FAILED:', err);
  process.exit(1);
});
