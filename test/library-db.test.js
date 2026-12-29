'use strict';

const { TMP, photo, newProject, tag, manualTags, rows, byName } = require('../test-support/library');
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const project = require('../src/services/project');
const geocode = require('../src/services/geocode');
const { getDb, latestVersion } = require('../src/db/database');
const { MIGRATIONS } = require('../src/db/migrations');
const { scanDirectory } = require('../src/services/scanner');
const { below, samePath } = require('../src/db/paths');

const OLD_SCHEMA = fs.readFileSync(path.join(__dirname, 'fixtures', 'schema-first-release.sql'), 'utf8');
const dbFile = (base) => path.join(base, '.smartgallery', 'gallery.db');
const backups = (base) => {
  const dir = path.join(base, '.smartgallery', 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => path.join(dir, n)) : [];
};

/** A project as the first release would have left it. `photos` rows override the defaults. */
function oldCatalog(name, photos, { dirs } = {}) {
  const base = path.join(TMP, name);
  fs.mkdirSync(path.dirname(dbFile(base)), { recursive: true });
  const db = new Database(dbFile(base));
  db.pragma('journal_mode = WAL');
  db.exec(OLD_SCHEMA);
  (dirs || [base]).forEach((d, i) => db.prepare('INSERT INTO directories (id, path) VALUES (?, ?)').run(i + 1, d));
  const insert = db.prepare(`INSERT INTO photos (id, directory_id, file_path, file_name, folder_name, file_size, mtime,
    content_hash, format, date_taken, tz_offset, orientation, width, height) VALUES (@id, @directory_id, @file_path,
    @file_name, 'x', @file_size, @mtime, @content_hash, @format, @date_taken, @tz_offset, @orientation, 400, 300)`);
  db.transaction(() => photos.forEach((p, i) => insert.run({
    id: i + 1, directory_id: 1, file_path: path.join(base, `${i}.jpg`), file_name: `${i}.jpg`, file_size: 10, mtime: 1,
    content_hash: `h${i}`, format: 'jpg', date_taken: '2024-05-04T00:30:00.000Z', tz_offset: '+09:00', orientation: 1, ...p,
  })))();
  return { base, db };
}

test('an old catalog is migrated with its data, after a backup that includes the WAL', () => {
  const { base, db } = oldCatalog('old', [
    { orientation: 6 }, { format: 'heic', orientation: 6 }, { tz_offset: '-07:00' }, { tz_offset: null }, { date_taken: null },
  ]);
  db.exec(`INSERT INTO tags VALUES (1, 'family', 'manual'), (2, 'paris', 'automatic');
    INSERT INTO photo_tags VALUES (1, 1), (1, 2);
    INSERT INTO thumbnail_cache VALUES (1, 'MICRO', 'x', '2024-06-01T00:00:00.000Z', '2024-06-01T00:00:00.000Z')`);
  assert.ok(fs.statSync(dbFile(base) + '-wal').size > 0, 'data still sits in the WAL');

  project.openProject(base); // the old connection is still open, as after a crash
  const got = rows();
  assert.deepStrictEqual(got.slice(0, 4).map((r) => r.date_local),
    ['2024-05-04T09:30:00', '2024-05-04T09:30:00', '2024-05-03T17:30:00', '2024-05-04T00:30:00']);
  assert.ok(got[4].date_taken && got[4].date_local, 'an undated photo gets a fallback date');
  assert.deepStrictEqual([got[0].width, got[0].height], [300, 400], 'rotated dimensions are corrected');
  assert.deepStrictEqual([got[1].width, got[1].height], [400, 300], 'HEIC was right already');
  assert.strictEqual(got[0].added_at, '2024-06-01T00:00:00.000Z');
  assert.deepStrictEqual([got[0].favorite, got[0].hidden], [0, 0]);
  assert.deepStrictEqual(manualTags(1), ['family']);
  assert.strictEqual(getDb().pragma('user_version', { simple: true }), latestVersion());
  db.close();

  const [file, ...more] = backups(base);
  assert.strictEqual(more.length, 0);
  assert.match(path.basename(file), /^gallery-v0-.*\.db$/);
  const copy = new Database(file, { readonly: true });
  assert.strictEqual(copy.prepare('SELECT COUNT(*) FROM photos').pluck().get(), 5);
  assert.strictEqual(copy.prepare('SELECT COUNT(*) FROM photo_tags').pluck().get(), 2);
  assert.ok(!copy.prepare('PRAGMA table_info(photos)').all().some((c) => c.name === 'date_local'));
  copy.close();

  project.openProject(base);
  assert.strictEqual(backups(base).length, 1, 'an up-to-date catalog is not backed up again');
});

test('event names, corrections, albums and favorites from version 2 survive the step to 3', () => {
  const { base, db } = oldCatalog('version-2', [{}, {}, {}]);
  for (const step of MIGRATIONS.slice(0, 2)) { step.up(db); db.pragma(`user_version = ${step.version}`); }
  db.exec(`INSERT INTO event_edits (photo_id, kind) VALUES (2, 'split'), (3, 'merge');
    INSERT INTO event_meta (photo_id, title, cover_photo_id) VALUES (1, 'Blossom season', 2);
    UPDATE photos SET favorite = 1 WHERE id = 3`);
  db.close();

  project.openProject(base);
  const now = getDb();
  assert.strictEqual(now.pragma('user_version', { simple: true }), latestVersion());
  assert.deepStrictEqual(now.prepare('SELECT photo_id, kind FROM event_edits ORDER BY photo_id').all(),
    [{ photo_id: 2, kind: 'split' }, { photo_id: 3, kind: 'merge' }]);
  assert.deepStrictEqual(now.prepare('SELECT photo_id, title, cover_photo_id FROM event_meta').all(),
    [{ photo_id: 1, title: 'Blossom season', cover_photo_id: 2 }]);
  assert.deepStrictEqual(rows().map((r) => r.favorite), [0, 0, 1]);
  assert.ok(backups(base).some((f) => path.basename(f).startsWith('gallery-v2-')));
  assert.deepStrictEqual(now.pragma('foreign_key_check'), []);
});

test('a failure in the middle of a migration changes nothing, and the next open recovers', () => {
  const { base, db } = oldCatalog('interrupted', [{}, {}]);
  db.close();
  const before = newProject('stays-open');
  const step = MIGRATIONS[1];
  const { up } = step;
  step.up = (conn) => { up(conn); throw new Error('power cut'); };
  try {
    assert.throws(() => project.openProject(base), (e) => e.errorCode === 'CATALOG_UNREADABLE');
  } finally { step.up = up; }
  assert.strictEqual(project.getActive().baseDir, before, 'the previous project stays open');

  const raw = new Database(dbFile(base));
  assert.strictEqual(raw.pragma('user_version', { simple: true }), 1, 'stops at the last complete step');
  assert.ok(!raw.prepare('PRAGMA table_info(photos)').all().some((c) => c.name === 'favorite'));
  raw.close();
  fs.writeFileSync(path.join(base, '.smartgallery', 'backups', 'gallery-v0-x.db.partial'), 'half a backup');

  project.openProject(base);
  assert.strictEqual(rows().length, 2);
  assert.ok(!backups(base).some((f) => f.endsWith('.partial')));
});

test('a catalog from a newer app is refused and left byte for byte as it was', () => {
  const { base, db } = oldCatalog('newer', [{}]);
  db.pragma('journal_mode = DELETE');
  db.pragma('user_version = 999');
  db.close();
  const bytes = fs.readFileSync(dbFile(base));
  assert.throws(() => project.openProject(base), (e) => e.errorCode === 'CATALOG_TOO_NEW');
  assert.ok(bytes.equals(fs.readFileSync(dbFile(base))));
  assert.strictEqual(backups(base).length, 0);
});

test('100,000 photos migrate quickly', () => {
  const { base, db } = oldCatalog('big', Array.from({ length: 100000 }, () => ({})));
  db.close();
  const t = process.hrtime.bigint();
  project.openProject(base);
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  console.log(`# migrate + backup + open, 100k photos: ${Math.round(ms)} ms`);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photos WHERE date_local IS NULL').pluck().get(), 0);
  assert.ok(ms < 30000);
});

test('opening garbage reports a friendly code and leaves the state clean', () => {
  const bad = path.join(TMP, 'garbage');
  fs.mkdirSync(path.join(bad, '.smartgallery'), { recursive: true });
  fs.writeFileSync(dbFile(bad), 'this is not a database, not even close to one'.repeat(50));
  project.closeProject();
  assert.throws(() => project.openProject(bad), (e) => e.errorCode === 'CATALOG_UNREADABLE');
  assert.strictEqual(project.getActive(), null, 'no half-open project');

  const good = newProject();
  assert.throws(() => project.openProject(bad));
  assert.strictEqual(project.getActive().baseDir, good);
  assert.strictEqual(getDb().prepare('SELECT 1').pluck().get(), 1, 'and it still works');
  assert.throws(() => project.createProject({ baseDir: good }), (e) => e.errorCode === 'ALREADY_A_PROJECT');
  assert.throws(() => project.createProject({}), (e) => e.errorCode === 'VALIDATION_ERROR');
});

test('a project keeps its id; a damaged manifest is rebuilt from the catalog', () => {
  const base = newProject('Named');
  const { id } = project.getActive();
  assert.match(id, /^[0-9a-f-]{36}$/);
  fs.writeFileSync(project.manifestPath(base), '{"name": "Na');
  assert.deepStrictEqual(project.openProject(base), { id, baseDir: base, name: 'Named' });
});

test('path comparison: look-alikes, wildcards, separators and case', () => {
  assert.strictEqual(below('/a/Photos')('/a/Photos2/x.jpg'), null);
  assert.strictEqual(below('/a/100%_x')('/a/100abcx/y.jpg'), null);
  assert.deepStrictEqual(below('C:\\Photos')('C:\\Photos\\a\\b.jpg'), ['a', 'b.jpg']);
  assert.deepStrictEqual(below('C:\\Photos\\')('c:/PHOTOS/a.jpg'), ['a.jpg']);
  assert.deepStrictEqual(below('E:\\')('E:\\a.jpg'), ['a.jpg']);
  assert.ok(samePath('C:\\Photos', 'c:/photos/'));
  assert.ok(!samePath('C:\\Photos', 'D:\\Photos'));
});

async function taggedProject(name) {
  const base = newProject(name);
  await photo(path.join(base, 'top.jpg'));
  await photo(path.join(base, 'Trip', 'a.jpg'));
  await scanDirectory(base);
  const { id } = byName('a.jpg');
  tag(id, 'mum');
  getDb().prepare('UPDATE photos SET favorite = 1 WHERE id = ?').run(id);
  return { base, id };
}

for (const [how, oldName, newName] of [
  ['moved', '100%_real', '100%_real2'], // look-alike prefix and SQL wildcards
  ['copied', 'copy-src', 'copy-dst'],
  ['moved into a deeper folder', 'deep', path.join('deeper', 'deep')],
]) {
  test(`a project that was ${how} keeps ids, tags and favourites, and a rescan adds nothing`, async () => {
    const { base, id } = await taggedProject(oldName);
    const ids = rows().map((r) => r.id);
    const target = path.join(TMP, newName);
    project.closeProject();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (how === 'copied') fs.cpSync(base, target, { recursive: true, preserveTimestamps: true });
    else fs.renameSync(base, target);

    project.openProject(target);
    const s = await scanDirectory(target);
    assert.deepStrictEqual([s.added, s.updated, s.missing, s.skipped], [0, 0, 0, 2]);
    assert.deepStrictEqual(rows().map((r) => r.id), ids);
    assert.ok(rows().every((r) => r.file_path.startsWith(target + path.sep) && r.status === 'active'));
    assert.strictEqual(byName('top.jpg').folder_name, path.basename(target));
    assert.deepStrictEqual(manualTags(id), ['mum']);
    assert.strictEqual(byName('a.jpg').favorite, 1);
  });
}

test('a new spelling of the same folder does not index it twice', { skip: process.platform !== 'win32' }, async () => {
  const { base, id } = await taggedProject('Spelled');
  const other = base.toUpperCase().replace(/\\/g, '/');
  project.closeProject();
  project.openProject(other);
  for (const p of [other, base, base.toLowerCase()]) {
    const s = await scanDirectory(p);
    assert.deepStrictEqual([s.added, s.missing, s.skipped], [0, 0, 2]);
  }
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM directories').pluck().get(), 1);
  assert.deepStrictEqual(manualTags(id), ['mum']);
});

test('ghosts left by the old move bug are merged when proven identical, else kept as missing', async () => {
  const gone = path.join(TMP, 'before-move');
  const base = path.join(TMP, 'after-move');
  const files = ['a.jpg', 'b.jpg', 'c.jpg'];
  const stats = [];
  for (const f of files) { await photo(path.join(base, 's', f)); stats.push(fs.statSync(path.join(base, 's', f))); }
  const row = (dir, n, hash, directory_id) => ({
    directory_id, file_path: path.join(dir, 's', files[n]), file_name: files[n], file_size: stats[n].size,
    mtime: Math.floor(stats[n].mtimeMs), content_hash: hash,
  });
  // 1-3: rows from before the move. 4-5: the same files indexed again afterwards.
  const { db } = oldCatalog('after-move', [
    row(gone, 0, 'A', 1), row(gone, 1, 'B-old', 1), row(gone, 2, 'C', 1), row(base, 0, 'A', 2), row(base, 1, 'B-new', 2),
  ], { dirs: [gone, base] });
  db.exec(`INSERT INTO tags VALUES (1, 'mum', 'manual'), (2, 'late', 'manual');
           INSERT INTO photo_tags VALUES (1, 1), (4, 2), (2, 1)`);
  db.close();

  project.openProject(base);
  const got = Object.fromEntries(rows().map((r) => [r.id, r]));
  assert.deepStrictEqual(Object.keys(got), ['1', '2', '3', '5'], 'only the proven pair was merged');
  assert.strictEqual(got[1].file_path, path.join(base, 's', 'a.jpg'));
  assert.deepStrictEqual(manualTags(1), ['late', 'mum'], 'tags of both are kept');
  assert.strictEqual(got[2].status, 'missing', 'different content is not merged');
  assert.deepStrictEqual(manualTags(2), ['mum']);
  assert.strictEqual(got[3].file_path, path.join(base, 's', 'c.jpg'), 'a photo without a twin just moves');
  assert.deepStrictEqual(getDb().prepare('SELECT path FROM directories').pluck().all(), [base]);
});

test('an unrelated folder in an old catalog is not taken for an earlier location', async () => {
  const other = path.join(TMP, 'unrelated');
  await photo(path.join(other, 'z.jpg'));
  const { base, db } = oldCatalog('own', [{ file_path: path.join(other, 'z.jpg'), file_name: 'z.jpg' }], { dirs: [other] });
  db.close();
  project.openProject(base);
  assert.strictEqual(rows()[0].file_path, path.join(other, 'z.jpg'));
});

test('recent projects: unavailable ones stay listed, checks never block, removal is explicit', async () => {
  const gone = newProject('gone');
  const here = newProject('here');
  fs.renameSync(gone, gone + '-moved');
  const find = (list, p) => list.find((e) => e.baseDir === p);
  let list = await project.listRecentChecked();
  assert.deepStrictEqual([find(list, gone).available, find(list, here).available], [false, true]);
  assert.strictEqual(find(project.listRecent(), gone).available, false);

  project._setAccessForTests(() => new Promise(() => {})); // a network share that never answers
  try {
    let t = Date.now();
    assert.ok(find(project.listRecent(), here));
    assert.ok(Date.now() - t < 100);
    t = Date.now();
    list = await project.listRecentChecked({ timeoutMs: 100 });
    assert.ok(Date.now() - t < 1000);
    assert.strictEqual(find(list, here).available, false);
  } finally { project._setAccessForTests(null); }

  assert.strictEqual(project.removeRecent(gone), true);
  assert.strictEqual(project.removeRecent(gone), false);
  assert.ok(!find(project.listRecent(), gone) && find(project.listRecent(), here));
});

test('a process killed inside a migration leaves the old version intact', () => {
  const { base, db } = oldCatalog('killed', [{}, {}, {}]);
  db.close();
  const script = `
    const { MIGRATIONS } = require('./src/db/migrations');
    const { up } = MIGRATIONS[1];
    MIGRATIONS[1].up = (conn) => { up(conn); process.kill(process.pid, 'SIGKILL'); };
    require('./src/services/project').openProject(process.argv[1]);`;
  const child = spawnSync(process.execPath, ['-e', script, base], { cwd: path.join(__dirname, '..') });
  assert.notStrictEqual(child.status, 0);
  const raw = new Database(dbFile(base));
  assert.strictEqual(raw.pragma('user_version', { simple: true }), 1);
  raw.close();
  project.openProject(base);
  assert.strictEqual(rows().filter((r) => r.date_local).length, 3);
});

test('opening replaces bogus 1899 dates and keeps genuine old ones', () => {
  const { base, db } = oldCatalog('bogus', [
    { date_taken: '1899-11-29T22:00:00.000Z', tz_offset: '+02:00', file_name: 'IMG_20200102_030405.jpg' },
    { date_taken: '1899-12-31T23:00:00.000Z', tz_offset: '+02:00' }, // 1 January 1900, local time
    { date_taken: '1925-06-01T10:00:00.000Z', tz_offset: '+02:00' },
  ]);
  db.close();
  project.openProject(base);
  assert.deepStrictEqual(rows().map((r) => r.date_local),
    ['2020-01-02T03:04:05', '1900-01-01T01:00:00', '1925-06-01T12:00:00']);
  assert.strictEqual(rows()[0].date_source, 'filename');
});

test('countries are refreshed on open, and a failure there does not stop it', () => {
  const { base, db } = oldCatalog('countries', [{}]);
  db.exec("UPDATE photos SET latitude = 48.8584, longitude = 2.2945, country_code = 'DE'");
  db.close();
  const { regeocodeAll } = geocode;
  const { warn } = console;
  geocode.regeocodeAll = () => { throw new Error('damaged dataset'); };
  console.warn = () => {};
  try { project.openProject(base); } finally { geocode.regeocodeAll = regeocodeAll; console.warn = warn; }
  assert.strictEqual(rows()[0].country_code, 'DE');

  project.openProject(base);
  assert.strictEqual(rows()[0].country_code, 'FR');
  const rollup = getDb().prepare("SELECT countries_list FROM timeline_rollups WHERE period_type = 'year'").get();
  assert.strictEqual(rollup.countries_list, '["FR"]', 'rollups follow');
});

test('moving a project into itself does not mix up photos whose new and old paths coincide', async () => {
  const base = newProject('n');
  await photo(path.join(base, 'A.jpg'));
  await photo(path.join(base, 'n', 'A.jpg'));
  await scanDirectory(base);
  const hashes = rows().map((r) => [r.id, r.content_hash]);
  project.closeProject();
  const aside = path.join(TMP, 'aside');
  fs.renameSync(base, aside);
  fs.mkdirSync(base);
  fs.renameSync(aside, path.join(base, 'n'));
  project.openProject(path.join(base, 'n'));
  assert.ok(rows().every((r) => r.status === 'active'));
  assert.deepStrictEqual(rows().map((r) => [r.id, r.content_hash]), hashes);
  const s = await scanDirectory(path.join(base, 'n'));
  assert.deepStrictEqual([s.added, s.updated, s.moved, s.missing], [0, 0, 0, 0]);
});
