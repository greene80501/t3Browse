import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { BrowserEngine, T3BrowseDaemon } from '../dist/lib.mjs';

test('old extensions cannot receive debugger requests even when attached to a new daemon', async () => {
  const daemon = new T3BrowseDaemon({ token: 'test', writeStateFile: false });
  daemon.isConnected = () => true;
  daemon.sendToExtension = () => assert.fail('sent a debugger request');
  await assert.rejects(daemon.call('debugger.authorize', { tabId: 1, operation: 'eval' }), /Reload/);
  await assert.rejects(daemon.call('debugger.send', { tabId: 1 }), /Reload/);
  await assert.rejects(daemon.call('debugger.attach', { tabId: 1 }), /disabled/);
});

test('reads do not start capture and a failed first command immediately releases the debugger', async () => {
  const calls = [];
  const engine = new BrowserEngine({
    isConnected: () => true,
    hasScriptingOps: () => true,
    call: async (method) => {
      calls.push(method);
      if (method === 'debugger.authorize') return { id: 'approved', expiresAt: Date.now() + 60000 };
      if (method === 'debugger.send') throw new Error('failed after attachment');
      if (method === 'tabs.captureVisible') return { ok: false, reason: 'not_active' };
      return {};
    },
  });
  for (const mode of ['console', 'network']) await engine.view(12, { mode });
  assert.deepEqual(calls, []);
  await assert.rejects(engine.view(12, { mode: 'screenshot' }), /failed after attachment/);
  assert.deepEqual(calls.slice(-3), ['debugger.authorize', 'debugger.send', 'debugger.detach']);
  assert.equal(engine.hasPersistentCdpHold(12), false);
});

test('persistent capture has a fixed deadline even if the extension expiry event is lost', async () => {
  const deadline = Date.now() + 60000;
  const engine = new BrowserEngine({
    isConnected: () => true,
    hasScriptingOps: () => true,
    call: async (method) => method === 'debugger.authorize' ? { id: 'approved', expiresAt: deadline } : {},
  });
  await engine.manageTab(12, { action: 'capture_start' });
  assert.deepEqual(engine.getIdleCdpTabs(5000, deadline - 1), []);
  assert.deepEqual(engine.getIdleCdpTabs(5000, deadline), [12]);
  engine.onBridgeDisconnected();
  assert.equal(engine.hasPersistentCdpHold(12), false);
});

// Run the built service worker with a fake browser and no WebSocket or real credentials.
function worker() {
  const calls = [];
  const responses = [];
  const timers = new Set();
  const event = () => ({ addListener(fn) { this.fire = fn; } });
  const storage = { get: async () => ({}), set: async () => {} };
  const chrome = {
    runtime: {
      onMessage: event(), onStartup: event(), onInstalled: event(),
      getURL: (path) => 'chrome-extension://mock/' + path,
      getManifest: () => ({ version: 'test' }),
    },
    debugger: {
      onEvent: event(), onDetach: event(),
      attach: async () => calls.push('attach'),
      detach: async () => calls.push('detach'),
      sendCommand: async (_, method) => {
        calls.push(method);
        if (method === 'fail') throw new Error('not attached');
      },
    },
    tabs: {
      onRemoved: event(), onUpdated: event(), onActivated: event(),
      get: async (id) => ({ id, url: 'https://example.com/' }), query: async () => [],
    },
    storage: { session: storage, local: storage },
    alarms: { onAlarm: event() }, tabGroups: { onRemoved: event() },
    webNavigation: { onCreatedNavigationTarget: event() }, windows: { onFocusChanged: event() },
  };
  const context = vm.createContext({
    chrome, navigator: { userAgent: 'test' }, URL, crypto, WebSocket: { OPEN: 1 },
    setTimeout(fn, ms) { assert.equal(ms, 60000); timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    transport: { readyState: 1, send: (raw) => responses.push(JSON.parse(raw)) },
  });
  const source = fs.readFileSync(new URL('../dist/extension/background.js', import.meta.url), 'utf8')
    .replace(/^import .*runtime-config\.js.*$/m, 'const RUNTIME_CONFIG = {};')
    .replace(/\nensureAlarm\(\);\s*void connect\(\);/, '\nws = transport; wsReady = true;');
  vm.runInContext(source, context);
  const send = async (method, params) => {
    const id = crypto.randomUUID();
    await context.handleRequest({ id, method, params });
    return responses.find((response) => response.id === id);
  };
  const popup = (msg, url = chrome.runtime.getURL('popup.html')) =>
    new Promise((resolve) => chrome.runtime.onMessage.fire(msg, { url }, resolve));
  const status = () => popup({ type: 'popup:status' });
  const request = { tabId: 11, operation: 'view screenshot' };
  const approve = async () => {
    assert.match((await send('debugger.authorize', request)).error, /blocked/);
    const { id } = (await status()).debuggerRequests[0];
    const msg = { type: 'popup:debugger', tabId: 11, id, allow: true };
    assert.equal((await popup(msg, 'https://example.com/')).ok, false);
    assert.equal((await popup(msg)).ok, true);
    const { result } = await send('debugger.authorize', request);
    return { ...request, permission: result.id, method: 'Page.captureScreenshot' };
  };
  return { chrome, send, popup, status, calls, approve, timers };
}

test('popup consent is scoped to one tab and operation, and Chrome cancellation prevents reattachment', async () => {
  const { chrome, send, calls, approve } = worker();
  assert.equal((await send('debugger.attach', { tabId: 11 })).ok, false);
  assert.equal((await send('debugger.send', { tabId: 11, method: 'Runtime.evaluate' })).ok, false);
  const command = await approve();
  assert.equal((await send('debugger.send', { ...command, tabId: 12 })).ok, false);
  assert.equal((await send('debugger.send', { ...command, operation: 'eval' })).ok, false);
  assert.deepEqual(calls, []);
  assert.equal((await send('debugger.send', command)).ok, true);
  chrome.debugger.onDetach.fire({ tabId: 11 }, 'canceled_by_user');
  assert.equal((await send('debugger.send', command)).ok, false);
  assert.deepEqual(calls, ['attach', 'Page.captureScreenshot']);
});

test('expiry, pause, protection, navigation and command failure revoke access and detach', async () => {
  for (const stop of ['expiry', 'pause', 'protection', 'navigation', 'error']) {
    const { chrome, send, calls, approve, timers, status } = worker();
    const command = await approve();
    if (stop === 'error') {
      assert.equal((await send('debugger.send', { ...command, method: 'fail' })).ok, false);
    } else {
      await send('debugger.send', command);
      if (stop === 'expiry') for (const fire of timers) fire();
      if (stop === 'pause') await send('safety.setPaused', { paused: true });
      if (stop === 'protection') {
        chrome.tabs.query = async () => [await chrome.tabs.get(11)];
        await send('safety.addProtected', { domain: 'example.com' });
      }
      if (stop === 'navigation') chrome.tabs.onUpdated.fire(11, { url: 'https://other.test/' }, {});
    }
    assert.equal((await send('debugger.send', command)).ok, false, stop);
    assert.equal(calls.at(-1), 'detach', stop);
    assert.equal(calls.filter((call) => call === 'attach').length, 1);
    assert.equal((await status()).debuggerRequests.length, 0);
  }
});
