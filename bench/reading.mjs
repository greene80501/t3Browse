// Opt-in live Chrome test. All pages and delayed resources come from loopback.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const task = 'Reading-' + randomUUID().slice(0, 8);
const client = new Client({ name: 'reading-benchmark', version: '1' });
const server = http.createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.url.startsWith('/slow/')) {
    setTimeout(() => { res.writeHead(204); res.end(); }, 600);
    return;
  }
  const id = req.url.slice(1);
  if (!/^(fast|slow|form)-[0-9]+$/.test(id)) { res.writeHead(404); res.end(); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Page ${id}</title>
    <main><a href="/target/${id}">Read ${id}</a>
    ${id.startsWith('slow') ? `<img src="/slow/${id}">` : ''}
    ${id.startsWith('form') ? '<input type="checkbox"><select><option>Default</option><option>Other</option></select>' : ''}
    </main>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const call = async (action, options = {}) => {
  const result = await client.callTool({ name: 'tabs', arguments: { task, action, ...options } });
  const text = result.content[0].text;
  if (result.isError) throw Error(text);
  return text;
};
try {
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/mcp.mjs', import.meta.url))],
  }));
  const first = await call('visit', { url: base + '/fast-0', view: 'links' });
  const tabId = first.match(/#\d+/)?.[0];
  assert.ok(tabId);
  for (const kind of ['fast', 'slow', 'form']) {
    const times = [];
    for (let i = 1; i <= 5; i++) {
      const id = kind + '-' + i;
      const start = performance.now();
      const text = await call('visit', { url: base + '/' + id, view: 'links' });
      times.push(Math.round(performance.now() - start));
      assert.ok(text.includes(tabId) && text.includes('Page ' + id) && text.includes('/target/' + id), text);
    }
    console.log(kind, 'ms:', times, 'median:', [...times].sort((a, b) => a - b)[2]);
  }
  const list = await call('list');
  assert.equal(list.split('\n').length, 1);
  assert.ok(list.includes(tabId));
} finally {
  try {
    await call('close');
    assert.match(await call('list'), /no matching Chrome tabs/);
  } finally {
    await client.close();
    server.close();
    server.closeAllConnections();
  }
}
