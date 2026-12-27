'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-sec-'));
process.env.SGT_CACHE_DIR = tmp;
const { createApp, runProgressJob, busyJob, shutdown } = require('../src/api/server');
const { hostAllowed, isLoopbackBind } = require('../src/api/security');

let server, port;
test.before(async () => {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  port = server.address().port;
});
test.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function call(method, url, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a foreign Host header (DNS rebinding) is refused for pages and API', async () => {
  for (const url of ['/', '/api/health', '/api/fs/list']) {
    assert.equal((await call('GET', url, { Host: `evil.example:${port}` })).status, 403, url);
  }
  assert.equal((await call('GET', '/api/health', { Host: '127.0.0.1:1' })).status, 403);
});

test('the app itself is allowed by either loopback name', async () => {
  for (const name of ['127.0.0.1', 'localhost']) {
    const r = await call('GET', '/api/health', { Host: `${name}:${port}`, 'Sec-Fetch-Site': 'same-origin' });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  }
});

test('another website cannot call the API, but can link to the app', async () => {
  assert.equal((await call('POST', '/api/scan/cancel', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('POST', '/api/scan/cancel', { Origin: 'null' })).status, 403);
  assert.equal((await call('GET', '/api/health', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await call('GET', '/', { 'Sec-Fetch-Site': 'cross-site' })).status, 200);
});

test('host rules: names are never accepted for remote use, addresses are', () => {
  assert.equal(hostAllowed('192.168.1.5:4173', 4173, false), false);
  assert.equal(hostAllowed('192.168.1.5:4173', 4173, true), true);
  assert.equal(hostAllowed('evil.example:4173', 4173, true), false);
  assert.equal(hostAllowed('[::1]:4173', 4173, false), true);
  assert.equal(hostAllowed(undefined, 4173, false), false);
  assert.equal(isLoopbackBind('0.0.0.0'), false);
  assert.equal(isLoopbackBind('127.0.0.1'), true);
});

test('malformed JSON is a 400 with a structured error', async () => {
  const r = await call('POST', '/api/projects/open', { 'Content-Type': 'application/json' }, '{oops');
  assert.equal(r.status, 400);
  assert.equal(JSON.parse(r.text).errorCode, 'VALIDATION_ERROR');
});

test('cancel aborts the running job, and shutdown waits for it to stop', async () => {
  const untilAborted = (onStop) => (_progress, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => setTimeout(() => { onStop(); resolve({ cancelled: true }); }, 30));
  });
  let stopped = 0;
  const first = runProgressJob(untilAborted(() => { stopped++; }));
  assert.ok(busyJob());
  assert.equal((await call('POST', '/api/scan/cancel')).status, 200);
  assert.equal((await first).cancelled, true);
  assert.equal(busyJob(), null);

  runProgressJob(untilAborted(() => { stopped++; }));
  await shutdown();
  assert.equal(stopped, 2);
});
