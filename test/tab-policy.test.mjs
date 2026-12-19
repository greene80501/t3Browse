import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSync } from 'esbuild';

// Bundle the actual extension handlers, without starting the browser worker.
function fixture() {
  const source = readFileSync('src/extension/background.ts', 'utf8')
    .replace(/import \{ RUNTIME_CONFIG \} from .*;/, 'const RUNTIME_CONFIG = {};')
    .split('chrome.debugger.onEvent.addListener')[0];
  const code = buildSync({
    stdin: { contents: source + `
      stateLoaded = true;
      module.exports = { state, runNavigationAndWait, visitReadingTab, listTabs, preserveOnTakeover, placeOwnedTabInTaskGroup, keepTabs, closeTabs, releaseTabs, finishTask, openOwnedTab, attachUserTab, updateTaskGroup };
    `, loader: 'ts', resolveDir: 'src/extension' },
    write: false, bundle: true, platform: 'node', format: 'cjs',
  }).outputFiles[0].text;
  const events = [];
  const tabs = new Map([[1, { id: 1, windowId: 1, groupId: 33 }], [2, { id: 2, windowId: 1, groupId: 33 }]]);
  const chrome = {
    tabs: {
      get: async id => tabs.get(id),
      query: async () => [...tabs.values()],
      ungroup: async ids => {
        for (const id of ids) {
          events.push(['ungroup', id]);
          tabs.get(id).groupId = -1;
        }
      },
      remove: async id => { events.push(['close', id]); tabs.delete(id); },
    },
    tabGroups: { TAB_GROUP_ID_NONE: -1, get: async () => undefined, query: async () => [] },
    storage: { session: { set: async () => {} } },
    debugger: { detach: async () => {} },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
  };
  const module = {};
  new Function('module', 'chrome', code)(module, chrome);
  const api = module.exports;
  api.state.ownedTabs[1] = { task: 'Search', keepOpen: false, clientId: 'one' };
  return { ...api, chrome, tabs, events };
}

test('ungroup owned tabs before removal without ungrouping user tabs', async () => {
  for (const action of ['finishTask', 'closeTabs']) {
    const f = fixture();
    await f[action]({ clientId: 'one', tabIds: [1] });
    assert.deepEqual(f.events, [['ungroup', 1], ['close', 1]]);
    assert.equal(f.tabs.get(2).groupId, 33);
  }
});

test('failed and unconfirmed removals stay tracked for retry', async () => {
  for (const failure of ['throw', 'ignored', 'ungroup']) {
    const f = fixture();
    const original = { ...f.chrome.tabs };
    if (failure === 'ungroup') f.chrome.tabs.ungroup = async () => { throw Error('busy'); };
    else f.chrome.tabs.remove = async () => { if (failure === 'throw') throw Error('busy'); };
    const args = { clientId: 'one', tabIds: [1] };
    assert.deepEqual((await f.finishTask(args)).failed, [1]);
    assert.ok(f.state.ownedTabs[1]);
    Object.assign(f.chrome.tabs, original);
    assert.deepEqual((await f.finishTask(args)).closedOwned, [1]);
    assert.equal(f.state.ownedTabs[1], undefined);
  }
});

test('force options never close user tabs', async () => {
  const f = fixture();
  await f.closeTabs({ clientId: 'one', tabIds: [2], forceCloseUserTab: true });
  assert.ok(f.tabs.has(2));
});

test('same titles cannot cross session boundaries, including explicit IDs', async () => {
  const f = fixture();
  f.state.ownedTabs[2] = { clientId: 'two', task: 'Search' };
  await assert.rejects(f.closeTabs({ clientId: 'one', tabIds: [2] }), /another/);
  await assert.rejects(f.attachUserTab({ clientId: 'one', tabId: 2 }), /another/);
  const r = await f.finishTask({ clientId: 'one', task: 'Search', tabIds: [2] });
  assert.deepEqual(r.closedOwned, []);
  assert.deepEqual((await f.finishTask({ clientId: 'one', task: 'Search' })).closedOwned, [1]);
  assert.ok(f.tabs.has(2));
});

test('a matching user group title cannot be used to rename a group', async () => {
  const f = fixture();
  f.chrome.tabGroups.query = async () => [{ id: 33, title: 'Search' }];
  await assert.rejects(f.updateTaskGroup({ clientId: 'one', task: 'Search', newTitle: 'Other' }), /No active/);
});

test('release only detaches borrowed tabs', async () => {
  const f = fixture();
  const args = { clientId: 'one', tabIds: [1] };
  await assert.rejects(f.releaseTabs(args), /keep/);
  assert.ok(f.state.ownedTabs[1]);
  f.state.borrowedTabs[2] = { clientId: 'one' };
  await f.releaseTabs({ ...args, tabIds: [2] });
  assert.ok(f.tabs.has(2));
  assert.equal(f.state.borrowedTabs[2], undefined);
});

test('keep after opening preserves the exact tab across release attempts and cleanup', async () => {
  for (const mode of ['keep', 'use', 'finish', 'task']) {
    const f = fixture();
    const original = f.tabs.get(1);
    const args = { clientId: 'one', task: 'Search' };
    if (mode === 'keep') await f.keepTabs({ ...args, tabIds: [1] });
    if (mode === 'task') await f.keepTabs(args);
    if (mode === 'use') await f.attachUserTab({ ...args, tabId: 1, keepOpen: true });
    if (mode === 'finish') args.keepTabIds = [1];
    assert.deepEqual((await f.finishTask(args)).kept, [1]);
    assert.equal(f.tabs.get(1), original);
    assert.deepEqual((await f.finishTask({ ...args, tabIds: [1] })).kept, [1]);
  }
});

test('invalid keep selection or failed persistence aborts cleanup', async () => {
  const f = fixture();
  const args = { clientId: 'one', task: 'Search', keepTabIds: [1, 2] };
  await assert.rejects(f.finishTask(args), /outside/);
  assert.equal(f.state.ownedTabs[1].keepOpen, false);
  f.chrome.storage.session.set = async () => { throw Error('storage failed'); };
  await assert.rejects(f.finishTask({ ...args, keepTabIds: [1] }), /storage failed/);
  assert.equal(f.events.length, 0);
});

test('explicit task close overrides keep for this session only', async () => {
  const f = fixture();
  const args = { clientId: 'one', task: 'Search' };
  f.state.ownedTabs[2] = { clientId: 'two', task: 'Search', keepOpen: true };
  await f.keepTabs(args);
  assert.deepEqual((await f.finishTask(args)).kept, [1]);
  assert.deepEqual((await f.finishTask({ ...args, includeKeepOpen: true })).closedOwned, [1]);
  assert.ok(f.tabs.has(2));
});

test('auto grouping waits for two simultaneous tabs and ignores a same-name user group', async () => {
  const f = fixture();
  f.tabs.get(1).groupId = -1;
  f.chrome.tabGroups.query = async () => [{ id: 33, title: 'Search' }];
  const grouped = [];
  f.chrome.tabs.group = async args => { grouped.push(args); return 88; };
  f.chrome.tabGroups.update = async () => {};
  await f.placeOwnedTabInTaskGroup(1, 1, 'Search', 'one');
  assert.equal(grouped.length, 0);
  f.tabs.set(3, { id: 3, windowId: 1, groupId: -1 });
  f.state.ownedTabs[3] = { ...f.state.ownedTabs[1] };
  await f.placeOwnedTabInTaskGroup(3, 1, 'Search', 'one');
  assert.deepEqual(grouped, [{ tabIds: [1, 3], createProperties: { windowId: 1 } }]);
});

test('explicit group retention preserves the last group, individual retention ungroups', async () => {
  for (const wholeGroup of [true, false]) {
    const f = fixture();
    const args = { clientId: 'one', task: 'Search' };
    f.state.taskGroups[JSON.stringify(['one', 'Search'])] = { groupId: 33 };
    f.chrome.tabs.query = async filter => filter.groupId ? [f.tabs.get(1)] : [...f.tabs.values()];
    await f.keepTabs(wholeGroup ? args : { ...args, tabIds: [1] });
    await f.finishTask(args);
    assert.equal(f.tabs.get(1).groupId, wholeGroup ? 33 : -1);
  }
});

test('manual takeover protects a reading tab from reuse and idle cleanup', async () => {
  const f = fixture();
  f.state.ownedTabs[1].reading = true;
  await f.preserveOnTakeover(1);
  assert.equal(f.state.ownedTabs[1].reading, false);
  const args = { clientId: 'one', tabIds: [1] };
  assert.deepEqual((await f.finishTask(args)).kept, [1]);
  assert.deepEqual((await f.closeTabs(args)).closed, [1]);
});

test('stop automatic removal after three Chrome failures and allow explicit retry', async () => {
  const f = fixture();
  const remove = f.chrome.tabs.remove;
  let attempts = 0;
  f.chrome.tabs.remove = async () => { attempts++; throw Error('busy'); };
  const args = { clientId: 'one', tabIds: [1] };
  for (let i = 0; i < 4; i++) await f.finishTask({ ...args, automatic: true });
  assert.equal(attempts, 3);
  assert.equal(f.state.ownedTabs[1].closeFailures, 3);
  f.chrome.tabs.remove = remove;
  assert.deepEqual((await f.closeTabs(args)).closed, [1]);
});

test('visiting a task avoids enumerating unrelated Chrome tabs and groups', async () => {
  const f = fixture();
  const fetched = [];
  f.chrome.tabs.query = async () => assert.fail('queried all tabs');
  f.chrome.tabGroups.query = async () => assert.fail('queried all groups');
  f.chrome.tabs.get = async id => { fetched.push(id); return f.tabs.get(id); };
  f.state.ownedTabs[1].reading = true;
  f.state.ownedTabs[2] = { ...f.state.ownedTabs[1], clientId: 'two' };
  f.state.ownedTabs[3] = { ...f.state.ownedTabs[1], keepOpen: true };
  f.state.ownedTabs[4] = { ...f.state.ownedTabs[1], task: 'other' };
  f.state.borrowedTabs[5] = { task: 'Search', clientId: 'one' };
  const rows = await f.listTabs({ task: 'Search', clientId: 'one', readingOnly: true });
  assert.deepEqual(rows.map(row => row.tabId), [1]);
  assert.deepEqual(fetched, [1]);
  assert.ok(f.state.ownedTabs[2]);
});

test('changed form fields keep the reading tab while untouched defaults allow reuse', async () => {
  const f = fixture();
  f.state.ownedTabs[1].reading = true;
  const args = { tabId: 1, task: 'Search', clientId: 'one', url: 'https://example.org/' };
  class Input {}
  class Select {}
  const check = Object.assign(new Input(), { type: 'checkbox', value: 'on', defaultValue: '', checked: false, defaultChecked: false });
  const select = Object.assign(new Select(), { selectedIndex: 0, size: 0, options: [{ index: 0, matches: () => false }] });
  f.chrome.scripting = { executeScript: async ({ func }) => {
    const checkFields = new Function('HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'document', 'return (' + func + ')()');
    const changed = checkFields(Input, Select, class {}, { querySelectorAll: () => [check, select] });
    if (!changed) throw Error('clean form reached navigation');
    return [{ result: changed }];
  } };
  await assert.rejects(f.visitReadingTab(args), /clean form/);
  check.checked = true;
  await assert.rejects(f.visitReadingTab(args), /Kept #1/);
  assert.equal(f.state.ownedTabs[1].keepOpen, true);
  check.checked = false;
  select.selectedIndex = 1;
  f.state.ownedTabs[1].keepOpen = false;
  await assert.rejects(f.visitReadingTab(args), /Kept #1/);
});

test('reading navigation waits for the correct top-level document and releases all listeners', async () => {
  const f = fixture();
  const event = () => {
    const callbacks = new Set();
    return { callbacks, addListener: fn => callbacks.add(fn), removeListener: fn => callbacks.delete(fn),
      fire: (...args) => callbacks.forEach(fn => fn(...args)) };
  };
  const dom = event();
  f.chrome.webNavigation = { onDOMContentLoaded: dom };
  f.chrome.tabs.onUpdated = event();
  f.chrome.tabs.onRemoved = event();
  const wait = f.runNavigationAndWait(1, async () => {}, 1000, true);
  dom.fire({ tabId: 1, frameId: 2 });
  dom.fire({ tabId: 2, frameId: 0 });
  assert.equal(dom.callbacks.size, 1);
  dom.fire({ tabId: 1, frameId: 0 });
  assert.equal(dom.callbacks.size, 0);
  await wait;
  await assert.rejects(f.runNavigationAndWait(1, async () => { throw Error('navigation failed'); }, 1000, true), /navigation failed/);
  for (const e of [dom, f.chrome.tabs.onUpdated, f.chrome.tabs.onRemoved]) assert.equal(e.callbacks.size, 0);
});

test('tabs opened kept share one group without moving finished or selected results', async () => {
  for (const grouping of ['always', 'auto']) {
    const f = fixture();
    const args = { clientId: 'one', task: 'Search' };
    const key = JSON.stringify(['one', 'Search']);
    const first = f.state.ownedTabs[1];
    Object.assign(first, { keepOpen: true, joinKeptBatch: true, grouping });
    if (grouping === 'always') {
      f.state.taskGroups[key] = { groupId: 33, windowId: 1 };
      f.chrome.tabGroups.get = async () => ({ id: 33, windowId: 1 });
    } else f.tabs.get(1).groupId = -1;
    for (const id of [3,4,5]) {
      f.tabs.set(id, { id, groupId: -1, windowId: 1 });
      f.state.ownedTabs[id] = { ...first };
    }
    await f.finishTask({ ...args, tabIds: [4] });
    await f.preserveOnTakeover(5);
    const calls = [];
    f.chrome.tabs.group = async opts => { calls.push(opts); return 88; };
    f.chrome.tabGroups.update = async () => {};
    await f.placeOwnedTabInTaskGroup(3, 1, 'Search', 'one');
    assert.deepEqual(calls, [grouping === 'always'
      ? { tabIds: [3], groupId: 33 }
      : { tabIds: [1, 3], createProperties: { windowId: 1 } }]);
  }
});

test('stale and mixed groups cannot be renamed or collapsed', async () => {
  const f = fixture();
  f.state.taskGroups[JSON.stringify(['one', 'Search'])] = { groupId: 33 };
  f.chrome.tabGroups.update = async () => assert.fail('changed a user group');
  for (const ids of [[], [2], [1, 2]]) {
    f.chrome.tabs.query = async () => ids.map(id => f.tabs.get(id));
    await assert.rejects(f.updateTaskGroup({ clientId: 'one', task: 'Search', newTitle: 'Other', collapsed: true }), /outside/);
  }
});
