'use strict';

const { TMP, photo, orientation, newProject, tag, manualTags, rows, byName } = require('../test-support/library');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawnSync } = require('child_process');
const project = require('../src/services/project');
const config = require('../src/config');
const keywords = require('../src/services/keywords');
const { getDb } = require('../src/db/database');
const { findDuplicateGroups } = require('../src/db/duplicates');
const { scanDirectory } = require('../src/services/scanner');

let base;
beforeEach(() => { base = newProject(); });
const at = (...p) => path.join(base, ...p);
const active = () => rows("status = 'active'").map((r) => r.file_name).sort();

/** Make fs calls on matching paths fail, as an unreadable folder or flaky share would. */
async function failing(method, matches, code, body) {
  const original = fsp[method];
  fsp[method] = (p, ...rest) => (matches(String(p))
    ? Promise.reject(Object.assign(new Error(`${code}: simulated`), { code })) : original.call(fsp, p, ...rest));
  try { return await body(); } finally { fsp[method] = original; }
}

test('first scan, unchanged rescan, edit, delete and restore', async () => {
  await photo(at('Paris', 'a.jpg'));
  await photo(at('Paris', 'b.jpg'));
  fs.writeFileSync(at('clip.mp4'), 'x');
  let s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.failed, s.ignored], [2, 0, { '.mp4': 1 }]);
  const a = byName('a.jpg');
  assert.ok(a.added_at && a.date_local && a.tz_source);
  tag(a.id, 'mum');
  getDb().prepare('UPDATE photos SET favorite = 1, hidden = 1 WHERE id = ?').run(a.id);

  s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.updated, s.skipped], [0, 0, 2]);

  await photo(at('Paris', 'a.jpg')); // edited: other pixels
  s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.updated], [0, 1]);
  const edited = byName('a.jpg');
  assert.notStrictEqual(edited.content_hash, a.content_hash);
  assert.deepStrictEqual([edited.id, edited.favorite, edited.hidden, edited.added_at], [a.id, 1, 1, a.added_at]);
  assert.deepStrictEqual(manualTags(a.id), ['mum']);

  fs.renameSync(at('Paris', 'a.jpg'), path.join(TMP, 'kept.jpg'));
  s = await scanDirectory(base);
  assert.strictEqual(s.missing, 1);
  fs.renameSync(path.join(TMP, 'kept.jpg'), at('Paris', 'a.jpg'));
  await scanDirectory(base);
  assert.strictEqual(byName('a.jpg').status, 'active');
  assert.deepStrictEqual(manualTags(a.id), ['mum']);
});

test('an unreadable folder and a failing stat never hide photos', async () => {
  await photo(at('ok', 'a.jpg'));
  await photo(at('locked', 'b.jpg'));
  await photo(at('locked2', 'c.jpg')); // look-alike neighbour that really loses its photo
  await photo(at('ok', 'd.jpg'));
  await scanDirectory(base);
  fs.unlinkSync(at('locked2', 'c.jpg'));
  const s = await failing('readdir', (p) => p === at('locked'), 'EPERM', () =>
    failing('stat', (p) => p === at('ok', 'd.jpg'), 'EIO', () => scanDirectory(base)));
  assert.deepStrictEqual(active(), ['a.jpg', 'b.jpg', 'd.jpg']);
  assert.strictEqual(s.missing, 1);
  assert.deepStrictEqual(s.unreachable.sort(), [at('locked'), at('ok', 'd.jpg')]);
  assert.strictEqual(s.issues.length, 2);
});

test('a disconnected drive or empty mount hides nothing', async () => {
  await photo(at('a.jpg'));
  await photo(at('t', 'b.jpg'));
  await scanDirectory(base);
  let s = await failing('readdir', (p) => p === base, 'ENOENT', () => scanDirectory(base));
  assert.deepStrictEqual([s.missing, s.unreachable], [0, [base]]);

  fs.renameSync(at('a.jpg'), path.join(TMP, 'a-away.jpg'));
  fs.renameSync(at('t'), path.join(TMP, 't-away'));
  s = await scanDirectory(base);
  assert.deepStrictEqual([s.missing, s.heldBack, s.unreachable], [0, 2, [base]]);
  assert.deepStrictEqual(active(), ['a.jpg', 'b.jpg']);
  s = await scanDirectory(base, { confirmMissing: true });
  assert.strictEqual(s.missing, 2, 'the user can confirm they are gone');
});

test('implausibly many missing photos, or a folder that is suddenly empty, are held back', async () => {
  for (let i = 0; i < 60; i++) await photo(at(i < 48 ? 'x' : 'nas', `${i}.jpg`), { width: 30, height: 30 });
  await scanDirectory(base);
  for (let i = 48; i < 60; i++) fs.unlinkSync(at('nas', `${i}.jpg`));
  let s = await scanDirectory(base);
  assert.deepStrictEqual([s.missing, s.heldBack, s.unreachable], [0, 12, [at('nas')]]);
  fs.rmSync(at('nas'), { recursive: true });
  for (let i = 0; i < 45; i++) fs.unlinkSync(at('x', `${i}.jpg`));
  s = await scanDirectory(base);
  assert.deepStrictEqual([s.missing, s.heldBack], [0, 57]);
  assert.strictEqual(active().length, 60);
});

test('a drive that disappears while photos are being read stops the scan without loss', async () => {
  await photo(at('a.jpg'));
  await scanDirectory(base);
  await photo(at('b.jpg'));
  let pulled = false;
  const s = await failing('readFile', () => (pulled = true), 'EIO', () =>
    failing('readdir', () => pulled, 'ENOENT', () => scanDirectory(base)));
  assert.deepStrictEqual([s.failed, s.missing, s.unreachable], [1, 0, [base]]);
  assert.deepStrictEqual(active(), ['a.jpg']);
});

test('move and rename keep the row, and take fresh metadata', async () => {
  await photo(at('a.jpg'), { seed: 901, exif: orientation(1) });
  await scanDirectory(base);
  const { id } = byName('a.jpg');
  tag(id, 'mum');
  fs.unlinkSync(at('a.jpg'));
  await photo(at('New York', 'renamed.jpg'), { seed: 901, exif: { ...orientation(6), Exif: { 36867: '2020:02:03 04:05:06' } } });
  const s = await scanDirectory(base);
  assert.deepStrictEqual([s.moved, s.added, s.missing], [1, 0, 0]);
  const row = byName('renamed.jpg');
  assert.deepStrictEqual([row.id, row.folder_name, row.date_local, row.orientation, row.width, row.height],
    [id, 'New York', '2020-02-03T04:05:06', 6, 40, 60]);
  assert.deepStrictEqual(manualTags(id), ['mum']);
});

test('swapped and shifted file names: tags follow the picture, whatever the batch size', async () => {
  const original = config.scanning.SCAN_BATCH_FILES;
  try {
    for (const size of [1, 200]) {
      config.scanning.SCAN_BATCH_FILES = size;
      base = newProject();
      // Different sizes, so that every renamed file is noticed.
      for (const n of [1, 2, 3, 4, 5, 6]) await photo(at(`${n}.jpg`), { width: 60 + n * 20 });
      await scanDirectory(base);
      for (const r of rows()) tag(r.id, 'was-' + r.file_name[0]);
      const move = (from, to) => fs.renameSync(at(from), at(to));
      move('1.jpg', 'x'); move('2.jpg', '1.jpg'); move('x', '2.jpg'); // swap 1 and 2
      fs.unlinkSync(at('3.jpg')); move('4.jpg', '3.jpg'); move('5.jpg', '4.jpg'); // 3 deleted, 4 and 5 shift down
      const s = await scanDirectory(base);
      const now = Object.fromEntries(rows("status = 'active'").map((r) => [r.file_name, manualTags(r.id)[0]]));
      assert.deepStrictEqual(now, { '1.jpg': 'was-2', '2.jpg': 'was-1', '3.jpg': 'was-4', '4.jpg': 'was-5', '6.jpg': 'was-6' });
      assert.deepStrictEqual([s.moved, s.added, s.missing], [4, 0, 1]);
      assert.deepStrictEqual(manualTags(rows("status = 'missing'")[0].id), ['was-3'], 'the deleted photo keeps its tags too');
    }
  } finally { config.scanning.SCAN_BATCH_FILES = original; }
});

test('renaming only the case is not a new photo', { skip: process.platform !== 'win32' }, async () => {
  await photo(at('trip', 'a.jpg'));
  await scanDirectory(base);
  const { id } = byName('a.jpg');
  fs.renameSync(at('trip', 'a.jpg'), at('trip', 'A.JPG'));
  const s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.missing, rows().length], [0, 0, 1]);
  assert.strictEqual(byName('A.JPG').id, id);
});

test('cancel keeps committed batches; the next scan does only the rest', async () => {
  for (let i = 0; i < 12; i++) await photo(at(`${String(i).padStart(2, '0')}.jpg`));
  const original = config.scanning.SCAN_BATCH_FILES;
  config.scanning.SCAN_BATCH_FILES = 5;
  try {
    const stop = new AbortController();
    const events = [];
    const s = await scanDirectory(base, {
      signal: stop.signal, onProgress: (e) => { events.push(e); if (e.phase === 'batch') stop.abort(); },
    });
    assert.deepStrictEqual([s.cancelled, s.added], [true, 5]);
    assert.deepStrictEqual(active(), ['00.jpg', '01.jpg', '02.jpg', '03.jpg', '04.jpg'], 'an unbroken range');
    const ingest = events.find((e) => e.phase === 'ingest');
    assert.deepStrictEqual([ingest.total, ingest.unchanged], [12, 0]);
    assert.ok(events.some((e) => e.phase === 'discovery' && e.found === 12));
    const rest = await scanDirectory(base);
    assert.deepStrictEqual([rest.cancelled, rest.added, rest.skipped], [false, 7, 5]);
  } finally { config.scanning.SCAN_BATCH_FILES = original; }
});

test('a crash between batches: the next open and scan complete the work, including folder tags', async () => {
  for (let i = 0; i < 9; i++) await photo(at('Lisbon', `${i}.jpg`));
  project.closeProject();
  const script = `
    require('./src/config').scanning.SCAN_BATCH_FILES = 4;
    require('./src/services/project').openProject(process.argv[1]);
    require('./src/services/scanner').scanDirectory(process.argv[1], {
      onProgress: (e) => { if (e.phase === 'batch') process.kill(process.pid, 'SIGKILL'); } });`;
  const child = spawnSync(process.execPath, ['-e', script, base],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, SGT_CACHE_DIR: path.join(TMP, 'cache-child') } });
  assert.notStrictEqual(child.status, 0);
  project.openProject(base);
  assert.strictEqual(rows().length, 4, 'the committed batch survived');
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photo_tags').pluck().get(), 4, 'its folder tags are caught up');
  assert.strictEqual(getDb().prepare('SELECT status FROM directories').pluck().get(), 'idle');
  const s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.skipped], [5, 4]);
});

test('nothing is rebuilt when nothing changed', async () => {
  await photo(at('a.jpg'));
  await scanDirectory(base);
  const events = [];
  await scanDirectory(base, { onProgress: (e) => events.push(e.phase) });
  assert.ok(!events.includes('rollups'));

  await photo(at('Oslo', 'b.jpg'));
  const { regenerateFolderTags } = keywords;
  let scope;
  keywords.regenerateFolderTags = (opts) => { scope = opts; return regenerateFolderTags(opts); };
  try { await scanDirectory(base); } finally { keywords.regenerateFolderTags = regenerateFolderTags; }
  assert.deepStrictEqual(scope, { photoIds: [byName('b.jpg').id] }, 'and only the new photo needs folder tags');
});

test('a broken image is indexed, counted and reported, not retried', async () => {
  fs.writeFileSync(at('broken.jpg'), 'not a jpeg');
  let s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.thumbnailFailed, s.issues[0].stage], [1, 1, 'thumbnail']);
  s = await scanDirectory(base);
  assert.deepStrictEqual([s.thumbnailFailed, s.repaired], [0, 0]);
});

test('duplicate groups are paged and nothing is changed', async () => {
  for (const seed of [801, 802, 803]) for (const d of ['x', 'y']) await photo(at(d, `${seed}.jpg`), { seed });
  await photo(at('single.jpg'));
  await scanDirectory(base);
  const first = findDuplicateGroups({ limit: 2 });
  const second = findDuplicateGroups({ limit: 2, cursor: first.nextCursor });
  assert.deepStrictEqual([first.groups.length, second.groups.length, second.nextCursor], [2, 1, null]);
  const all = [...first.groups, ...second.groups];
  assert.strictEqual(new Set(all.map((g) => g.hash)).size, 3);
  assert.ok(all.every((g) => g.count === 2 && g.reclaimableBytes === g.photos[0].file_size));
  assert.strictEqual(active().length, 7);
});
