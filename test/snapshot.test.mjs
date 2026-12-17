import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildScrollExpression,
  buildSnapshotExpression,
  computeChromeExtensionId,
  computeSnapshotDiff,
  EXTENSION_MANIFEST_KEY,
  PINNED_EXTENSION_ID,
} from '../dist/lib.mjs';

test('deterministic Chrome extension ID matches pinned constant', () => {
  assert.equal(computeChromeExtensionId(EXTENSION_MANIFEST_KEY), PINNED_EXTENSION_ID);
});

test('computeSnapshotDiff returns full snapshot when no previous snapshot exists', () => {
  const snap = '# Home — https://example.com\nviewport: 1280x800 | refs: 2\n\n[e1] button "Save"';
  const res = computeSnapshotDiff(undefined, snap);
  assert.equal(res.isDiff, false);
  assert.equal(res.text, snap);
});

test('computeSnapshotDiff detects unchanged snapshot', () => {
  const snap = '# Home — https://example.com\nviewport: 1280x800 | refs: 2\n\n[e1] button "Save"';
  const res = computeSnapshotDiff(snap, snap);
  assert.equal(res.isDiff, true);
  assert.match(res.text, /no changes/i);
});

test('computeSnapshotDiff produces minimal diff even when ref numbers shift', () => {
  const prev = [
    '# App — https://app.example.com',
    'viewport: 1280x800 | refs: 4',
    '',
    'h1 "Tasks"',
    '[e1] button "New Task"',
    '[e2] link "Inbox" -> /inbox',
    '[e3] link "Archive" -> /archive',
    '[e4] checkbox "Done"',
  ].join('\n');

  const next = [
    '# App — https://app.example.com',
    'viewport: 1280x800 | refs: 5',
    '',
    'h1 "Tasks"',
    '[e1] button "New Task"',
    '[e2] button "Saved!"',
    '[e3] link "Inbox" -> /inbox',
    '[e4] link "Archive" -> /archive',
    '[e5] checkbox "Done"',
  ].join('\n');

  const res = computeSnapshotDiff(prev, next);
  assert.equal(res.isDiff, true);
  assert.match(res.text, /\+ \[e2\] button "Saved!"/);
  assert.doesNotMatch(res.text, /Inbox/);
  assert.doesNotMatch(res.text, /Archive/);
});

test('computeSnapshotDiff returns full snapshot on URL navigation', () => {
  const prev = '# A — https://example.com/a\nviewport: 1280x800\n\nHello A';
  const next = '# B — https://example.com/b\nviewport: 1280x800\n\nHello B';
  const res = computeSnapshotDiff(prev, next);
  assert.equal(res.isDiff, false);
  assert.equal(res.text, next);
});

test('computeSnapshotDiff keeps compact diff when only YouTube &t= or #hash changes', () => {
  const base = [
    'h1 "Quantum Video"',
    '[e1] button "Like"',
    '[e2] button "Share"',
    '[e3] link "Channel" -> /@channel',
    '[e4] button "Subscribe"',
  ].join('\n');
  const prev = `# Video — https://www.youtube.com/watch?v=abc123&t=1008s\nviewport: 1280x800 | refs: 4\n\n${base}`;
  const next = `# Video — https://www.youtube.com/watch?v=abc123&t=1025s#top\nviewport: 1280x800 | refs: 5\n\n${base}\n[e5] button "Show transcript"`;
  const res = computeSnapshotDiff(prev, next);
  assert.equal(res.isDiff, true);
  assert.match(res.text, /\+ \[e5\] button "Show transcript"/);
  assert.doesNotMatch(res.text, /Subscribe/);
});

test('buildSnapshotExpression masks payment card numbers, CVCs, and expiry fields', () => {
  const expr = buildSnapshotExpression({});
  assert.match(expr, /cc-\(number\|csc\|exp\)/);
  assert.match(expr, /card\.\?num\|cardnumber\|cvc\|cvv\|csc\|ccnum/);
});

/**
 * Evaluates buildScrollExpression inside a lightweight mock DOM in Node VM to verify
 * CSS overflow propagation, body-as-scroller, non-modal dialogs, and deltaX-only scrolling.
 */
function runScrollMock({ htmlStyle, bodyStyle, docScrollH = 0, docClientH = 800, bodyScrollH = 0, bodyClientH = 800, bodyScrollW = 1000, bodyClientW = 1000, dialogs = [], extraChildren = [], opts }) {
  const makeEl = (tag, props = {}) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: props.id || '',
      className: props.className || '',
      hidden: false,
      scrollTop: props.scrollTop ?? 0,
      scrollLeft: props.scrollLeft ?? 0,
      scrollHeight: props.scrollHeight ?? 800,
      clientHeight: props.clientHeight ?? 800,
      scrollWidth: props.scrollWidth ?? 1000,
      clientWidth: props.clientWidth ?? 1000,
      children: props.children || [],
      childNodes: props.children || [],
      _attrs: props.attrs || {},
      _style: { display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible', overflowX: 'visible', overflowY: 'visible', ...(props.style || {}) },
      _rect: props.rect || { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 },
      _matchesModal: Boolean(props.isModal),
      getAttribute(k) { return this._attrs[k] ?? null; },
      matches(sel) { return sel === ':modal' ? this._matchesModal : false; },
      getBoundingClientRect() { return this._rect; },
      scrollBy(o) {
        this.scrollLeft = Math.max(0, Math.min(Math.max(0, this.scrollWidth - this.clientWidth), this.scrollLeft + (o.left || 0)));
        this.scrollTop = Math.max(0, Math.min(Math.max(0, this.scrollHeight - this.clientHeight), this.scrollTop + (o.top || 0)));
      },
    };
    return el;
  };

  const dialogEls = dialogs.map((d) => makeEl(d.tag || 'div', d));
  const childEls = [...extraChildren.map((c) => makeEl(c.tag || 'div', c)), ...dialogEls];
  const body = makeEl('body', {
    id: 'app-body',
    scrollHeight: bodyScrollH,
    clientHeight: bodyClientH,
    scrollWidth: bodyScrollW,
    clientWidth: bodyClientW,
    style: bodyStyle,
    children: childEls,
  });
  const html = makeEl('html', {
    scrollHeight: docScrollH,
    clientHeight: docClientH,
    scrollWidth: bodyScrollW,
    clientWidth: bodyClientW,
    style: htmlStyle,
    children: [body],
  });

  const win = {
    innerWidth: 1000,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    location: { href: 'https://example.com/' },
    getComputedStyle: (el) => el._style,
    scrollBy(o) {
      win.scrollX = Math.max(0, Math.min(Math.max(0, html.scrollWidth - win.innerWidth), win.scrollX + (o.left || 0)));
      win.scrollY = Math.max(0, Math.min(Math.max(0, html.scrollHeight - win.innerHeight), win.scrollY + (o.top || 0)));
    },
    scrollTo(o) {
      if (typeof o.top === 'number') win.scrollY = Math.max(0, Math.min(Math.max(0, html.scrollHeight - win.innerHeight), o.top));
    },
  };

  const doc = {
    documentElement: html,
    body,
    scrollingElement: html,
    defaultView: win,
    querySelectorAll(sel) {
      if (sel.includes('dialog')) return dialogEls;
      return [];
    },
  };
  for (const el of [html, body, ...childEls]) el.ownerDocument = doc;

  const ctx = vm.createContext({
    window: win,
    document: doc,
    location: win.location,
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    get scrollX() { return win.scrollX; },
    get scrollY() { return win.scrollY; },
    getComputedStyle: win.getComputedStyle,
    URL,
    URLSearchParams,
    Map,
    Set,
    Array,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    RegExp,
  });
  const res = vm.runInContext(buildScrollExpression(opts), ctx);
  return { res, win, html, body, dialogEls };
}

test('buildScrollExpression handles body-as-scroller when html has overflow:hidden', () => {
  const { res, body, win } = runScrollMock({
    htmlStyle: { overflow: 'hidden', overflowY: 'hidden' },
    bodyStyle: { overflow: 'auto', overflowY: 'auto' },
    docScrollH: 800,
    bodyScrollH: 2000,
    bodyClientH: 800,
    opts: { direction: 'down' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.target, 'body#app-body');
  assert.equal(body.scrollTop, 600);
  assert.equal(win.scrollY, 0);
  assert.equal(res.pct, 50);
});

test('buildScrollExpression ignores non-modal role="dialog" cookie banners when page scrolls', () => {
  const { res, win, dialogEls } = runScrollMock({
    htmlStyle: { overflow: 'visible', overflowY: 'visible' },
    bodyStyle: { overflow: 'visible', overflowY: 'visible' },
    docScrollH: 2400,
    dialogs: [
      {
        id: 'cookie-banner',
        attrs: { role: 'dialog' },
        isModal: false,
        style: { overflow: 'auto', overflowY: 'auto' },
        scrollHeight: 500,
        clientHeight: 200,
        rect: { left: 0, top: 600, right: 1000, bottom: 800, width: 1000, height: 200 },
      },
    ],
    opts: { direction: 'down' },
  });
  assert.equal(res.ok, true);
  assert.equal(res.target, 'window');
  assert.equal(win.scrollY, 600);
  assert.equal(dialogEls[0].scrollTop, 0);
});

test('buildScrollExpression handles deltaX-only horizontal scrolling without moving vertically', () => {
  const { res, win } = runScrollMock({
    htmlStyle: { overflow: 'visible', overflowX: 'visible', overflowY: 'visible' },
    bodyStyle: { overflow: 'visible', overflowX: 'visible', overflowY: 'visible' },
    docScrollH: 2400,
    bodyScrollW: 2500,
    bodyClientW: 1000,
    opts: { deltaX: 300 },
  });
  assert.equal(res.ok, true);
  assert.equal(res.target, 'window');
  assert.equal(win.scrollX, 300);
  assert.equal(win.scrollY, 0);
  assert.equal(res.dx, 300);
  assert.equal(res.dy, 0);
});
