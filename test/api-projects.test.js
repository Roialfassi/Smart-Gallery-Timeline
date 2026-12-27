'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-prj-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const { createApp, shutdown } = require('../src/api/server');
let server, url;
test.before(async () => {
  for (const c of ['red', 'blue']) {
    fs.mkdirSync(path.join(tmp, c));
    await sharp({ create: { width: 60, height: 40, channels: 3, background: c } }).jpeg().toFile(path.join(tmp, c, 'a.jpg'));
  }
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = async (p, body = {}) => {
  const r = await fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
async function createAndIndex(name) {
  const { project } = await post('/api/projects/new', { baseDir: path.join(tmp, name), name });
  await post('/api/scan');
  for (let i = 0; i < 100; i++) {
    const s = await (await fetch(`${url}/api/scan/status`)).json();
    if (s.terminal) { assert.equal(s.terminal.summary.added, 1); return project; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('scan did not finish');
}

test('two projects never share pictures, even though both number photos from 1', async () => {
  const red = await createAndIndex('red');
  const first = await fetch(`${url}/api/thumb/1?p=${red.id}`);
  assert.equal(first.headers.get('cache-control'), 'private, no-cache');
  const { r } = (await sharp(Buffer.from(await first.arrayBuffer())).stats()).dominant;
  assert.ok(r > 200);

  const blue = await createAndIndex('blue');
  assert.notEqual(blue.id, red.id);
  assert.equal((await fetch(`${url}/api/thumb/1?p=${red.id}`)).status, 409);
  const again = await fetch(`${url}/api/thumb/1?p=${blue.id}`, { headers: { 'If-None-Match': first.headers.get('etag') } });
  assert.equal(again.status, 200);
  assert.ok((await sharp(Buffer.from(await again.arrayBuffer())).stats()).dominant.b > 200);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'blue')).sort(), ['.smartgallery', 'a.jpg']); // indexed in place
});

test('a whole drive needs confirming, and nothing is created before that', async () => {
  const root = path.parse(tmp).root;
  const existed = fs.existsSync(path.join(root, '.smartgallery'));
  const r = await post('/api/projects/new', { baseDir: root });
  assert.deepEqual([r.status, r.errorCode], [409, 'NEEDS_CONFIRMATION']);
  assert.equal(fs.existsSync(path.join(root, '.smartgallery')), existed);
});

test('a missing project stays listed until it is removed', async () => {
  fs.renameSync(path.join(tmp, 'red'), path.join(tmp, 'red-away'));
  const list = async () => (await (await fetch(`${url}/api/projects/recent`)).json()).projects.map((p) => [p.name, p.available]);
  assert.deepEqual(await list(), [['blue', true], ['red', false]]);
  await post('/api/projects/recent/remove', { baseDir: path.join(tmp, 'red') });
  assert.deepEqual(await list(), [['blue', true]]);
});
