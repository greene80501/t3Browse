import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const binPath = path.join(rootDir, 'dist', 'bin.mjs');

const token = fs.readFileSync(path.join(os.homedir(), '.t3browse', 'token'), 'utf8').trim();
const daemonState = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.t3browse', 'daemon.json'), 'utf8'));
const base = `http://127.0.0.1:${daemonState.port}`;

async function call(endpoint, body) {
  const res = await fetch(`${base}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function main() {
  const results = [];
  const runCase = async (name, fn) => {
    const t0 = performance.now();
    try {
      const detail = await fn();
      const ms = Math.round(performance.now() - t0);
      results.push({ name, ok: true, ms, detail });
      console.log(`  PASS  ${name.padEnd(48)} ${String(ms).padStart(5)}ms  ${detail}`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const msg = err instanceof Error ? err.message : String(err);
      results.push({ name, ok: false, ms, detail: msg });
      console.error(`  FAIL  ${name.padEnd(48)} ${String(ms).padStart(5)}ms  ${msg}`);
      process.exitCode = 1;
    }
  };

  console.log(`\nt3Browse Chaos & Recovery Torture Suite (live Chrome on :${daemonState.port})\n`);

  // 8a. Restricted chrome:// page rejection (no crash, instant clean error, zero wasted tab!)
  await runCase('8a. Restricted chrome:// page fails safely', async () => {
    const opened = await call('/tool/tabs', {
      action: 'open',
      url: 'chrome://settings',
      task: 'Test 8: Chaos',
      clientId: 'chaos-1',
    });
    assert.equal(opened.status, 500);
    assert.match(opened.json.error, /restricted|internal|cannot automate/i);
    return `clean refusal: "${opened.json.error.slice(0, 75)}"`;
  });

  // 8b. Dead host / connection refused fails gracefully & closes cleanly
  await runCase('8b. Dead host / ECONNREFUSED handled without hang', async () => {
    const opened = await call('/tool/tabs', {
      action: 'open',
      url: 'http://127.0.0.1:19999/does-not-exist',
      task: 'Test 8: DeadHost',
      clientId: 'chaos-2',
    });
    assert.equal(opened.status, 200);
    const tabId = opened.json.tabId;
    try {
      // Chrome renders chrome-error://chromewebdata/ on connection refused — should not hang!
      const snap = await call('/tool/view', { tabId, mode: 'snapshot', clientId: 'chaos-2' });
      assert.ok(snap.status === 200 || snap.status === 500);
      return `non-blocking response (status=${snap.status})`;
    } finally {
      await call('/tool/tabs', { action: 'finish', task: 'Test 8: DeadHost', clientId: 'chaos-2' });
    }
  });

  // 8c. Mid-task debugger detach recovery (simulating clicking Cancel on Chrome's debugging bar!)
  await runCase('8c. Mid-task debugger detach auto-recovers', async () => {
    const opened = await call('/tool/tabs', {
      action: 'open',
      url: 'https://example.com',
      task: 'Test 8: Detach',
      clientId: 'chaos-3',
    });
    assert.equal(opened.status, 200);
    const tabId = opened.json.tabId;
    try {
      const s1 = await call('/tool/view', { tabId, mode: 'snapshot', clientId: 'chaos-3' });
      assert.equal(s1.status, 200);
      assert.match(s1.json.text, /Example Domain/);

      // Detach debugger behind the engine's back (same as clicking Cancel on Chrome debugging bar)
      await call('/tool/tabs', { action: 'release', tabId, clientId: 'chaos-3' });
      const st1 = await call('/tool/manage', { action: 'status', clientId: 'chaos-3' });
      assert.equal(st1.json.data.extension.attachedTabIds.includes(tabId), false, 'Should be detached');

      // Immediately run snapshot & eval — t3Browse MUST silently re-attach and succeed!
      const s2 = await call('/tool/view', { tabId, mode: 'snapshot', clientId: 'chaos-3' });
      assert.equal(s2.status, 200);
      assert.match(s2.json.text, /Example Domain/);
      return 'detached -> auto-reattached transparently on next call';
    } finally {
      await call('/tool/tabs', { action: 'finish', task: 'Test 8: Detach', clientId: 'chaos-3' });
    }
  });

  // 8d. Mid-run tab closed externally -> fast clean error & zero orphan state
  await runCase('8d. Externally closed tab gives clean error & zero leaks', async () => {
    const opened = await call('/tool/tabs', {
      action: 'open',
      url: 'https://example.com',
      task: 'Test 8: ClosedTab',
      clientId: 'chaos-4',
    });
    const tabId = opened.json.tabId;
    await call('/tool/tabs', { action: 'close', tabId, clientId: 'chaos-4' });

    const viewAfter = await call('/tool/view', { tabId, mode: 'snapshot', clientId: 'chaos-4' });
    assert.equal(viewAfter.status, 500);
    assert.match(viewAfter.json.error, /no longer exists|not found|closed/i);

    const list = await call('/tool/tabs', { action: 'list', clientId: 'chaos-4' });
    assert.equal(list.json.data.some((t) => t.tabId === tabId), false);
    return `clean error: "${viewAfter.json.error}"`;
  });

  // 8e. Real MCP client crash/exit without calling finish -> owned tab auto-closes, user tab stays open & detached!
  await runCase('8e. MCP client exit auto-closes owned tab, keeps user tab', async () => {
    const beforeList = (await call('/tool/tabs', { action: 'list', clientId: 'chaos-5' })).json.data;
    const userTab = beforeList.find((t) => t.ownership === 'user' && /^https?:\/\//i.test(t.url));
    assert.ok(userTab, 'Need at least one http(s) user tab open');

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
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        const hit = responses.find((r) => r.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`MCP timeout waiting for ${id}`);
    };

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'chaos-mcp', version: '1.0' } },
    });
    await wait(1);
    send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    // Open an owned tab AND attach to user's existing tab, then EXIT WITHOUT calling finish!
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'tabs', arguments: { action: 'open', url: 'https://example.com', task: 'Test 8: MCP Exit' } },
    });
    const openRes = await wait(2);
    const openedMatch = openRes.result.content[0].text.match(/#(\d+)/);
    assert.ok(openedMatch, `Expected tabId in: ${openRes.result.content[0].text}`);
    const ownedTabId = Number(openedMatch[1]);

    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'tabs', arguments: { action: 'use', tabId: userTab.tabId } },
    });
    await wait(3);

    // End MCP client abruptly without calling tabs.finish!
    child.stdin.end();
    await new Promise((r) => child.on('exit', r));

    // Wait > 3s clientExitGraceMs
    await new Promise((r) => setTimeout(r, 4200));

    const afterList = (await call('/tool/tabs', { action: 'list', clientId: 'chaos-5' })).json.data;
    assert.equal(afterList.some((t) => t.tabId === ownedTabId), false, 'Owned tab MUST auto-close on MCP exit');
    const userAfter = afterList.find((t) => t.tabId === userTab.tabId);
    assert.ok(userAfter, 'Borrowed user tab MUST stay open on MCP exit');
    assert.equal(userAfter.attached, false, 'Borrowed user tab MUST detach on MCP exit');
    return `owned #${ownedTabId} auto-closed; user tab #${userTab.tabId} stayed open & detached`;
  });

  // 8f. Verify 45-second idle auto-detach clears debugger from borrowed user tab automatically!
  await runCase('8f. Real 45s idle auto-detach clears borrowed tab debugger', async () => {
    const beforeList = (await call('/tool/tabs', { action: 'list', clientId: 'chaos-6' })).json.data;
    const userTab = beforeList.find((t) => t.ownership === 'user' && /^https?:\/\//i.test(t.url));
    assert.ok(userTab);

    await call('/tool/tabs', { action: 'use', tabId: userTab.tabId, clientId: 'chaos-6' });
    const stStart = (await call('/tool/manage', { action: 'status', clientId: 'chaos-6' })).json.data;
    assert.ok(stStart.extension.attachedTabIds.includes(userTab.tabId), 'Should be attached initially');

    // Poll status every 5s until detached (max 65s; default idle detach is 45s + up to 15s sweep tick)
    const tAttach = Date.now();
    let detachedAtMs = null;
    while (Date.now() - tAttach < 65_000) {
      await new Promise((r) => setTimeout(r, 5000));
      const st = (await call('/tool/manage', { action: 'status', clientId: 'chaos-6' })).json.data;
      if (!st.extension.attachedTabIds.includes(userTab.tabId)) {
        detachedAtMs = Date.now() - tAttach;
        break;
      }
    }
    assert.ok(detachedAtMs !== null, 'Debugger did not auto-detach within 65s');
    const afterList = (await call('/tool/tabs', { action: 'list', clientId: 'chaos-6' })).json.data;
    assert.ok(afterList.some((t) => t.tabId === userTab.tabId), 'User tab MUST remain open');
    return `auto-detached in ${Math.round(detachedAtMs / 1000)}s; user tab #${userTab.tabId} still open`;
  });

  console.log('\n────────────────────────────────────────────────────────────');
  console.log(`Chaos suite: ${results.filter((r) => r.ok).length}/${results.length} passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
