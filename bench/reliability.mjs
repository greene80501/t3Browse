import assert from 'node:assert/strict';
import http from 'node:http';
import { APP_BUILD_HASH, T3BrowseDaemon } from '../dist/lib.mjs';

function startHttp(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

async function main() {
  // Two distinct origins: 127.0.0.1:<p1> embeds localhost:<p2> (true Chrome OOPiF!) + a tiny hidden noise iframe
  const widgetSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body style="font-family:sans-serif;padding:12px">
        <h3>Embedded Checkout Widget</h3>
        <label for="card">Card Number</label>
        <input id="card" autocomplete="cc-number" placeholder="4242..." />
        <label for="cvc">CVC</label>
        <input id="cvc" autocomplete="cc-csc" value="739" />
        <select aria-label="Country">
          <option value="US">United States</option>
          <option value="CA">Canada</option>
        </select>
        <button id="payBtn" onclick="document.getElementById('payOut').textContent='PAID:***' + document.getElementById('card').value.slice(-4) + ':' + document.querySelector('select').value">Pay Now</button>
        <div id="payOut">UNPAID</div>
      </body></html>`);
  });

  const mainSrv = await startHttp((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/autowait') {
      res.end(`<!doctype html>
        <html><body style="font-family:sans-serif;padding:24px">
          <button id="openPanel">Open Editor</button>
          <label style="position:relative;display:inline-block;width:24px;height:24px;border:1px solid #333">
            <input id="customChk" type="checkbox" style="opacity:0;width:24px;height:24px;margin:0" />
          </label>
          <div id="mount"></div>
          <div id="status">IDLE</div>
          <script>
            document.getElementById('openPanel').addEventListener('click', () => {
              setTimeout(() => {
                const mount = document.getElementById('mount');
                mount.innerHTML = '<input id="bio" aria-label="Bio" disabled /><button id="save" disabled>Save Bio</button>';
                document.getElementById('save').addEventListener('click', () => {
                  document.getElementById('status').textContent = 'SAVED:' + document.getElementById('bio').value;
                });
                setTimeout(() => {
                  document.getElementById('bio').disabled = false;
                  document.getElementById('save').disabled = false;
                }, 260);
              }, 240);
            });
          </script>
        </body></html>`);
      return;
    }

    if (req.url === '/scroll') {
      const feedItems = Array.from({ length: 60 }, (_, i) => `<div style="height:48px;border-bottom:1px solid #ddd">Feed Row #${i + 1}</div>`).join('');
      const modalItems = Array.from({ length: 40 }, (_, i) => `<div style="height:42px;border-bottom:1px solid #eee">Modal Item #${i + 1}</div>`).join('');
      res.end(`<!doctype html>
        <html style="height:100%;overflow:hidden"><body style="height:100%;margin:0;overflow:hidden;display:flex;flex-direction:column;font-family:sans-serif">
          <header style="height:48px;background:#111;color:#fff;padding:12px">Fixed App Shell <button id="showModal" onclick="document.getElementById('dlg').style.display='flex'">Open Modal</button></header>
          <div id="feed" style="flex:1;overflow-y:auto;padding:12px">${feedItems}</div>
          <div id="dlg" role="dialog" aria-modal="true" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);align-items:center;justify-content:center">
            <div style="background:#fff;width:420px;height:320px;display:flex;flex-direction:column;padding:12px">
              <h3>Modal Dialog</h3>
              <div id="modalScroll" style="flex:1;overflow-y:auto">${modalItems}</div>
            </div>
          </div>
        </body></html>`);
      return;
    }

    if (req.url === '/body-scroll') {
      const rows = Array.from({ length: 50 }, (_, i) => `<div style="height:48px">Body Row #${i + 1}</div>`).join('');
      res.end(`<!doctype html>
        <html style="height:100%;overflow:hidden"><body style="height:100%;margin:0;overflow-y:auto;font-family:sans-serif">${rows}</body></html>`);
      return;
    }

    // Cross-origin OOPiF page (with padding on iframe to test exact padding+border offset!)
    res.end(`<!doctype html>
      <html><body style="font-family:sans-serif;padding:24px">
        <h1>Storefront Parent</h1>
        <p>Below is a true cross-origin iframe (localhost inside 127.0.0.1):</p>
        <iframe id="xo" src="http://localhost:${widgetSrv.port}/widget" width="380" height="220" style="border:6px solid #999;padding:14px"></iframe>
        <iframe id="tiny" src="http://localhost:${widgetSrv.port}/pixel" width="1" height="1" style="opacity:0"></iframe>
      </body></html>`);
  });

  const daemon = new T3BrowseDaemon({ writeStateFile: false, daemonIdleShutdownMs: 0 });
  const daemonPort = await daemon.start();
  const task = 'Reliability Check';
  const results = [];

  try {
    // 1. Build-hash health verification
    const health = await (await fetch(`http://127.0.0.1:${daemonPort}/health`)).json();
    assert.equal(health.buildHash, APP_BUILD_HASH);
    assert.match(health.buildHash, /^[a-f0-9]{12}$/);
    results.push(`PASS 1. Build-hash health (${health.buildHash})`);

    // 2. Actionability Auto-Wait on real Chrome (mount delay 240ms + disabled delay 260ms -> 0 manual wait steps!)
    const tAuto = Date.now();
    const tabAuto = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${mainSrv.port}/autowait`, task })).tabId;
    const batchRes = await daemon.handleAct({
      tabId: tabAuto,
      steps: [
        { action: 'check', selector: '#customChk' },
        { action: 'click', text: 'Open Editor' },
        { action: 'fill', label: 'Bio', value: 'Quantum Builder' },
        { action: 'click', text: 'Save Bio' },
      ],
      returnView: 'none',
    });
    const chkVal = await daemon.engine.evalInTab(tabAuto, 'document.getElementById("customChk").checked');
    assert.equal(chkVal, true, 'opacity:0 custom checkbox must remain clickable/checkable');
    const statusText = await daemon.engine.evalInTab(tabAuto, 'document.getElementById("status").textContent');
    assert.equal(statusText, 'SAVED:Quantum Builder');

    // Verify stale ref fails fast (< 200ms)
    const tStale = Date.now();
    await assert.rejects(
      () => daemon.handleAct({ tabId: tabAuto, steps: [{ action: 'click', ref: 'e999', timeoutMs: 2000 }], returnView: 'none' }),
      /stale/i,
    );
    const staleMs = Date.now() - tStale;
    assert.ok(staleMs < 350, `Expected fast stale failure, got ${staleMs}ms`);
    results.push(`PASS 2. Actionability auto-wait (${Date.now() - tAuto}ms; batch saved "${statusText}"; stale ref failed in ${staleMs}ms)`);

    // 3. Inner scrollable containers (overflow:hidden body + inner feed + modal dialog priority)
    const tabScroll = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${mainSrv.port}/scroll`, task })).tabId;
    const s1 = await daemon.handleAct({ tabId: tabScroll, steps: [{ action: 'scroll', direction: 'down' }], returnView: 'none' });
    assert.match(s1.text, /div#feed/);
    const feedTop1 = await daemon.engine.evalInTab(tabScroll, 'document.getElementById("feed").scrollTop');
    assert.ok(feedTop1 >= 500, `Expected inner #feed to scroll, got scrollTop=${feedTop1}`);

    const sBottom = await daemon.handleAct({ tabId: tabScroll, steps: [{ action: 'scroll', direction: 'bottom' }], returnView: 'none' });
    assert.match(sBottom.text, /100% — at bottom/);

    // Now open modal dialog -> plain scroll should scroll #modalScroll instead of #feed!
    await daemon.handleAct({ tabId: tabScroll, steps: [{ action: 'click', text: 'Open Modal' }], returnView: 'none' });
    const sModal = await daemon.handleAct({ tabId: tabScroll, steps: [{ action: 'scroll', direction: 'down' }], returnView: 'none' });
    assert.match(sModal.text, /div#modalScroll/);
    const modalTop = await daemon.engine.evalInTab(tabScroll, 'document.getElementById("modalScroll").scrollTop');
    assert.ok(modalTop >= 500, `Expected modal scroller to move, got scrollTop=${modalTop}`);

    // Also verify html{overflow:hidden} + body{overflow-y:auto} scrolls body cleanly!
    const tabBodyScroll = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${mainSrv.port}/body-scroll`, task })).tabId;
    const sBody = await daemon.handleAct({ tabId: tabBodyScroll, steps: [{ action: 'scroll', direction: 'down' }], returnView: 'none' });
    const bodyTop = await daemon.engine.evalInTab(tabBodyScroll, 'document.body.scrollTop');
    assert.ok(bodyTop >= 500, `Expected body scroller to move, got body.scrollTop=${bodyTop}`);
    results.push(`PASS 3. Inner scrollable containers (feed=${feedTop1}px -> "${sBottom.text.trim()}", modal="${sModal.text.trim()}", body=${bodyTop}px "${sBody.text.trim()}")`);

    // 4. True cross-origin OOPiF (127.0.0.1 embedding localhost) snapshot + CVC masking + fill + select + click!
    const tabXo = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${mainSrv.port}/`, task })).tabId;
    await new Promise((r) => setTimeout(r, 500));
    const xoSnap = await daemon.handleView({ tabId: tabXo, mode: 'snapshot' });
    assert.match(xoSnap.text, /Embedded Checkout Widget/, 'OOPiF content should be inlined in snapshot');
    assert.match(xoSnap.text, /Pay Now/, 'OOPiF button should be inlined with sequential ref');
    assert.match(xoSnap.text, /val="••••"/, 'cc-csc CVC input MUST be masked in snapshot');
    assert.doesNotMatch(xoSnap.text, /739/, 'Plaintext CVC MUST NOT leak into snapshot');
    assert.doesNotMatch(xoSnap.text, /\/pixel/, '1x1 hidden iframe must be skipped');

    // Find the Pay Now ref from snapshot and verify padded iframe click + semantic fill/select + iframe host note!
    const payRefMatch = xoSnap.text.match(/\[(e\d+)\]\s+button\s+"Pay Now"/);
    assert.ok(payRefMatch, 'Should assign sequential eN ref to OOPiF button');
    const payRef = payRefMatch[1];

    const xoActRes = await daemon.handleAct({
      tabId: tabXo,
      steps: [
        { action: 'fill', label: 'Card Number', value: '4242-9999', timeoutMs: 400 },
        { action: 'select', label: 'Country', value: 'Canada', timeoutMs: 400 },
        { action: 'click', ref: payRef },
      ],
      returnView: 'none',
    });
    assert.match(xoActRes.text, /\(in iframe localhost:/, 'OOPiF step summary must report iframe host');
    const xoAfter = await daemon.handleView({ tabId: tabXo, mode: 'find', find: 'PAID:***9999:CA' });
    assert.match(xoAfter.text, /PAID:\*\*\*9999:CA/, 'Cross-origin OOPiF fill+select+click must update widget DOM');
    const xoSnapAfter = await daemon.handleView({ tabId: tabXo, mode: 'snapshot' });
    assert.match(xoSnapAfter.text, /input "Card Number" val="••••"/, 'Typed cc-number card value MUST be masked');
    assert.match(xoSnapAfter.text, /input "CVC" val="••••"/, 'cc-csc CVC value MUST be masked');
    assert.doesNotMatch(xoSnapAfter.text, /4242-9999/, 'Plaintext card number MUST NOT appear in snapshot');
    results.push(`PASS 4. True cross-origin OOPiF (inlined ${payRef}, padded border+padding click -> PAID:***9999:CA, cc-number & cc-csc masked, 1x1 hidden frame skipped)`);

    console.log('\nt3Browse Live Reliability Verification');
    for (const r of results) console.log('  ' + r);
  } finally {
    await daemon.handleTabs({ action: 'finish', task }).catch(() => undefined);
    await daemon.stop();
    mainSrv.server.closeAllConnections?.();
    widgetSrv.server.closeAllConnections?.();
    mainSrv.server.close();
    widgetSrv.server.close();
  }
}

main().catch((err) => {
  console.error('RELIABILITY CHECK FAILED:', err);
  process.exit(1);
});
