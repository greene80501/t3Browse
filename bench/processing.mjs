import assert from 'node:assert/strict';
import http from 'node:http';
import { T3BrowseDaemon } from '../dist/lib.mjs';

function startHttp(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ server: srv, port: srv.address().port }));
  });
}

async function main() {
  const srv = await startHttp((req, res) => {
    if (req.url === '/api/leaderboard') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const items = Array.from({ length: 120 }, (_, i) => ({
        rank: i + 1,
        model: `QLDPC-Solver-${i + 1}`,
        score: Number((0.99 - i * 0.001).toFixed(4)),
        api_key: `sk-secret-token-${'a'.repeat(24)}-${i}`,
      }));
      res.end(JSON.stringify({ benchmark: 'r72', total: items.length, items }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/longdoc') {
      const paras = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${String(i + 1).padStart(2, '0')}: Quantum error correction with low-density parity-check codes achieves constant encoding rate and linear distance scaling across benchmark iteration ${i + 1}.</p>`).join('\n');
      res.end(`<!doctype html><html><head><title>Long Paper</title></head><body><main><h1>Long Paper</h1>${paras}</main></body></html>`);
      return;
    }

    res.end(`<!doctype html>
      <html>
      <head>
        <title>Extract & SoM</title>
        <meta name="csrf-token" content="csrf_secret_xyz_987" />
      </head>
      <body style="font-family:sans-serif;padding:24px">
        <main>
          <h1>GrayBench Leaderboard</h1>
          <div class="tags"><span class="tag">qLDPC</span><span class="tag">Surface</span><span class="tag">Color</span></div>
          <input id="pw" type="password" value="supersecret99" />
          <textarea id="pkey" name="private_key">-----BEGIN PRIVATE KEY-----SUPERSECRET-----</textarea>
          <div id="shadow-host"></div>
          <button id="loadApi" onclick="fetch('/api/leaderboard').then(r=>r.json()).then(d=>{document.getElementById('apiState').textContent='LOADED:'+d.total})">Load API</button>
          <span id="apiState">IDLE</span>
          <button id="openModal" onclick="document.getElementById('topDlg').showModal()">Open Modal</button>
          <dialog id="topDlg"><p>Modal Prompt</p><button id="dlgClose" onclick="this.closest('dialog').close()">Close Modal</button></dialog>
          <table>
            <thead><tr><th>Rank</th><th>Solver</th><th>Score</th><th>Repo</th></tr></thead>
            <tbody>
              <tr><td>1</td><td>Bivariate-Alpha</td><td>0.985</td><td><a href="/solvers/alpha">Alpha</a></td></tr>
              <tr><td>2</td><td>LiftConn-Beta</td><td>0.971</td><td><a href="/solvers/beta">Beta</a></td></tr>
              <tr><td>3</td><td>HyperGraph-Gamma</td><td>0.954</td><td><a href="/solvers/gamma">Gamma</a></td></tr>
              ${Array.from({ length: 15 }, (_, i) => `<tr><td>${i + 4}</td><td>ExtraSolver-${i + 4}</td><td>0.${900 - i}</td><td><a href="/solvers/s${i + 4}">S${i + 4}</a></td></tr>`).join('')}
            </tbody>
          </table>
          <div style="height:1200px"></div>
          <section id="offscreen-card" style="padding:16px;border:1px solid #ccc">
            <h2>Offscreen Action Card</h2>
            <button id="offscreenBtn">Offscreen Save</button>
          </section>
        </main>
        <script>
          const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
          sh.innerHTML = '<span class="shadow-val">ShadowQuantum42</span>';
        </script>
      </body></html>`);
  });

  const daemon = new T3BrowseDaemon({ writeStateFile: false, daemonIdleShutdownMs: 0 });
  await daemon.start();
  const task = 'Group1 Check';
  const out = [];

  try {
    // 1. Chunk pagination on text, markdown, and html (verifying lossless chunk concatenation)
    const tDoc = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${srv.port}/longdoc`, task })).tabId;
    const stripHeader = (t) => t.replace(/^# [^\n]+\n\n/, '');
    const stripFooter = (t) => t.replace(/\n\n\[chars [^\]]+\]$/, '');
    const fullDoc = await daemon.handleView({ tabId: tDoc, mode: 'text', maxChars: 50000 });
    const fullBody = stripHeader(fullDoc.text);

    const c1 = await daemon.handleView({ tabId: tDoc, mode: 'text', offset: 0, maxChars: 1200 });
    assert.equal(c1.data.hasMore, true);
    assert.ok(c1.data.nextOffset > 0);
    assert.match(c1.text, /Paragraph 01:/);
    assert.match(c1.text, /nextOffset:/);

    let assembled = stripFooter(stripHeader(c1.text));
    let cursor = c1.data.nextOffset;
    let pages = 1;
    let sawEnd = false;
    while (cursor !== null && pages < 20) {
      const next = await daemon.handleView({ tabId: tDoc, mode: 'text', offset: cursor, maxChars: 1200 });
      pages++;
      assembled += stripFooter(stripHeader(next.text));
      if (!next.data.hasMore) {
        assert.match(next.text, /Paragraph 40:/);
        assert.match(next.text, /\| end\]/);
        sawEnd = true;
        break;
      }
      assert.ok(next.data.nextOffset > cursor, 'nextOffset must advance strictly');
      cursor = next.data.nextOffset;
    }
    assert.equal(sawEnd, true, 'Pagination must reach Paragraph 40 cleanly');
    assert.equal(assembled, fullBody, 'Concatenating paginated text chunks must be lossless');

    const md1 = await daemon.handleView({ tabId: tDoc, mode: 'markdown', offset: 0, maxChars: 1200 });
    assert.equal(md1.data.hasMore, true);
    const html1 = await daemon.handleView({ tabId: tDoc, mode: 'html', offset: 0, maxChars: 1200 });
    assert.equal(html1.data.hasMore, true);
    out.push(`PASS 1. Chunk pagination (streamed ${c1.data.totalChars} chars losslessly across ${pages} chunks; text/md/html ok)`);

    // 2. Structured extract mode + rawHtml/textarea/CSRF masking + Shadow DOM + valid-JSON truncation + JSON-Schema guard
    const tMain = (await daemon.handleTabs({ action: 'open', url: `http://127.0.0.1:${srv.port}/`, task })).tabId;

    // 2a. rawHtml must mask password input, sensitive textarea, and CSRF meta tag!
    const rawHtmlDoc = await daemon.handleView({ tabId: tMain, mode: 'html', selector: 'html', rawHtml: true, maxChars: 20000 });
    assert.doesNotMatch(rawHtmlDoc.text, /supersecret99/, 'rawHtml must mask password input value');
    assert.doesNotMatch(rawHtmlDoc.text, /BEGIN PRIVATE KEY/, 'rawHtml must mask sensitive textarea');
    assert.doesNotMatch(rawHtmlDoc.text, /csrf_secret_xyz_987/, 'rawHtml must mask CSRF meta content');

    // 2b. extract rejects JSON-Schema-shaped input cleanly
    await assert.rejects(
      () => daemon.handleView({ tabId: tMain, mode: 'extract', schema: { type: 'object', properties: { title: { type: 'string' } } } }),
      /CSS selector map/i,
    );

    const extRes = await daemon.handleView({
      tabId: tMain,
      mode: 'extract',
      schema: {
        title: 'h1',
        tags: ['.tag'],
        shadowVal: '.shadow-val',
        secretInput: '#pw@value',
        secretKey: '#pkey@text',
        badField: 'div[[invalid',
        rows: {
          selector: 'tbody tr',
          limit: 3,
          fields: {
            rank: 'td:nth-child(1)',
            solver: 'td:nth-child(2)',
            score: 'td:nth-child(3)',
            repo: 'a@href',
          },
        },
      },
    });
    assert.equal(extRes.data.title, 'GrayBench Leaderboard');
    assert.deepEqual(extRes.data.tags, ['qLDPC', 'Surface', 'Color']);
    assert.equal(extRes.data.shadowVal, 'ShadowQuantum42', 'extract must pierce Shadow DOM');
    assert.equal(extRes.data.secretInput, '••••', 'sensitive @value must be masked');
    assert.equal(extRes.data.secretKey, '••••', 'sensitive textarea @text must be masked');
    assert.ok(Array.isArray(extRes.data._errors) && extRes.data._errors.length === 1, 'invalid field selector must be reported in _errors');
    assert.equal(extRes.data.rows.length, 3);
    assert.equal(extRes.data.rows[0].solver, 'Bivariate-Alpha');
    assert.match(extRes.data.rows[0].repo, /\/solvers\/alpha$/);

    // 2c. CSRF meta masking in extract + valid JSON when truncated by small maxChars
    const csrfExt = await daemon.handleView({ tabId: tMain, mode: 'extract', selector: 'head', schema: { csrf: 'meta[name="csrf-token"]@content' } });
    assert.equal(csrfExt.data.csrf, '••••', 'CSRF meta @content must be masked');

    const truncExt = await daemon.handleView({
      tabId: tMain,
      mode: 'extract',
      maxChars: 500,
      schema: {
        rows: { selector: 'tbody tr', fields: { rank: 'td:nth-child(1)', solver: 'td:nth-child(2)', repo: 'a@href' } },
      },
    });
    const parsedTrunc = JSON.parse(truncExt.text);
    assert.ok(parsedTrunc._truncated, 'truncated extract output must stay valid JSON with _truncated metadata');

    const runExt = await daemon.handleRun({
      tabId: tMain,
      code: `const d = await page.extract({ title: 'h1', count: ['tbody tr'] }); return { title: d.title, n: d.count.length };`,
    });
    assert.match(runExt.text, /"n": 18/);
    out.push(`PASS 2. Structured extract & masking (rawHtml/textarea/CSRF masked, Shadow DOM pierced, valid-JSON truncation, JSON-Schema guard ok)`);

    // 3. Smart network JSON digest + redaction + requestId drill-down
    await daemon.handleManage({ action: 'capture_start', tabId: tMain, console: false, network: true });
    await daemon.handleAct({
      tabId: tMain,
      steps: [
        { action: 'click', text: 'Load API' },
        { action: 'wait', text: 'LOADED:120' },
      ],
      returnView: 'none',
    });
    const netRes = await daemon.handleView({ tabId: tMain, mode: 'network', includeBodies: true });
    assert.match(netRes.text, /"count":120/);
    assert.match(netRes.text, /\[REDACTED\]/);
    assert.doesNotMatch(netRes.text, /sk-secret-token/);
    const reqIdMatch = netRes.text.match(/\[id=([^\]]+)\]\s+http:\/\/127\.0\.0\.1:\d+\/api\/leaderboard/);
    assert.ok(reqIdMatch, 'Expected [id=...] tag on API request');
    const drillRes = await daemon.handleView({ tabId: tMain, mode: 'network', filter: reqIdMatch[1], includeBodies: true });
    assert.match(drillRes.text, /QLDPC-Solver-1/);
    assert.doesNotMatch(drillRes.text, /sk-secret-token/);
    out.push(`PASS 3. Smart network JSON digest (120-item API summarized to ${netRes.text.length} chars, secrets redacted, filter:${reqIdMatch[1]} ok)`);

    // 4. Set-of-Marks annotated screenshot (viewport, <dialog>.showModal() top-layer, and clipped offscreen element) + cleanup
    const somRes = await daemon.handleView({ tabId: tMain, mode: 'screenshot', annotate: true });
    assert.ok(somRes.image?.base64 && somRes.image.base64.length > 500);
    assert.match(somRes.text, /annotated JPEG screenshot/i);
    assert.match(somRes.text, /refs:.*Load API/);
    assert.equal(await daemon.engine.evalInTab(tMain, 'Boolean(document.getElementById("__t3b_som_overlay"))'), false);

    // 4b. Clipped annotated screenshot on off-screen element uses doc coords + captureBeyondViewport
    const clipSom = await daemon.handleView({ tabId: tMain, mode: 'screenshot', selector: '#offscreen-card', annotate: true });
    assert.ok(clipSom.image?.base64 && clipSom.image.base64.length > 300);
    assert.match(clipSom.text, /Offscreen Save/, 'clipped off-screen SoM screenshot must label buttons inside the clipped element');
    assert.equal(await daemon.engine.evalInTab(tMain, 'Boolean(document.getElementById("__t3b_som_overlay"))'), false);

    // 4c. Top-layer <dialog>.showModal() annotated screenshot renders cleanly & cleans up
    await daemon.handleAct({ tabId: tMain, steps: [{ action: 'click', text: 'Open Modal' }], returnView: 'none' });
    const modalSom = await daemon.handleView({ tabId: tMain, mode: 'screenshot', annotate: true });
    assert.ok(modalSom.image?.base64 && modalSom.image.base64.length > 500);
    assert.match(modalSom.text, /Close Modal/);
    const leftoverOverlay = await daemon.engine.evalInTab(tMain, 'Boolean(document.getElementById("__t3b_som_overlay"))');
    assert.equal(leftoverOverlay, false, 'Set-of-Marks overlay MUST be removed after screenshot');
    out.push(`PASS 4. Set-of-Marks annotated screenshot (viewport + clipped offscreen + top-layer <dialog>; overlay cleaned=true)`);

    console.log('\nt3Browse Live Group 1 Processing Verification');
    for (const line of out) console.log('  ' + line);
  } finally {
    await daemon.handleTabs({ action: 'finish', task }).catch(() => undefined);
    await daemon.stop();
    srv.server.closeAllConnections?.();
    srv.server.close();
  }
}

main().catch((err) => {
  console.error('GROUP 1 VERIFICATION FAILED:', err);
  process.exit(1);
});
