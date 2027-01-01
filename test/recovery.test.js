'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { TMP, photo, api, add, newProject, getDb } = require('../test-support/catalog');
const { runScan } = require('../src/api/server');
const project = require('../src/services/project');
const backups = require('../src/db/backups');
const lock = require('../src/db/lock');

const cache = process.env.SGT_CACHE_DIR;
const own = (base) => path.join(base, '.smartgallery');
const count = () => getDb().prepare('SELECT COUNT(*) FROM photos').pluck().get();
const open = (baseDir) => api('POST', '/api/projects/open', { baseDir });
const again = (baseDir, confirmed = true) => api('POST', '/api/projects/start-again', { baseDir, confirmed });
const code = (r) => r.body.errorCode;
const linkedDir = () => project.getActive().catalogDir;

async function linked(name) {
  const dir = path.join(TMP, name);
  await photo(path.join(dir, 'one.jpg'));
  await photo(path.join(dir, 'sub', 'two.jpg'));
  assert.strictEqual((await api('POST', '/api/projects/link', { baseDir: dir, name })).status, 200);
  await runScan(dir);
  return dir;
}

test('a library whose catalog is gone never opens as an empty one, with or without backups', async () => {
  const base = newProject();
  await photo(path.join(base, 'a.jpg'));
  await runScan(base);
  project.closeProject();
  const file = path.join(own(base), 'gallery.db');
  const gone = async (what) => {
    const r = await open(base);
    assert.deepStrictEqual([r.status, code(r)], [400, 'CATALOG_MISSING'], what);
    assert.match(r.body.message, /missing.*Your photos are not affected/);
    assert.ok(!fs.existsSync(file) || fs.statSync(file).size <= 4096, `${what}: nothing was made in its place`);
    assert.strictEqual(project.getActive(), null);
    assert.strictEqual(code(await api('POST', '/api/projects/new', { baseDir: base, confirmed: true })), 'WRITE_LOCK_FAILED', 'nor by making a library there');
  };
  fs.rmSync(file);
  await gone('deleted');
  fs.writeFileSync(file, '');
  await gone('emptied');
  fs.rmSync(file);
  new Database(file).exec('PRAGMA user_version = 0; VACUUM').close(); // what SQLite makes of a missing file
  await gone('no tables');
  fs.rmSync(file, { force: true });
  fs.rmSync(path.join(own(base), 'project.json'));
  await gone('only previews left');
  assert.deepStrictEqual((await api('GET', `/api/projects/backups?baseDir=${encodeURIComponent(base)}`)).body.backups, []);

  assert.strictEqual(code(await again(base, false)), 'NEEDS_CONFIRMATION');
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(`${file}-wal`, 'of the lost one');
  assert.strictEqual((await again(base)).status, 200);
  await runScan(base);
  assert.strictEqual(count(), 1, 'the photos are read again');
  assert.ok(fs.readdirSync(path.join(own(base), 'backups')).some((n) => /^gallery-before-.*-wal$/.test(n)), 'what was left is kept');
  assert.strictEqual(code(await again(base)), 'ALREADY_A_PROJECT', 'never for a library that works');
  project.closeProject();
  assert.strictEqual(code(await again(base)), 'ALREADY_A_PROJECT');
  assert.strictEqual((await open(base)).status, 200);
});

test('a damaged catalog without a backup is kept when starting again', async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  project.closeProject();
  const file = path.join(own(base), 'gallery.db');
  for (const end of ['-wal', '-shm']) fs.rmSync(file + end, { force: true });
  const damaged = 'this is no catalog'.repeat(500);
  fs.writeFileSync(file, damaged);
  assert.strictEqual(code(await open(base)), 'CATALOG_UNREADABLE');
  assert.strictEqual((await again(base)).status, 200);
  const [kept] = fs.readdirSync(path.join(own(base), 'backups'));
  assert.strictEqual(fs.readFileSync(path.join(own(base), 'backups', kept), 'utf8'), damaged);
});

test('an open library whose file vanished is not started over by the next request', () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  require('../src/db/database').closeDb();
  fs.rmSync(path.join(own(base), 'gallery.db'));
  assert.throws(() => getDb(), (e) => e.errorCode === 'CATALOG_MISSING');
  project.closeProject();
});

test('nothing at all is left of a library: the app still knows there was one', async () => {
  const dir = await linked('Vanished');
  const catalog = linkedDir();
  const copy = path.join(TMP, 'usb', 'copy of my library');
  await api('POST', '/api/albums', { name: 'Kept', ids: [1] });
  fs.mkdirSync(copy, { recursive: true });
  for (const n of ['gallery.db', 'gallery.db-wal']) fs.copyFileSync(path.join(catalog, n), path.join(copy, n)); // album still in the log
  project.closeProject();
  fs.rmSync(catalog, { recursive: true });
  for (const r of [await open(dir), await api('POST', '/api/projects/link', { baseDir: dir })]) assert.deepStrictEqual([code(r), r.body.message.includes('Vanished')], ['CATALOG_MISSING', true]);
  assert.ok(!fs.existsSync(catalog));

  // A copy of the catalog, kept on another drive.
  assert.strictEqual((await api('GET', `/api/projects/backups?baseDir=${encodeURIComponent(dir)}&from=${encodeURIComponent(path.join(TMP, 'nowhere'))}`)).status, 404);
  const [found] = (await api('GET', `/api/projects/backups?baseDir=${encodeURIComponent(dir)}&from=${encodeURIComponent(copy)}`)).body.backups;
  assert.deepStrictEqual([found.kind, found.photos, found.albums, found.library, found.usable], ['copy', 2, 1, 'Vanished', true]);
  const before = fs.readFileSync(path.join(copy, 'gallery.db'));
  assert.strictEqual((await api('POST', '/api/projects/restore', { baseDir: dir, name: found.name, file: found.file })).status, 200);
  assert.deepStrictEqual([count(), (await api('GET', '/api/albums')).body.albums[0].name, project.getActive().linked], [2, 'Kept', true]);
  assert.deepStrictEqual(fs.readFileSync(path.join(copy, 'gallery.db')), before, 'the copy is only read');
  assert.strictEqual((await runScan(dir)).added, 0);

  const base = newProject('Managed');
  project.closeProject();
  fs.rmSync(own(base), { recursive: true });
  assert.strictEqual(code(await open(base)), 'CATALOG_MISSING');
  assert.strictEqual(code(await api('POST', '/api/projects/new', { baseDir: base, confirmed: true })), 'CATALOG_MISSING');
  assert.ok(!fs.existsSync(own(base)));
  assert.strictEqual((await again(base)).status, 200);
  assert.strictEqual(project.getActive().name, 'Managed');
});

test('a log left behind by a lost catalog is not applied to the backup put back', async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  const { name } = await backups.make();
  for (let i = 0; i < 40; i++) add({ at: '2024-05-02T10:00:00' });
  const file = path.join(own(base), 'gallery.db');
  const wal = fs.readFileSync(`${file}-wal`); // real pages of the catalog that is about to be lost
  assert.ok(wal.length > 4096);
  project.closeProject();
  fs.rmSync(file);
  fs.writeFileSync(`${file}-wal`, wal);
  assert.strictEqual((await api('POST', '/api/projects/restore', { baseDir: base, name })).status, 200);
  assert.strictEqual(count(), 1);
  assert.strictEqual(getDb().pragma('integrity_check', { simple: true }), 'ok');
});

test('the manifest of a browsed folder is lost: its library is still found', async () => {
  const dir = await linked('No manifest');
  const { id } = project.getActive();
  fs.rmSync(path.join(linkedDir(), 'project.json'));
  project.closeProject();
  const r = await api('POST', '/api/projects/link', { baseDir: dir });
  assert.deepStrictEqual([r.body.existing, r.body.project.id, count()], [true, id, 2]);
});

test('choosing the folder under its new drive letter offers the library instead of an empty one', async () => {
  const dir = await linked('Drive X');
  await api('POST', '/api/photos/favorite', { ids: [1], favorite: true });
  project.closeProject();
  const moved = path.join(TMP, 'Drive Y');
  fs.renameSync(dir, moved);
  const r = await api('POST', '/api/projects/link', { baseDir: moved, name: 'Y' });
  assert.deepStrictEqual([r.status, code(r), r.body.details.baseDir], [409, 'LIBRARY_MOVED', dir]);
  await open(dir);
  assert.strictEqual((await api('POST', '/api/projects/reconnect', { baseDir: moved })).status, 200);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photos WHERE favorite = 1').pluck().get(), 1);
  fs.cpSync(moved, path.join(TMP, 'Drive Z'), { recursive: true });
  assert.strictEqual((await api('POST', '/api/projects/link', { baseDir: path.join(TMP, 'Drive Z') })).status, 200, 'a copy while the first is there is a library of its own');
});

test('a library is open in one place at a time', async (t) => {
  const first = newProject();
  const base = newProject();
  const file = path.join(own(base), lock.NAME);
  assert.ok(fs.existsSync(file));
  assert.ok(!fs.existsSync(path.join(own(first), lock.NAME)), 'given back when another library is opened');
  project.closeProject();
  assert.ok(!fs.existsSync(file));
  const put = (host, pid, age = 0) => { fs.writeFileSync(file, JSON.stringify({ host, pid, token: 'theirs' })); const at = Date.now() / 1000 - age; fs.utimesSync(file, at, at); };

  await open(first);
  put('OTHER-PC', 4);
  const r = await open(base);
  assert.deepStrictEqual([code(r), r.body.message.includes('OTHER-PC')], ['BUSY', true]);
  assert.strictEqual(project.getActive().baseDir, first, 'the library that was open stays open');
  assert.ok(fs.existsSync(path.join(own(first), lock.NAME)));
  for (const job of [again(base), api('POST', '/api/projects/restore', { baseDir: base, name: 'gallery-manual-20240101T000000000Z.db' })]) assert.ok((await job).status >= 400);
  put('OTHER-PC', 4, 300);
  assert.strictEqual((await open(base)).status, 200, 'it was switched off without a goodbye');
  project.closeProject();

  // Another program on this computer, still running and then ended.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => child.kill());
  put(os.hostname(), child.pid);
  assert.strictEqual(code(await open(base)), 'BUSY');
  await new Promise((done) => { child.once('exit', done); child.kill(); });
  assert.strictEqual((await open(base)).status, 200, 'after a crash it opens at once');

  // This computer slept, and another one took the library.
  put('OTHER-PC', 4);
  t.mock.method(console, 'warn', () => {});
  await lock._renew();
  for (let i = 0; i < 200 && project.getActive(); i++) await new Promise((done) => setTimeout(done, 10));
  assert.match((await api('GET', '/api/projects/connection')).body.closed, /was opened on OTHER-PC, so it was closed here/);
  assert.match((await api('GET', '/api/stats')).body.message, /OTHER-PC/);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).token, 'theirs');
  project.closeProject();
  assert.ok(fs.existsSync(file), 'the mark of the other one is left alone');
});

test('two real programs can’t have one library open together', async (t) => {
  const base = newProject();
  project.closeProject();
  const script = `const p = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'services', 'project'))}); p.openProject(${JSON.stringify(base)}); console.log('open'); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, SGT_CACHE_DIR: path.join(TMP, 'cache2') } });
  t.after(() => child.kill());
  await new Promise((done) => child.stdout.once('data', done));
  assert.strictEqual(code(await open(base)), 'BUSY');
  await new Promise((done) => { child.once('exit', done); child.kill(); });
  assert.strictEqual((await open(base)).status, 200);
});

test('a library that may not be written to says so and stays as it is', { skip: process.platform !== 'win32' }, async () => {
  const base = newProject();
  add({ at: '2024-05-01T10:00:00' });
  project.closeProject();
  const dir = own(base);
  const before = fs.readFileSync(path.join(dir, 'gallery.db'));
  const user = os.userInfo().username;
  assert.strictEqual(spawnSync('icacls', [dir, '/deny', `${user}:(OI)(CI)(W,D,DC)`]).status, 0);
  try {
    const r = await open(base);
    assert.deepStrictEqual([code(r), /read-only or access was denied/.test(r.body.message)], ['PERMISSION_DENIED', true]);
  } finally { spawnSync('icacls', [dir, '/remove:d', user]); }
  assert.deepStrictEqual(fs.readFileSync(path.join(dir, 'gallery.db')), before);
  assert.strictEqual((await open(base)).status, 200);
  assert.strictEqual(count(), 1);
});
