'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-exp-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const project = require('../src/services/project');
const { getDb } = require('../src/db/database');
const { scanDirectory } = require('../src/services/scanner');
const { createApp, shutdown } = require('../src/api/server');

const base = path.join(tmp, 'lib');
let server, url, ids;
test.before(async () => {
  fs.mkdirSync(base);
  for (const c of ['red', 'lime', 'blue']) {
    await sharp({ create: { width: 160, height: 120, channels: 3, background: c } }).jpeg().toFile(path.join(base, `${c}.jpg`));
  }
  project.createProject({ baseDir: base, name: 'T' });
  await scanDirectory(base);
  ids = getDb().prepare('SELECT id FROM photos ORDER BY file_name').all().map((r) => r.id);
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/api/export/`;
});
test.after(async () => { server.close(); await shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = (p, body = {}) => fetch(url + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
async function finished() {
  for (let i = 0; i < 300; i++) {
    const s = await (await fetch(`${url}status`)).json();
    if (!s.running && s.terminal) return s.terminal;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('export did not finish');
}

test('estimate and preview use the chosen photos; bad options are refused', async () => {
  assert.equal((await (await post('estimate', { photoIds: ids.slice(0, 2) })).json()).photos, 2);
  const p = await post('preview', { photoIds: ids, aspect: '1:1', frame: 1 });
  const m = await sharp(Buffer.from(await p.arrayBuffer())).metadata();
  assert.equal(m.width, m.height);
  assert.equal((await post('mp4', { photoIds: ids, aspect: '3:7' })).status, 400);
});

test('a finished video downloads under its own name, and only in its own project', async (t) => {
  await post('mp4', { photoIds: [ids[2], ids[0]], secondsPerPhoto: 0.5, title: 'טיול', motion: 'none' });
  const end = await finished();
  if (end.errorCode === 'FFMPEG_MISSING') return t.skip('ffmpeg unavailable');
  assert.equal(end.phase, 'complete', end.message);
  assert.equal(end.photos, 2);
  const r = await fetch(`${url}download`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment; .*filename\*=UTF-8''/);
  assert.equal(Buffer.from(await r.arrayBuffer()).toString('latin1', 4, 8), 'ftyp');

  project.createProject({ baseDir: path.join(tmp, 'other'), name: 'Other' });
  assert.equal((await fetch(`${url}download`)).status, 404);
  assert.equal((await (await fetch(`${url}status`)).json()).lastResult, null);
  project.openProject(base);
});

test('cancel ends the export as cancelled, not failed', async (t) => {
  const many = Array.from({ length: 60 }, (_, i) => ids[i % 3]);
  const s = await post('mp4', { photoIds: many, secondsPerPhoto: 3 });
  assert.equal(s.status, 200);
  await post('cancel');
  const end = await finished();
  if (end.errorCode === 'FFMPEG_MISSING') return t.skip('ffmpeg unavailable');
  assert.equal(end.phase, 'cancelled');
});
