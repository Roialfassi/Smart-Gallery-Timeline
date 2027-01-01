'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { api, add, newProject, getDb } = require('../test-support/catalog');
const project = require('../src/services/project');
const backups = require('../src/db/backups');

const count = () => getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get();
const dirOf = (base) => path.join(base, '.smartgallery');

test('a backup says what is in it, and putting it back can be undone', async () => {
  const base = newProject();
  const a = add({ at: '2024-05-01T10:00:00', favorite: 1 });
  const album = (await api('POST', '/api/albums', { name: 'Spring', ids: [a] })).body.album;
  const made = (await api('POST', '/api/backups')).body;
  let list = (await api('GET', '/api/backups')).body.backups;
  assert.deepStrictEqual([list.length, list[0].name, list[0].kind, list[0].photos, list[0].favorites, list[0].albums, list[0].usable], [1, made.name, 'manual', 1, 1, 1, true]);
  add({ at: '2024-05-02T10:00:00' });
  await api('DELETE', `/api/albums/${album.id}`);
  const before = (await api('GET', '/api/projects/active')).body.project.imageVersion;
  const back = (await api('POST', '/api/projects/restore', { baseDir: base, name: made.name })).body;
  assert.deepStrictEqual([back.restored, count(), (await api('GET', '/api/albums')).body.albums.length], [made.name, 1, 1]);
  assert.notStrictEqual((await api('GET', '/api/projects/active')).body.project.imageVersion, before, 'no old picture is shown for a photo');
  list = (await api('GET', '/api/backups')).body.backups;
  assert.deepStrictEqual(list.map((b) => b.kind).sort(), ['before', 'manual']);
  assert.strictEqual(list.find((b) => b.kind === 'before').photos, 2);
  await api('POST', '/api/projects/restore', { baseDir: base, name: back.kept });
  assert.deepStrictEqual([count(), (await api('GET', '/api/albums')).body.albums.length], [2, 0]);
});

test('a library with a damaged catalog can be brought back', async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  const { name } = await backups.make();
  project.closeProject();
  const file = path.join(dirOf(base), 'gallery.db');
  for (const end of ['-wal', '-shm']) fs.rmSync(file + end, { force: true });
  fs.writeFileSync(file, 'this is no catalog'.repeat(500));
  assert.strictEqual((await api('POST', '/api/projects/open', { baseDir: base })).body.errorCode, 'CATALOG_UNREADABLE');
  const { body } = await api('GET', `/api/projects/backups?baseDir=${encodeURIComponent(base)}`);
  assert.deepStrictEqual(body.backups.map((b) => b.name), [name]);
  assert.strictEqual((await api('POST', '/api/projects/restore', { baseDir: base, name })).status, 200);
  assert.strictEqual(count(), 1);
  const kept = (await api('GET', '/api/backups')).body.backups.find((b) => b.kind === 'before');
  assert.strictEqual(kept.damaged, true, 'even the damaged one is kept');
});

test('a bad backup changes nothing', async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  const dir = path.join(dirOf(base), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gallery-manual-20240101T000000000Z.db'), 'x'.repeat(9000));
  const newer = new Database(path.join(dir, 'gallery-manual-20240102T000000000Z.db'));
  newer.exec('CREATE TABLE photos (id, status, favorite)');
  newer.pragma('user_version = 999');
  newer.close();
  // Readable, but not a catalog this app can open.
  const broken = new Database(path.join(dir, 'gallery-manual-20240103T000000000Z.db'));
  broken.exec('CREATE TABLE photos (id, status, favorite)');
  broken.pragma('user_version = 1');
  broken.close();
  for (const [name, code] of [['20240101T000000000Z', 'CATALOG_UNREADABLE'], ['20240102T000000000Z', 'CATALOG_TOO_NEW'], ['20240103T000000000Z', null]]) {
    const r = await api('POST', '/api/projects/restore', { baseDir: base, name: `gallery-manual-${name}.db` });
    assert.ok(r.status >= 400, name);
    if (code) assert.strictEqual(r.body.errorCode, code);
    assert.strictEqual(count(), 1, 'the library is open, as it was');
  }
  for (const name of ['../../x.db', 'gallery.db', '', null]) assert.strictEqual((await api('POST', '/api/projects/restore', { baseDir: base, name })).status, 400);
  assert.ok(!fs.existsSync(path.join(dirOf(base), 'gallery.db.restoring')));
});

test('a copy is made once a week, and old ones make room', async () => {
  newProject();
  const auto = () => backups.list().filter((b) => b.kind === 'auto').length;
  const later = async (test_) => { for (let i = 0; i < 200 && !test_(); i++) await new Promise((r) => setTimeout(r, 20)); };
  backups.schedule(5);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(auto(), 0, 'nothing to keep yet');
  add({ at: '2024-05-01T10:00:00' });
  backups.schedule(5);
  await later(() => auto() === 1);
  assert.strictEqual(auto(), 1);
  backups.schedule(5);
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(auto(), 1, 'a recent one is enough');
  for (let i = 0; i < 5; i++) await backups.make('manual');
  assert.strictEqual(backups.list().filter((b) => b.kind === 'manual').length, 3);
});

test('a restore that was cut short is finished, never answered with an empty library', async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00', favorite: 1 });
  const { name } = await backups.make();
  add({ at: '2024-05-02T10:00:00' });
  project.closeProject();
  const dir = dirOf(base);
  const file = path.join(dir, 'gallery.db');
  const open = () => api('POST', '/api/projects/open', { baseDir: base });
  // Killed after the old catalog was moved away and before the new one was in its place.
  fs.copyFileSync(path.join(dir, 'backups', name), `${file}.restoring`);
  fs.renameSync(file, path.join(dir, 'backups', 'gallery-before-20240601T000000000Z.db'));
  fs.writeFileSync(`${file}-wal`, 'of the old one');
  assert.strictEqual((await open()).status, 200);
  assert.strictEqual(count(), 1);
  assert.ok(!fs.existsSync(`${file}.restoring`));
  project.closeProject();
  // Killed while the copy was still being written: nothing had happened yet.
  const half = path.join(dir, 'backups', 'gallery-auto-20240601T000000000Z.db.partial');
  fs.writeFileSync(half, 'half');
  fs.writeFileSync(`${file}.restoring`, 'half');
  await open();
  assert.strictEqual(count(), 1);
  assert.ok(!fs.existsSync(`${file}.restoring`) && !fs.existsSync(half));
  project.closeProject();
  // The catalog is gone, or was emptied: the copies are offered instead of starting over.
  for (const lose of [() => fs.rmSync(file), () => fs.writeFileSync(file, '')]) {
    lose();
    assert.strictEqual((await open()).body.errorCode, 'CATALOG_MISSING');
    assert.strictEqual((await api('POST', '/api/projects/restore', { baseDir: base, name })).status, 200);
    assert.strictEqual(count(), 1);
    project.closeProject();
  }
});

test('a full disk: said in plain words, nothing half-saved, and everything goes on once there is space', async (t) => {
  const base = newProject();
  const id = add({ at: '2024-05-01T10:00:00' });
  const db = getDb();
  // The real refusal from SQLite, by not letting the catalog grow.
  db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`);
  let r;
  for (let i = 0; i < 400; i++) { r = await api('POST', '/api/albums', { name: `Album ${i} ${'x'.repeat(180)}`, ids: [id] }); if (r.status !== 200) break; }
  assert.deepStrictEqual([r.status, r.body.errorCode], [507, 'DISK_FULL']);
  assert.match(r.body.message, /disk is full.*Free some space/);
  const albums = (await api('GET', '/api/albums')).body.albums;
  assert.ok(albums.every((a) => a.count === undefined || a.count === 1), 'no album without its photo');
  assert.strictEqual(db.pragma('integrity_check', { simple: true }), 'ok');
  db.pragma('max_page_count = 1000000');
  assert.strictEqual((await api('POST', '/api/albums', { name: 'After', ids: [id] })).status, 200);

  const { name } = await backups.make();
  t.mock.method(fs, 'copyFileSync', (from, to) => { fs.writeFileSync(to, 'half'); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });
  r = await api('POST', '/api/projects/restore', { baseDir: base, name });
  assert.deepStrictEqual([r.body.errorCode, r.body.message], ['DISK_FULL', 'There is not enough free disk space to put that backup back. Nothing was changed.']);
  assert.ok(!fs.existsSync(path.join(dirOf(base), 'gallery.db.restoring')));
  assert.strictEqual(count(), 1, 'the library is open again as it was');
});
