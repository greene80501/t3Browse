import assert from 'node:assert/strict';
import test from 'node:test';
import {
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
