import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.resolve(__dirname, '..', 'dist', 'bin.mjs');

function approxTokens(str) {
  return Math.ceil((str || '').length / 4);
}

async function measureMcpProfile(mode) {
  const args = mode === 'standard' ? [binPath, 'mcp'] : [binPath, 'mcp', '--tools', mode];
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
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('MCP timeout for ' + mode);
  };
  try {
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
    const toolsJson = JSON.stringify(list.result.tools);
    const instr = init.result.instructions || '';
    return {
      mode,
      toolCount: list.result.tools.length,
      toolNames: list.result.tools.map((t) => t.name),
      schemaChars: toolsJson.length,
      schemaTokens: approxTokens(toolsJson),
      instrTokens: approxTokens(instr),
      totalTokens: approxTokens(toolsJson) + approxTokens(instr),
    };
  } finally {
    child.stdin.end();
    await new Promise((r) => setTimeout(r, 150));
    child.kill();
  }
}

async function callDaemon(tool, payload) {
  const dir = path.join(os.homedir(), '.t3browse');
  const token = fs.readFileSync(path.join(dir, 'token'), 'utf8').trim();
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.json'), 'utf8'));
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${state.port}/tool/${tool}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: 'token-bench', ...payload }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return { ...json, ms: Date.now() - t0 };
}

async function main() {
  console.log('=== 1. MCP Schema Overhead Comparison ===');
  for (const mode of ['ultra', 'standard', 'granular']) {
    const m = await measureMcpProfile(mode);
    console.log(
      `  ${m.mode.padEnd(9)} | ${String(m.toolCount).padStart(2)} tools | schema ~${m.schemaTokens} tok + instr ~${m.instrTokens} tok = ~${m.totalTokens} tok/turn | [${m.toolNames.join(', ')}]`,
    );
  }

  // Wait for extension connection (up to 35s)
  console.log('\n=== 2. Live Chrome Token & Latency Benchmark ===');
  const listRes = await callDaemon('tabs', { action: 'list' });
  const rawListChars = (listRes.data || [])
    .map((t) => `#${t.tabId} ${t.title} — ${t.url}`)
    .join('\n').length;
  const compactListChars = listRes.text.length;
  console.log(
    `  tabs.list (${(listRes.data || []).length} tabs): raw ~${approxTokens('x'.repeat(rawListChars))} tok -> compacted ~${approxTokens(listRes.text)} tok (${Math.round((1 - compactListChars / Math.max(1, rawListChars)) * 100)}% saved, ${listRes.ms}ms)`,
  );

  const task = 'Token Bench';
  try {
    // A. One-turn open + outline on grayarealabs.com/research
    const openOutline = await callDaemon('tabs', {
      action: 'open',
      url: 'https://grayarealabs.com/research',
      task,
      view: 'outline',
    });
    const tab1 = openOutline.tabId;
    console.log(`\n  [grayarealabs.com/research] (tab #${tab1})`);
    console.log(`    1-turn open + outline:     ~${approxTokens(openOutline.text)} tok (${openOutline.ms}ms)`);
    console.log('    outline preview:\n      ' + openOutline.text.split('\n').slice(0, 12).join('\n      '));

    const fullSnap = await callDaemon('view', { tabId: tab1, mode: 'snapshot', scope: 'full' });
    const autoSnap = await callDaemon('view', { tabId: tab1, mode: 'snapshot', scope: 'auto' });
    const pageText = await callDaemon('view', { tabId: tab1, mode: 'text' });
    const pageMd = await callDaemon('view', { tabId: tab1, mode: 'markdown' });
    const sec2Text = await callDaemon('view', { tabId: tab1, mode: 'text', section: 's2' });
    const rawHtml = await callDaemon('view', { tabId: tab1, mode: 'html', section: 's2', rawHtml: true, maxChars: 100000 });
    const cleanHtml = await callDaemon('view', { tabId: tab1, mode: 'html', section: 's2', rawHtml: false });
    const findHit = await callDaemon('view', { tabId: tab1, mode: 'find', find: 'GrayBench' });
    const linksHit = await callDaemon('view', { tabId: tab1, mode: 'links' });
    const secShot = await callDaemon('view', { tabId: tab1, mode: 'screenshot', section: 's2' });

    console.log(`    snapshot (scope:"full"):   ~${approxTokens(fullSnap.text)} tok (${fullSnap.ms}ms)`);
    console.log(`    snapshot (scope:"auto"):   ~${approxTokens(autoSnap.text)} tok (${autoSnap.ms}ms)`);
    console.log(`    view mode:"text":          ~${approxTokens(pageText.text)} tok (${pageText.ms}ms)`);
    console.log(`    view mode:"markdown":      ~${approxTokens(pageMd.text)} tok (${pageMd.ms}ms)`);
    console.log(`    view text (section:"s2"):  ~${approxTokens(sec2Text.text)} tok (${sec2Text.ms}ms)`);
    console.log(`    raw HTML (section:"s2"):   ~${approxTokens(rawHtml.text)} tok (${rawHtml.ms}ms)`);
    console.log(`    clean HTML (section:"s2"): ~${approxTokens(cleanHtml.text)} tok (${cleanHtml.ms}ms) — ${Math.round((1 - cleanHtml.text.length / Math.max(1, rawHtml.text.length)) * 100)}% smaller!`);
    console.log(`    view mode:"find":          ~${approxTokens(findHit.text)} tok (${findHit.ms}ms)`);
    console.log(`    view mode:"links":         ~${approxTokens(linksHit.text)} tok (${linksHit.ms}ms)`);
    console.log(`    section screenshot (s2):   ${secShot.text} (${secShot.ms}ms)`);

    // B. Table-heavy SPA: qarena.ai leaderboard
    const openTbl = await callDaemon('tabs', {
      action: 'open',
      url: 'https://qarena.ai/b/qldpc/leaderboard?i=r72',
      task,
      view: 'outline',
    });
    const tab2 = openTbl.tabId;
    await callDaemon('act', { tabId: tab2, steps: [{ action: 'wait', ms: 1200 }], returnView: 'none' });
    const tblOutline = await callDaemon('view', { tabId: tab2, mode: 'outline' });
    const tblFull = await callDaemon('view', { tabId: tab2, mode: 'snapshot', scope: 'full' });
    const tblAuto = await callDaemon('view', { tabId: tab2, mode: 'snapshot', scope: 'auto' });
    const tblTables = await callDaemon('view', { tabId: tab2, mode: 'tables', limit: 15 });
    const tblFind = await callDaemon('view', { tabId: tab2, mode: 'find', find: 'Bivariate' });
    const tblRawHtml = await callDaemon('view', { tabId: tab2, mode: 'html', rawHtml: true, maxChars: 100000 });
    const tblCleanHtml = await callDaemon('view', { tabId: tab2, mode: 'html', rawHtml: false, maxChars: 100000 });

    console.log(`\n  [qarena.ai/b/qldpc/leaderboard?i=r72] (tab #${tab2})`);
    console.log(`    outline:                   ~${approxTokens(tblOutline.text)} tok (${tblOutline.ms}ms)`);
    console.log(`    snapshot (scope:"full"):   ~${approxTokens(tblFull.text)} tok (${tblFull.ms}ms)`);
    console.log(`    snapshot (scope:"auto"):   ~${approxTokens(tblAuto.text)} tok (${tblAuto.ms}ms)`);
    console.log(`    view mode:"tables"(15):    ~${approxTokens(tblTables.text)} tok (${tblTables.ms}ms)`);
    console.log(`    view mode:"find":          ~${approxTokens(tblFind.text)} tok (${tblFind.ms}ms)`);
    console.log(`    raw HTML (main):           ~${approxTokens(tblRawHtml.text)} tok (${tblRawHtml.ms}ms)`);
    console.log(`    clean HTML (main):         ~${approxTokens(tblCleanHtml.text)} tok (${tblCleanHtml.ms}ms) — ${Math.round((1 - tblCleanHtml.text.length / Math.max(1, tblRawHtml.text.length)) * 100)}% smaller!`);

    // C. Semantic click with ZERO prior snapshot!
    const openHome = await callDaemon('tabs', {
      action: 'open',
      url: 'https://grayarealabs.com',
      task,
    });
    const tab3 = openHome.tabId;
    const semClick = await callDaemon('act', {
      tabId: tab3,
      steps: [{ action: 'click', text: 'Research' }],
      returnView: 'none',
    });
    await callDaemon('act', { tabId: tab3, steps: [{ action: 'wait', ms: 600 }], returnView: 'none' });
    const urlAfter = await callDaemon('run', { tabId: tab3, code: 'return await page.url();' });
    console.log(`\n  [Zero-snapshot semantic click on grayarealabs.com]`);
    console.log(`    act({click, text:"Research"}): "${semClick.text}" (${semClick.ms}ms) -> ${urlAfter.text.replace(/\n/g, ' ')}`);

    // D. Single-turn `run` progressive disclosure pipeline
    const runPipe = await callDaemon('run', {
      tabId: tab1,
      code: `
        const outline = await page.outline();
        const s1Html = await page.readSectionHtml('s1');
        const links = await page.readLinks('github');
        return {
          outlineTokens: Math.ceil(outline.length / 4),
          s1HtmlTokens: Math.ceil(s1Html.length / 4),
          githubLinks: links.split('\\n').slice(0, 5),
        };
      `,
    });
    console.log(`\n  [1-turn run() progressive pipeline] (${runPipe.ms}ms)`);
    console.log('    ' + runPipe.text.replace(/\n/g, '\n    '));
  } finally {
    const fin = await callDaemon('tabs', { action: 'finish', task });
    console.log(`\n  Cleanup: ${fin.text}`);
  }
}

main().catch((err) => {
  console.error('BENCH FAILED:', err);
  process.exit(1);
});
