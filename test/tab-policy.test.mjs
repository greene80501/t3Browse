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
      module.exports = { state, closeTabs, releaseTabs, finishTask, openOwnedTab, attachUserTab, updateTaskGroup };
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
