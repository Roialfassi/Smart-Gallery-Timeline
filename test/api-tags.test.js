'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-tags-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const project = require('../src/services/project');
const { getDb } = require('../src/db/database');
const { scanDirectory } = require('../src/services/scanner');
const { regenerateFolderTags } = require('../src/services/keywords');
const { readEmbeddedKeywords } = require('../src/services/xmp');
const { createApp } = require('../src/api/server');

const base = path.join(tmp, 'lib');
const jpg = path.join(base, 'Lisbon', 'a.jpg');
let server, url, id;

test.before(async () => {
  fs.mkdirSync(path.dirname(jpg), { recursive: true });
  const img = sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } });
  await img.clone().jpeg().toFile(jpg);
  await img.clone().png().toFile(path.join(base, 'Lisbon', 'b.png'));
  project.createProject({ baseDir: base, name: 'T' });
  await scanDirectory(base);
  id = getDb().prepare("SELECT id FROM photos WHERE file_name = 'a.jpg'").get().id;
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${server.address().port}/api/photos/`;
});
test.after(() => {
  if (server) server.close();
  project.closeProject();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const add = async (photo, body) => {
  const r = await fetch(`${url}${photo}/tags`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};
const del = async (photo, tagId, q = '') => (await fetch(`${url}${photo}/tags/${tagId}${q}`, { method: 'DELETE' })).json();
const tagOf = (r, name) => r.photo.tags.find((t) => t.name === name);

test('tagging without opting in never touches the file', async () => {
  const before = fs.readFileSync(jpg);
  const r = await add(id, { name: 'Beach, Sunset' });
  assert.deepEqual([!!tagOf(r, 'beach'), !!tagOf(r, 'sunset'), r.wroteBack], [true, true, false]);
  assert.ok(fs.readFileSync(jpg).equals(before));
});

test('opting in writes only the user\'s tags, keeps the original, and needs no rescan', async () => {
  const before = fs.readFileSync(jpg);
  const r = await add(id, { name: 'זריחה', writeback: true });
  assert.equal(r.writeError, null);
  assert.deepEqual(readEmbeddedKeywords(fs.readFileSync(jpg)).sort(), ['beach', 'sunset', 'זריחה'].sort());
  const originals = path.join(base, '.smartgallery', 'originals');
  assert.ok(fs.readFileSync(path.join(originals, fs.readdirSync(originals)[0])).equals(before));
  const s = await scanDirectory(base);
  assert.deepEqual([s.added, s.updated, s.missing], [0, 0, 0]);
});

test('removing with file saving on also removes it from the file', async () => {
  const beach = getDb().prepare("SELECT id FROM tags WHERE name = 'beach'").get().id;
  const r = await del(id, beach, '?writeback=1');
  assert.equal(r.wroteBack, true);
  assert.ok(!readEmbeddedKeywords(fs.readFileSync(jpg)).includes('beach'));
});

test('a tag that cannot go in the file is still saved, and says so', async () => {
  const png = getDb().prepare("SELECT id FROM photos WHERE file_name = 'b.png'").get().id;
  const r = await add(png, { name: 'keep', writeback: true });
  assert.equal(r.status, 200);
  assert.ok(tagOf(r, 'keep'));
  assert.equal(r.writeError.errorCode, 'INVALID_IMAGE_FORMAT');
});

test('a removed folder tag stays removed; undo restores it as a folder tag', async () => {
  regenerateFolderTags();
  const t = getDb().prepare("SELECT id FROM tags WHERE name = 'lisbon'").get().id;
  await del(id, t);
  regenerateFolderTags();
  const has = () => getDb().prepare('SELECT source FROM photo_tags WHERE photo_id = ? AND tag_id = ?').get(id, t);
  assert.equal(has(), undefined);
  await add(id, { name: 'lisbon', source: 'automatic' });
  assert.equal(has().source, 'automatic');
});

test('empty names and unknown photos get clear errors', async () => {
  const empty = await add(id, { name: ' , ' });
  assert.deepEqual([empty.status, empty.errorCode], [400, 'VALIDATION_ERROR']);
  assert.equal((await add(99999, { name: 'x' })).status, 404);
});
