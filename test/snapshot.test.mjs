import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildExtractTextExpression,
  buildScrollExpression,
  buildSnapshotExpression,
  computeChromeExtensionId,
  computeSnapshotDiff,
  EXTENSION_MANIFEST_KEY,
  formatNetworkBodyDigest,
  PINNED_EXTENSION_ID,
  redactStorageValue,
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

test('formatNetworkBodyDigest redacts nested secrets and summarizes large JSON payloads into compact valid JSON', () => {
  // 1. Short JSON returned verbatim with recursive secret redaction
  const shortRaw = JSON.stringify({
    ok: true,
    user: { name: 'wyatt', api_key: 'sk-1234567890abcdefghijklmnop', nested: { accessToken: 'tok_secret_value' } },
    note: 'Auth Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc',
  });
  const shortOut = formatNetworkBodyDigest(shortRaw, { requestId: 'r1' });
  const shortParsed = JSON.parse(shortOut);
  assert.equal(shortParsed.user.name, 'wyatt');
  assert.equal(shortParsed.user.api_key, '[REDACTED]');
  assert.equal(shortParsed.user.nested.accessToken, '[REDACTED]');
  assert.doesNotMatch(shortOut, /sk-1234567890/);
  assert.doesNotMatch(shortOut, /eyJhbGci/);

  // 2. Large JSON array (150 items) produces compact JSON digest with count, keys, sample, and drill-down hint
  const bigRows = Array.from({ length: 150 }, (_, i) => ({
    id: i + 1,
    model: `quantum-decoder-${i + 1}`,
    score: 0.9 + i * 0.0001,
    secret_key: `sk-live-${'x'.repeat(24)}-${i}`,
  }));
  const bigRaw = JSON.stringify({ status: 'ok', items: bigRows });
  const digestOut = formatNetworkBodyDigest(bigRaw, { requestId: 'req-42' });
  assert.ok(digestOut.length < 1100, `Expected compact digest, got ${digestOut.length} chars`);
  assert.match(digestOut, /"count":150/);
  assert.match(digestOut, /"itemKeys":\["id","model","score","secret_key"\]/);
  assert.match(digestOut, /filter:"req-42"/);
  assert.doesNotMatch(digestOut, /sk-live-/);

  // 3. Expanded single-request drill-down allows larger body (still redacted)
  const medRaw = JSON.stringify({ data: Array.from({ length: 15 }, (_, i) => ({ i, name: `item-${i}`, token: 'secret-tok' })) });
  const expandedOut = formatNetworkBodyDigest(medRaw, { requestId: 'req-42', expanded: true });
  assert.equal(JSON.parse(expandedOut).data.length, 15);
  assert.equal(JSON.parse(expandedOut).data[0].token, '[REDACTED]');

  // 4. Drill-down hint explicitly includes includeBodies:true, and non-expanded maxChars cannot bypass 600-char list limit
  assert.match(digestOut, /filter:"req-42",includeBodies:true/);
  const listWithBigMax = formatNetworkBodyDigest(bigRaw, { requestId: 'req-42', expanded: false, maxChars: 12000 });
  assert.match(listWithBigMax, /"count":150/, 'non-expanded view must summarize large JSON even when maxChars is large');
  assert.ok(listWithBigMax.length < 1100);
});

test('formatNetworkBodyDigest redacts deep (>=9) secrets, hyphenated keys, and secret value patterns without over-redacting usage counters', () => {
  const fakeStripe = ['sk', 'live', '51Nabcdefghijklmnopqrstuvwxyz'].join('_');
  const fakeAws = 'AK' + 'IAIOSFODNN7EXAMPLE';
  const fakeGh = 'gh' + 'p_1234567890abcdefghijklmnopqrstuv';
  const fakeSlack = 'xox' + 'b-1234567890-abcdef';
  const payload = {
    usage: { prompt_tokens: 12, completion_tokens: 42, total_tokens: 54, hasToken: true },
    headers: { 'x-api-key': 'raw-key-123', 'access-key': 'acc-456', auth: 'secret-auth' },
    user: { pwd: 'mypassword', pass: 'pass123', credentials: 'cred-val', otp: 123456, pin: 9876, ssn: '123-45-6789', ccNumber: 4111111111111111 },
    bareJwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    stripe: fakeStripe,
    aws: fakeAws,
    gh: fakeGh,
    slack: fakeSlack,
    deep: { l1: { l2: { l3: { l4: { l5: { l6: { l7: { l8: { l9: { l10: { api_key: 'deep-secret-999', note: fakeAws } } } } } } } } } } },
  };
  const out = formatNetworkBodyDigest(JSON.stringify(payload), { requestId: 'sec-1', expanded: true, maxChars: 12000 });
  const parsed = JSON.parse(out);

  // Usage counters & booleans must NOT be over-redacted
  assert.equal(parsed.usage.prompt_tokens, 12);
  assert.equal(parsed.usage.completion_tokens, 42);
  assert.equal(parsed.usage.total_tokens, 54);
  assert.equal(parsed.usage.hasToken, true);

  // Hyphenated, abbreviated, and numeric secret keys must be redacted
  assert.equal(parsed.headers['x-api-key'], '[REDACTED]');
  assert.equal(parsed.headers['access-key'], '[REDACTED]');
  assert.equal(parsed.headers.auth, '[REDACTED]');
  assert.equal(parsed.user.pwd, '[REDACTED]');
  assert.equal(parsed.user.pass, '[REDACTED]');
  assert.equal(parsed.user.credentials, '[REDACTED]');
  assert.equal(parsed.user.otp, '[REDACTED]');
  assert.equal(parsed.user.pin, '[REDACTED]');
  assert.equal(parsed.user.ssn, '[REDACTED]');
  assert.equal(parsed.user.ccNumber, '[REDACTED]');

  // Value patterns & depth >= 9 nested secrets must never leak
  for (const leak of ['raw-key-123', 'acc-456', 'secret-auth', 'mypassword', '123456', '9876', '4111111111111111', 'eyJhbGci', fakeStripe.slice(0, 12), fakeAws.slice(0, 12), fakeGh.slice(0, 10), fakeSlack.slice(0, 10), 'deep-secret-999']) {
    assert.ok(!out.includes(leak), `Secret leaked in digest output: ${leak}`);
  }
});

test('buildExtractTextExpression pagination is lossless, scans >120K for find, and surfaces 400K scan cap cleanly', () => {
  const runTextMock = (paragraphs, opts) => {
    const pNodes = paragraphs.map((text) => ({
      nodeType: 1,
      tagName: 'P',
      hidden: false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 800, height: 20 }),
      childNodes: [{ nodeType: 3, textContent: text }],
      children: [],
    }));
    const main = {
      nodeType: 1,
      tagName: 'MAIN',
      hidden: false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 800, height: 800 }),
      childNodes: pNodes,
      children: pNodes,
    };
    const win = {
      innerWidth: 1000,
      innerHeight: 800,
      location: { href: 'https://example.com/doc' },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible' }),
    };
    const doc = {
      title: 'Doc',
      body: main,
      documentElement: main,
      defaultView: win,
      querySelector: (sel) => (sel.includes('main') ? main : null),
    };
    for (const p of pNodes) p.ownerDocument = doc;
    main.ownerDocument = doc;
    const ctx = vm.createContext({
      window: win,
      document: doc,
      location: win.location,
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
    return vm.runInContext(buildExtractTextExpression(opts), ctx);
  };

  // 1. Lossless concatenation across chunks matches unpaginated text exactly
  const smallParas = Array.from({ length: 18 }, (_, i) => `Line ${String(i + 1).padStart(2, '0')}: ${'alpha beta gamma '.repeat(4)}end-${i + 1}.`);
  const fullRes = runTextMock(smallParas, { maxChars: 50000 });
  const stripHeader = (t) => t.replace(/^# [^\n]+\n\n/, '');
  const stripFooter = (t) => t.replace(/\n\n\[chars [^\]]+\]$/, '');
  const expectedBody = stripHeader(fullRes.text);

  let assembled = '';
  let offset = 0;
  let guard = 0;
  while (guard++ < 30) {
    const chunk = runTextMock(smallParas, { offset, maxChars: 400 });
    assembled += stripFooter(stripHeader(chunk.text));
    if (!chunk.hasMore) break;
    assert.ok(chunk.nextOffset > offset);
    offset = chunk.nextOffset;
  }
  assert.equal(assembled, expectedBody, 'Concatenated paginated chunks must be strictly lossless');

  // 2. find scans past 120K chars (up to 400K hard cap)
  const bigParas = Array.from({ length: 1600 }, (_, i) => `Filler paragraph ${i}: ${'x'.repeat(80)}`);
  bigParas.push('Needle paragraph beyond 120K: QUANTUM_DECODER_HIT_999');
  const findRes = runTextMock(bigParas, { find: 'QUANTUM_DECODER_HIT_999', maxChars: 4000 });
  assert.match(findRes.text, /QUANTUM_DECODER_HIT_999/);
  assert.equal(findRes.scanTruncated, false);

  // 3. >400K doc hits hard cap: emits scanTruncated:true, footer note, and hasMore:false at end of scanned range
  const hugeParas = Array.from({ length: 4500 }, (_, i) => `Huge block ${i}: ${'y'.repeat(95)}`);
  const tail = runTextMock(hugeParas, { offset: 390_000, maxChars: 20_000 });
  assert.equal(tail.scanTruncated, true);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextOffset, null);
  assert.match(tail.text, /scan capped at 400000 chars/);
});

test('redactStorageValue masks sensitive storage/cookie keys and embedded JSON/JWT secrets while preserving safe fields', () => {
  assert.match(redactStorageValue('__Secure-next-auth.session-token', 'raw-session-12345'), /^\[REDACTED\] \(len=17\)$/);
  assert.match(redactStorageValue('JSESSIONID', 'ABCDEF123456'), /^\[REDACTED\]/);
  assert.match(redactStorageValue('access_token', 'tok_abc'), /^\[REDACTED\]/);
  assert.equal(redactStorageValue('theme', 'dark'), 'dark');
  assert.equal(redactStorageValue('prompt_tokens', '128'), '128');

  // Embedded JSON blob under an innocent key preserves safe fields while masking nested secrets
  const jsonBlob = JSON.stringify({ theme: 'dark', auth: { refreshToken: 'secret-ref-999' } });
  const redactedJson = redactStorageValue('app_store', jsonBlob);
  assert.match(redactedJson, /"theme":"dark"/);
  assert.match(redactedJson, /"\[REDACTED\]"/);
  assert.doesNotMatch(redactedJson, /secret-ref-999/);

  // Bare JWT under an innocent key name is masked
  const bareJwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  assert.match(redactStorageValue('misc_val', bareJwt), /^\[REDACTED\]/);
});
