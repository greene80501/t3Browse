import assert from 'node:assert/strict';
import test from 'node:test';
import { T3BrowseDaemon } from '../dist/lib.mjs';

function tab(tabId, clientId, ownership = 'owned', keepOpen = false) {
  return { tabId, clientId, ownership, keepOpen, task: 'Research', lastUsedAt: Date.now() - 60_000 };
}

function fixture(tabs, options = {}) {
  const daemon = new T3BrowseDaemon({
    token: 'test', writeStateFile: false, ownedIdleTtlMs: 10_000, borrowedIdleDetachMs: 5000,
    ...options,
  });
  const requests = [];
  daemon.isConnected = () => true;
  daemon.call = async (method, args) => {
    if (method === 'tabs.list') return tabs;
    requests.push({ method, ...args });
    if (method === 'tabs.release') return { released: args.tabIds };
    if (method === 'tabs.finishTask') return { closedOwned: args.tabIds, detachedBorrowed: [] };
    throw new Error('Unexpected command ' + method);
  };
  daemon.needsReconcile = true;
  return { daemon, requests };
}

test('on reconnect, only expired tab IDs with a known owner are cleaned up, grouped by client', async () => {
  const { daemon, requests } = fixture([
    tab(1, 'a'), tab(2, 'b'), tab(3, 'a', 'borrowed'), tab(4, 'a', 'owned', true),
    tab(5, undefined), tab(6, 'a', 'user'), { ...tab(7, 'a'), lastUsedAt: Date.now() },
  ]);
  await daemon.runSweep();
  assert.deepEqual(requests, [
    { method: 'tabs.finishTask', clientId: 'a', tabIds: [1], includeKeepOpen: false, automatic: true },
    { method: 'tabs.release', clientId: 'a', tabIds: [3], idle: true },
    { method: 'tabs.finishTask', clientId: 'b', tabIds: [2], includeKeepOpen: false, automatic: true },
  ]);
  assert.deepEqual([...daemon.tabTouchTimes.keys()], [4, 7]);
  assert.equal(daemon.clients.get('a').borrowedTabIds.size, 0);
});

test('idle cleanup retries transport errors and partial failures without repeating successes', async () => {
  const { daemon, requests } = fixture([tab(1, 'a'), tab(2, 'a'), tab(3, 'a'), tab(4, 'a')]);
  const call = daemon.call;
  let attempt = 0;
  daemon.call = async (method, args) => {
    const result = await call(method, args);
    if (method !== 'tabs.finishTask') return result;
    if (++attempt === 1) throw new Error('socket closed');
    if (attempt === 2) return { closedOwned: [1], failed: [2], missing: [3], kept: [4] };
    return result;
  };
  for (let i = 0; i < 4; i++) await daemon.runSweep();
  assert.deepEqual(requests.map(r => r.tabIds), [[1, 2, 3, 4], [1, 2, 3, 4], [2]]);
  assert.equal(daemon.tabTouchTimes.get(4).keepOpen, true);
});

test('sandbox reads and overlapping operations hold a tab until the last operation completes', async () => {
  const { daemon, requests } = fixture([tab(1, 'a')]);
  await daemon.reconcileTabs();
  const complete = [];
  daemon.engine.view = () => new Promise(resolve => complete.push(() => resolve({ text: 'done' })));
  const run = daemon.handleRun({ clientId: 'a', tabId: 1, code: 'return await page.outline()' });
  const view = daemon.handleView({ clientId: 'a', tabId: 1, mode: 'outline' });
  assert.equal(complete.length, 2);
  complete[1]();
  await view;
  daemon.tabTouchTimes.get(1).lastUsedAt = 0;
  await daemon.runSweep();
  assert.equal(requests.length, 0);
  complete[0]();
  await run;
  await daemon.runSweep();
  assert.equal(requests.length, 0);
  daemon.tabTouchTimes.get(1).lastUsedAt = 0;
  await daemon.runSweep();
  assert.deepEqual(requests.map(r => r.tabIds), [[1]]);
});

test('adopted tabs keep the explicit or inherited retention flag during idle cleanup', async () => {
  const { daemon, requests } = fixture([tab(1, 'a', 'owned', true)]);
  await daemon.reconcileTabs();
  daemon.handleExtensionEvent('tab.adopted', { tabId: 2, sourceTabId: 1 });
  daemon.handleExtensionEvent('tab.adopted', { tabId: 3, sourceTabId: 1, clientId: 'a', keepOpen: false });
  daemon.handleExtensionEvent('tab.adopted', { tabId: 4, sourceTabId: 999, clientId: 'a', keepOpen: true });
  for (const meta of daemon.tabTouchTimes.values()) meta.lastUsedAt = 0;
  await daemon.runSweep();
  assert.deepEqual(requests.map(r => r.tabIds), [[3]]);
  assert.deepEqual([...daemon.clients.get('a').ownedTabIds], [1, 2, 4]);
});

test('an offline disconnect survives reconnect even when idle expiry is disabled', async () => {
  const { daemon, requests } = fixture([tab(1, 'a'), tab(2, 'a', 'owned', true)], {
    ownedIdleTtlMs: 0, clientExitGraceMs: 0,
  });
  await daemon.reconcileTabs();
  daemon.isConnected = () => false;
  daemon.handleClientDisconnect('a');
  assert.equal(requests.length, 0);
  daemon.isConnected = () => true;
  daemon.needsReconcile = true;
  await daemon.runSweep();
  assert.deepEqual(requests.map(r => r.tabIds), [[1]]);
  await daemon.stop();
});

test('finish preserves kept tabs and explicit task close overrides retention', async () => {
  const { daemon, requests } = fixture([]);
  daemon.call = async (_method, args) => {
    requests.push(args);
    return { closedOwned: [], detachedBorrowed: [] };
  };
  await daemon.handleTabs({ action: 'finish', task: 'A', clientId: 'one' });
  await daemon.handleTabs({ action: 'close', task: 'A', clientId: 'one' });
  assert.deepEqual(requests.map(r => r.includeKeepOpen), [false, true]);
  await assert.rejects(daemon.handleTabs({ action: 'close', task: ' ' }), /task name/);
});

test('ten sequential visits use one tab and skip other sessions, kept, pinned, and ordinary tabs', async () => {
  const tabs = [
    { ...tab(1, 'a'), reading: true, keepOpen: true },
    { ...tab(2, 'b'), reading: true }, tab(3, 'a'),
    { ...tab(4, 'a'), reading: true, pinned: true },
  ];
  const { daemon } = fixture(tabs);
  daemon.call = async (method, args) => {
    if (method === 'tabs.list') return tabs;
    if (method === 'tabs.open') tabs.push({ ...tab(tabs.length + 1, 'a'), reading: args.reading });
    else assert.equal(method, 'tabs.visit');
    const current = tabs.at(-1);
    if (method === 'tabs.visit') assert.equal(args.tabId, current.tabId);
    return { ...current, status: 'complete', url: args.url };
  };
  for (let i = 0; i < 10; i++) {
    const res = await daemon.handleTabs({ action: 'visit', task: 'Research', clientId: 'a', url: 'https://example.org/' + i });
    assert.equal(res.tabId, 5);
  }
  assert.equal(tabs.length, 5);
});

test('a run can reuse its own reading tab without releasing its idle guard', async () => {
  const tabs = [];
  const { daemon } = fixture(tabs);
  daemon.call = async (method, args) => {
    if (method === 'tabs.list') return tabs;
    if (method === 'tabs.open') tabs.push({ ...tab(tabs.length + 1, 'a'), reading: args.reading });
    else assert.equal(method, 'tabs.visit');
    return { ...tabs.at(-1), status: 'complete', url: args.url };
  };
  await daemon.handleRun({ clientId: 'a', code: `
    for (let i = 0; i < 10; i++) await tabs.visit({ task: 'Research', url: 'https://example.org/' + i });
  ` });
  assert.equal(tabs.length, 1);
  assert.equal(daemon.activeOperations.size, 0);
});

test('run failure and cancellation clean only newly opened temporary tabs and block later opens', async () => {
  for (const mode of ['failed', 'aborted', 'closed']) {
    const { daemon } = fixture([]);
    const controller = new AbortController();
    const calls = [];
    daemon.call = async (method, args) => {
      calls.push([method, args]);
      if (method === 'tabs.open') return { tabId: 9, url: args.url, status: 'complete' };
      if (method === 'tabs.close') return { closed: [9], detached: [] };
      return { closedOwned: [9], detachedBorrowed: [] };
    };
    const run = daemon.handleRun({ clientId: 'one', code: `
      await tabs.open({ url: 'https://example.org', task: 'Review' });
      await sleep(40);
      if ('${mode}' === 'failed') throw Error('deliberate');
      await tabs.open({ url: 'https://example.com', task: 'Review' });
    ` }, controller.signal);
    await new Promise(resolve => setTimeout(resolve, 8));
    if (mode === 'aborted') controller.abort();
    if (mode === 'closed') await daemon.handleTabs({ action: 'close', tabId: 9, clientId: 'one' });
    await assert.rejects(run, /deliberate|ended/);
    assert.equal(calls.filter(([m]) => m === 'tabs.open').length, 1);
    const cleanup = calls.find(([m]) => m === 'tabs.finishTask')[1];
    assert.deepEqual(cleanup.tabIds, [9]);
    assert.equal(cleanup.includeKeepOpen, false);
  }
});

test('an old worker never receives an owner-scoped cleanup or keep selection', async () => {
  const daemon = new T3BrowseDaemon({ token: 'test', writeStateFile: false });
  daemon.isConnected = () => true;
  daemon.sendToExtension = () => assert.fail('sent unsafe request');
  await assert.rejects(daemon.call('tabs.finishTask', { task: 'Search', keepTabIds: [5] }), /Reload/);
});

test('direct tab IDs cannot bypass task ownership', async () => {
  const { daemon } = fixture([tab(1, 'other')]);
  await daemon.reconcileTabs();
  await assert.rejects(daemon.handleView({ tabId: 1, clientId: 'a' }), /another task/);
  await assert.rejects(daemon.handleRun({ tabId: 1, clientId: 'a', code: 'return page.outline()' }), /another task/);
});

test('parallel one-off reads finish only their own temporary IDs', async () => {
  const { daemon } = fixture([]);
  const closed = [];
  let id = 5;
  daemon.call = async (method, args) => {
    if (method === 'tabs.open') return { tabId: ++id, status: 'complete', url: args.url };
    assert.equal(method, 'tabs.finishTask');
    assert.equal(args.includeKeepOpen, false);
    assert.equal(args.tabIds.length, 1);
    closed.push(args.tabIds[0]);
    return { closedOwned: args.tabIds, detachedBorrowed: [] };
  };
  daemon.engine.view = async tabId => ({ text: 'read ' + tabId });
  await daemon.handleRun({ code: `return Promise.all([1,2].map(i => tabs.read({task: 'Trial', url: 'https://example.com/' + i})))` });
  assert.deepEqual(closed.sort(), [6, 7]);
});

test('query and task restrict both list outputs in tools and scripts', async () => {
  const rows = ['me', 'other', 'me'].map((clientId, i) => ({
    ...tab(i + 1, clientId), url: 'https://example.org/' + i, title: i === 0 ? 'Public' : 'Unrelated',
    task: i === 2 ? 'Other' : 'Research', active: false,
  }));
  const { daemon } = fixture(rows);
  const result = await daemon.handleTabs({ action: 'list', clientId: 'me', task: 'Research' });
  assert.deepEqual(result.data.map(t => t.tabId), [1]);
  assert.doesNotMatch(result.text, /Unrelated/);
  for (const filter of ['"public"', '{task:"Research",query:"example"}', '{tabId:1}']) {
    const run = await daemon.handleRun({ clientId: 'me', code: 'return await tabs.list(' + filter + ')' });
    assert.match(run.text, /Public/);
    assert.doesNotMatch(run.text, /Unrelated/);
  }
  await assert.rejects(daemon.handleTabs({ action: 'list', task: '  ' }), /nonempty/);
});

test('tool text shows group state and exact cleanup decisions without a second script', async () => {
  const rows = [1, 2].map(id => ({ ...tab(id, 'a'), groupId: 44, groupTitle: 'Research', groupCollapsed: true, title: 'A', url: 'https://example.org/' }));
  const { daemon } = fixture(rows);
  const args = { action: 'list', task: 'Research', clientId: 'a' };
  assert.equal((await daemon.handleTabs(args)).text.match(/group #44 collapsed/g).length, 2);
  rows[1].groupId = -1;
  assert.match((await daemon.handleTabs(args)).text, /#2 .*ungrouped/);
  daemon.call = async () => ({ closedOwned: [1], kept: [2], detachedBorrowed: [3] });
  const result = await daemon.handleTabs({ ...args, action: 'finish' });
  assert.match(result.text, /closed #1.*kept #2.*released #3/);
});

test('inline links return the page title and targets, title alone skips DOM extraction', async () => {
  const { daemon } = fixture([]);
  const info = { ...tab(3, 'a'), url: 'https://example.org/', title: 'Example Domain', status: 'complete', reading: true };
  daemon.call = async method => method === 'tabs.list' ? [info] : info;
  let views = 0;
  daemon.engine.view = async (_, input) => {
    assert.equal(input.mode, 'links');
    views++;
    return { text: '[Learn more](https://iana.org/help/example-domains)' };
  };
  const args = { action: 'visit', task: 'Research', clientId: 'a', url: info.url };
  const links = await daemon.handleTabs({ ...args, view: 'links' });
  assert.match(links.text, /Example Domain[\s\S]*iana.org/);
  assert.match((await daemon.handleTabs({ ...args, view: 'title' })).text, /Example Domain/);
  assert.equal(views, 1);
});

test('use with openIfMissing cleans up its fallback tab when a run fails', async () => {
  const { daemon, requests } = fixture([]);
  const call = daemon.call;
  daemon.call = async (method, args) => method === 'tabs.open'
    ? { tabId: 54, url: args.url, status: 'complete' }
    : call(method, args);
  await assert.rejects(daemon.handleRun({ clientId: 'a', code: `
    await tabs.use({url:'https://example.org', task:'Lookup', openIfMissing:true});
    throw Error('lookup failed');
  ` }), /lookup failed/);
  assert.deepEqual(requests.map(r => [r.method, r.tabIds, r.includeKeepOpen]), [['tabs.finishTask', [54], false]]);
});

test('scripts clear stale selections on cleanup and preserve kept and unrelated IDs', async () => {
  const { daemon } = fixture([]);
  daemon.call = async method => {
    if (method === 'tabs.close') return { closed: [8], detached: [] };
    if (method === 'tabs.release') return { released: [8] };
    return { closedOwned: [8], detachedBorrowed: [9], kept: [10] };
  };
  for (const action of ['close()', 'release()', 'finish("Trial")', 'closeTask("Trial")']) {
    const result = await daemon.handleRun({ tabId: 8, code: 'await tabs.' + action + '; return page.tabId ?? "gone"' });
    assert.equal(result.text, 'gone');
    assert.equal(result.tabId, undefined);
  }
  for (const tabId of [10, 11]) {
    const kept = await daemon.handleRun({ tabId, code: 'await tabs.finish("Trial"); return page.tabId' });
    assert.equal(kept.tabId, tabId);
  }
});

test('readMany reads in order without listing, changing selection or finishing other task tabs', async () => {
  const { daemon } = fixture([]);
  const calls = [];
  daemon.call = async (method, args) => {
    calls.push(method);
    if (method === 'tabs.finishTask') {
      assert.deepEqual(args.tabIds, [21]);
      assert.equal(args.includeKeepOpen, false);
      return { closedOwned: [21], detachedBorrowed: [] };
    }
    if (method === 'tabs.visit') assert.equal(args.tabId, 21);
    else {
      assert.equal(method, 'tabs.open');
      assert.equal(args.reading, true);
      assert.equal(args.grouping, 'never');
    }
    return { tabId: 21, status: 'complete', url: args.url, title: args.url.slice(-1) };
  };
  daemon.engine.view = async (id, opts) => {
    assert.equal(id, 21);
    assert.equal(opts.mode, 'links');
    return { text: 'Link' };
  };
  const out = await daemon.handleRun({ clientId: 'a', code: `
    page.setTab(15);
    return tabs.readMany({task:'Research', urls:['https://example.org/1','https://example.org/2'], view:'links'});
  ` });
  assert.equal(daemon.clients.get('a').currentTabId, 15);
  assert.equal(out.tabId, 15);
  assert.deepEqual(JSON.parse(out.text.slice(out.text.indexOf('\n'))), ['1\nLink', '2\nLink']);
  assert.deepEqual(calls, ['tabs.open', 'tabs.visit', 'tabs.finishTask']);
  assert.equal(daemon.activeOperations.size, 0);
});

test('readMany validates all targets first and cleans up on mid-batch failure', async () => {
  const { daemon, requests } = fixture([]);
  const call = daemon.call;
  daemon.call = async (method, args) => {
    if (method === 'tabs.open') return { tabId: 7, status: 'complete', url: args.url };
    if (method === 'tabs.visit') throw Error('protected site');
    return call(method, args);
  };
  const run = url => daemon.handleRun({ clientId: 'a', code: `
    return tabs.readMany({task:'Research', urls:['https://example.org','${url}'], view:'title'});
  ` });
  await assert.rejects(run('chrome://settings'), /HTTP/);
  assert.equal(requests.length, 0);
  await assert.rejects(run('https://example.net'), /protected site/);
  assert.deepEqual(requests.map(r => r.tabIds), [[7]]);
});
