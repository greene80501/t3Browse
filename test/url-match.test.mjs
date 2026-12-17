import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compactDisplayUrl,
  findBestMatchingTab,
  isRestrictedChromeUrl,
  matchProtectedDomain,
  normalizeDomainPattern,
  normalizeNavigateUrl,
  normalizeUrlForDiff,
} from '../dist/lib.mjs';

const sampleTabs = [
  {
    tabId: 1,
    windowId: 1,
    index: 0,
    url: 'https://github.com/org/repo/pull/42/files',
    title: 'Fix auth race by green · Pull Request #42',
    active: false,
    pinned: false,
    groupId: 10,
    groupTitle: 'Work',
    ownership: 'user',
    attached: false,
  },
  {
    tabId: 2,
    windowId: 1,
    index: 1,
    url: 'https://docs.stripe.com/api/webhooks',
    title: 'Webhooks | Stripe API Reference',
    active: true,
    pinned: false,
    groupId: -1,
    ownership: 'user',
    attached: false,
  },
  {
    tabId: 3,
    windowId: 1,
    index: 2,
    url: 'https://docs.stripe.com/api/webhooks',
    title: 'Webhooks | Stripe API Reference',
    active: false,
    pinned: false,
    groupId: 20,
    groupTitle: 'Research',
    ownership: 'owned',
    task: 'Research',
    attached: true,
  },
  {
    tabId: 4,
    windowId: 2,
    index: 0,
    url: 'chrome://extensions/',
    title: 'Extensions',
    active: true,
    pinned: false,
    groupId: -1,
    ownership: 'user',
    attached: false,
  },
];

test('matches exact URL and prefers active user tab over agent-owned duplicate', () => {
  const hit = findBestMatchingTab(sampleTabs, { url: 'https://docs.stripe.com/api/webhooks' });
  assert.ok(hit);
  assert.equal(hit.tab.tabId, 2);
});

test('matches user PR tab from partial link without scheme or /files suffix', () => {
  const hit = findBestMatchingTab(sampleTabs, { url: 'github.com/org/repo/pull/42' });
  assert.ok(hit);
  assert.equal(hit.tab.tabId, 1);
  assert.equal(hit.tab.groupTitle, 'Work');
});

test('matches active tab and skips chrome:// internal page when a real active tab exists', () => {
  const hit = findBestMatchingTab(sampleTabs, { active: true });
  assert.ok(hit);
  assert.equal(hit.tab.tabId, 2);
});

test('matches by title substring', () => {
  const hit = findBestMatchingTab(sampleTabs, { title: 'Pull Request #42' });
  assert.ok(hit);
  assert.equal(hit.tab.tabId, 1);
});

test('identifies restricted chrome URLs and normalizes navigate URLs', () => {
  assert.equal(isRestrictedChromeUrl('chrome://settings'), true);
  assert.equal(isRestrictedChromeUrl('https://chromewebstore.google.com/detail/xyz'), true);
  assert.equal(isRestrictedChromeUrl('https://example.com'), false);
  assert.equal(normalizeNavigateUrl('example.com/docs'), 'https://example.com/docs');
  assert.equal(normalizeNavigateUrl('localhost:3000/api'), 'http://localhost:3000/api');
  assert.equal(normalizeNavigateUrl('chrome://settings'), 'chrome://settings');
});

test('compactDisplayUrl strips Google/UTM tracking params while keeping meaningful query params', () => {
  const noisy =
    'https://www.google.com/search?q=t3browse&sca_esv=abc123&rlz=1C1GCEA&sxsrf=AE3TifM_really_long_junk&gs_lp=Egdnd3Mtd2l6&ved=2ahUKEwj&ei=xyz';
  const clean = compactDisplayUrl(noisy);
  assert.equal(clean, 'https://www.google.com/search?q=t3browse');
  assert.ok(clean.length < 50);

  const utm = 'https://grayarealabs.com/research?utm_source=twitter&utm_medium=social&page=2#bench';
  assert.equal(compactDisplayUrl(utm), 'https://grayarealabs.com/research?page=2#bench');
});

test('normalizeUrlForDiff ignores playback timestamps, hashes, and tracking params', () => {
  const a = normalizeUrlForDiff('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1008s&si=abc#comments');
  const b = normalizeUrlForDiff('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1042s&pp=xyz');
  assert.equal(a, b);
  assert.equal(a, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

test('normalizeDomainPattern and matchProtectedDomain enforce exact & subdomain matching without false positives', () => {
  assert.equal(normalizeDomainPattern('https://www.chase.com/login?foo=1'), 'chase.com');
  assert.equal(normalizeDomainPattern('*.1password.com'), '1password.com');
  assert.equal(normalizeDomainPattern('mail.google.com'), 'mail.google.com');
  assert.equal(normalizeDomainPattern('10.11.8.146:4000'), '10.11.8.146');
  assert.equal(normalizeDomainPattern('chrome://settings'), null);
  assert.equal(normalizeDomainPattern('not a valid domain'), null);

  const rules = ['chase.com', 'mail.google.com', '1password.com'];
  assert.equal(matchProtectedDomain('https://chase.com/', rules), 'chase.com');
  assert.equal(matchProtectedDomain('https://secure.chase.com/web/auth', rules), 'chase.com');
  assert.equal(matchProtectedDomain('https://www.chase.com/', rules), 'chase.com');
  assert.equal(matchProtectedDomain('https://not-chase.com/', rules), null);
  assert.equal(matchProtectedDomain('https://mail.google.com/mail/u/0/', rules), 'mail.google.com');
  assert.equal(matchProtectedDomain('https://docs.google.com/document/d/1', rules), null);
  assert.equal(matchProtectedDomain('chrome://extensions/', rules), null);
});
