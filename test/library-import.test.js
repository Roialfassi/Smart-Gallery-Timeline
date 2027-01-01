'use strict';

const { TMP, photo, newProject, tag, manualTags, rows, byName } = require('../test-support/library');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const config = require('../src/config');
const importer = require('../src/services/importer');
const fsbrowse = require('../src/services/fsbrowse');
const { getDb } = require('../src/db/database');
const { scanDirectory } = require('../src/services/scanner');

let base;
let src;
let n = 0;
beforeEach(() => { base = newProject(); src = path.join(TMP, `card${++n}`, 'DCIM'); });
const at = (...p) => path.join(base, ...p);
const leftovers = () => fs.readdirSync(base, { recursive: true }).filter((f) => String(f).endsWith('.part'));
const patched = async (name, fn, body) => {
  const original = importer._io[name];
  importer._io[name] = fn;
  try { return await body(original); } finally { importer._io[name] = original; }
};

test('imports a folder, then recognises it the second time', async () => {
  await photo(path.join(src, 'a.jpg'));
  await photo(path.join(src, 'sub', 'b.jpg'));
  fs.copyFileSync(path.join(src, 'a.jpg'), path.join(src, 'same.jpg'));
  fs.writeFileSync(path.join(src, 'v.mov'), 'x');
  const taken = new Date('2019-03-04T05:06:07Z');
  fs.utimesSync(path.join(src, 'sub', 'b.jpg'), taken, taken);
  const events = [];
  let s = await importer.importFolders({ sources: [src], onProgress: (e) => events.push(e) });
  assert.deepStrictEqual([s.copied, s.added, s.skippedDuplicate, s.copyFailed, s.ignored], [2, 2, 1, 0, { '.mov': 1 }]);
  assert.deepStrictEqual(fs.statSync(at('DCIM', 'sub', 'b.jpg')).mtime, taken);
  assert.deepStrictEqual(events.filter((e) => e.phase === 'copy').at(-1), { phase: 'copy', copied: 2, attempted: 3, total: 3 });
  assert.deepStrictEqual(leftovers(), []);

  s = await importer.importFolders({ sources: [src] });
  assert.deepStrictEqual([s.copied, s.added, s.skippedDuplicate], [0, 0, 3]);
  assert.ok(!fs.existsSync(at('DCIM (1)')), 'no empty folder is left');
  s = await importer.importFolders({ sources: [src], allowDuplicates: true });
  assert.deepStrictEqual([s.copied, s.added], [3, 3]);
  s = await scanDirectory(base);
  assert.deepStrictEqual([s.added, s.updated, s.missing, s.skipped], [0, 0, 0, 5], 'the catalog already matches the disk');
});

test('importing a photo that went missing brings back its row and tags', async () => {
  await photo(path.join(src, 'a.jpg'));
  await photo(at('other.jpg'));
  await importer.importFolders({ sources: [src] });
  const { id } = byName('a.jpg');
  tag(id, 'mum');
  fs.unlinkSync(at('DCIM', 'a.jpg'));
  await scanDirectory(base);
  await importer.importFolders({ sources: [src] });
  assert.deepStrictEqual([byName('a.jpg').id, byName('a.jpg').status, manualTags(id)], [id, 'active', ['mum']]);
});

test('refuses to import the project into itself, however the path is written', async () => {
  await photo(at('in', 'a.jpg'));
  const link = path.join(TMP, `link${n}`);
  fs.symlinkSync(base, link, 'junction');
  for (const s of [base, at('in'), base + path.sep, link, ...(process.platform === 'win32' ? [base.toUpperCase()] : [])]) {
    await assert.rejects(importer.importFolders({ sources: [s] }), (e) => e.errorCode === 'VALIDATION_ERROR', s);
  }
  await assert.rejects(importer.importFiles({ files: [at('in', 'a.jpg')] }), (e) => e.errorCode === 'VALIDATION_ERROR');
  const twin = base + '-backup'; // a look-alike neighbour is fine
  await photo(path.join(twin, 'x.jpg'));
  assert.strictEqual((await importer.importFolders({ sources: [twin] })).copied, 1);
});

test('loose files go to a dated folder that gives no tags, and names never collide', async () => {
  const files = [await photo(path.join(src, '1', 'a.jpg')), await photo(path.join(src, '2', 'a.jpg'))];
  const s = await importer.importFiles({ files: [...files, path.join(src, 'typo.jpg'), path.join(src, 'x.txt')] });
  assert.deepStrictEqual([s.copied, s.unreachable, s.ignored], [2, [path.join(src, 'typo.jpg')], { '.txt': 1 }]);
  await importer.importFiles({ files: [await photo(path.join(src, '3', 'a.jpg'))] });
  const [folder, ...others] = fs.readdirSync(base).filter((f) => !f.startsWith('.'));
  assert.match(folder, /^Imported \d{4}-\d\d-\d\d$/);
  assert.strictEqual(others.length, 0);
  assert.deepStrictEqual(fs.readdirSync(at(folder)).sort(), ['a (1).jpg', 'a (2).jpg', 'a.jpg']);
  assert.strictEqual(getDb().prepare('SELECT COUNT(*) FROM photo_tags').pluck().get(), 0);
  await importer.importFiles({ files: [await photo(path.join(src, '4', 'b.jpg'))], subdir: '../../evil' });
  assert.ok(rows().every((r) => r.file_path.startsWith(base + path.sep)));
});

test('estimate and free-space check: refused before anything is copied, unless mostly known', async () => {
  for (let i = 0; i < 3; i++) await photo(path.join(src, `${i}.jpg`));
  fs.writeFileSync(path.join(src, 'v.mp4'), 'x');
  const e = await importer.estimate({ sources: [src] });
  assert.deepStrictEqual([e.photos, e.unsupported, e.enough, e.likelyDuplicates], [3, 1, true, 0]);
  assert.ok(e.bytes > 0 && e.freeBytes > 0);
  await patched('statfs', async () => ({ bavail: 10, bsize: 1024 }), async () => {
    assert.strictEqual((await importer.estimate({ sources: [src] })).enough, false);
    await assert.rejects(importer.importFolders({ sources: [src] }), (x) => x.errorCode === 'DISK_FULL');
  });
  assert.deepStrictEqual([rows().length, fs.existsSync(at('DCIM'))], [0, false]);
  await importer.importFolders({ sources: [src] });
  await patched('statfs', async () => ({ bavail: 10, bsize: 1024 }), async () => {
    assert.strictEqual((await importer.importFolders({ sources: [src] })).skippedDuplicate, 3);
  });
});

test('a disk that fills up stops the import and keeps what was copied', async () => {
  for (let i = 0; i < 30; i++) await photo(path.join(src, `${String(i).padStart(2, '0')}.jpg`));
  let writes = 0;
  await patched('writeFile', null, async (original) => {
    importer._io.writeFile = (...a) => (++writes > 6
      ? Promise.reject(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' })) : original(...a));
    await assert.rejects(importer.importFolders({ sources: [src] }), (e) => {
      assert.strictEqual(e.errorCode, 'DISK_FULL');
      assert.strictEqual(e.details.summary.copied, 6);
      return true;
    });
  });
  assert.ok(writes < 20, `stopped instead of trying every file (${writes})`);
  assert.strictEqual(rows("status = 'active'").length, 6);
  assert.deepStrictEqual(leftovers(), []);
  const s = await importer.importFolders({ sources: [src] });
  assert.deepStrictEqual([s.copied, s.skippedDuplicate, rows().length], [24, 6, 30]);
});

test('one unreadable file is counted and named; progress still reaches the end', async () => {
  await photo(path.join(src, 'a.jpg'));
  await photo(path.join(src, 'b.jpg'));
  const events = [];
  let first = true;
  await patched('writeFile', null, async (original) => {
    importer._io.writeFile = (...a) => {
      if (!first) return original(...a);
      first = false;
      return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
    };
    const s = await importer.importFolders({ sources: [src], onProgress: (e) => events.push(e) });
    assert.deepStrictEqual([s.copied, s.copyFailed, s.added, s.issues[0].stage], [1, 1, 1, 'copy']);
  });
  assert.strictEqual(events.filter((e) => e.phase === 'copy').at(-1).attempted, 2);
  await assert.rejects(importer.importFolders({ sources: [path.join(TMP, 'nope')] }), (e) => e.errorCode === 'PATH_NOT_FOUND');
});

test('cancelling an import keeps complete batches and is resumable', async () => {
  for (let i = 0; i < 12; i++) await photo(path.join(src, `${i}.jpg`));
  const original = config.scanning.SCAN_BATCH_FILES;
  config.scanning.SCAN_BATCH_FILES = 5;
  try {
    const stop = new AbortController();
    const s = await importer.importFolders({
      sources: [src], signal: stop.signal, onProgress: (e) => { if (e.phase === 'batch') stop.abort(); },
    });
    assert.deepStrictEqual([s.cancelled, s.copied, rows().length], [true, 5, 5]);
    const rest = await importer.importFolders({ sources: [src] });
    assert.deepStrictEqual([rest.copied, rest.skippedDuplicate], [7, 5]);
  } finally { config.scanning.SCAN_BATCH_FILES = original; }
});

test('photos copied but not indexed before a crash are not copied again', async () => {
  await photo(path.join(src, 'a.jpg'));
  await photo(path.join(src, 'b.jpg'));
  fs.mkdirSync(at('DCIM'));
  fs.copyFileSync(path.join(src, 'a.jpg'), at('DCIM', 'a.jpg'));
  getDb().exec("INSERT INTO meta VALUES ('import_unfinished', '1')");
  const s = await importer.importFolders({ sources: [src] });
  assert.deepStrictEqual([s.copied, s.skippedDuplicate, rows().length], [1, 1, 2]);
});

test('partial copies are ignored by scans; only old ones of ours are removed', async () => {
  const ours = at('x.jpg.sgt-0a1b2c3d.part');
  const theirs = at('movie.jpg.part');
  fs.writeFileSync(ours, 'x');
  fs.writeFileSync(theirs, 'x');
  await scanDirectory(base);
  assert.ok(fs.existsSync(ours), 'may still be in use');
  const { now } = Date;
  Date.now = () => now() + 3600e3;
  try { await scanDirectory(base); } finally { Date.now = now; }
  assert.deepStrictEqual([fs.existsSync(ours), fs.existsSync(theirs), rows().length], [false, true, 0]);
});

test('folder browser: risky locations are flagged, photos are counted within limits', async () => {
  const codes = (p) => fsbrowse.locationWarnings(p).map((w) => w.code);
  const os = require('os');
  assert.deepStrictEqual(codes(path.parse(base).root), ['DRIVE_ROOT']);
  assert.deepStrictEqual(codes(os.homedir()), ['HOME_FOLDER']);
  assert.deepStrictEqual(codes(path.join(os.homedir(), 'Pictures')), []);
  if (process.platform === 'win32') assert.deepStrictEqual(codes(process.env.SystemRoot), ['SYSTEM_FOLDER']);
  assert.deepStrictEqual(codes(at('sub')), ['INSIDE_PROJECT']);
  assert.ok(fsbrowse.list(path.dirname(base)).warnings.some((w) => w.code === 'CONTAINS_PROJECT'));

  for (let i = 0; i < 4; i++) await photo(at('p', `${i}.jpg`));
  assert.deepStrictEqual(await fsbrowse.countImages(base), { count: 4, capped: false, timedOut: false });
  assert.deepStrictEqual(await fsbrowse.countImages(base, { limit: 3 }), { count: 3, capped: true, timedOut: false });
  assert.strictEqual((await fsbrowse.countImages(base, { timeMs: 0 })).timedOut, true);
});

test('a temp folder that Windows gives under another name is still no system folder', () => {
  const os = require('os');
  const temp = os.tmpdir();
  const other = path.join(TMP, 'temp by another name');
  fs.symlinkSync(fs.realpathSync.native(temp), other, 'junction');
  const before = [process.env.TEMP, process.env.TMPDIR];
  const local = process.env.LOCALAPPDATA;
  try {
    process.env.TEMP = other;
    process.env.TMPDIR = other;
    process.env.LOCALAPPDATA = path.dirname(fs.realpathSync.native(temp));
    for (const dir of [base, path.join(fs.realpathSync.native(temp), 'not there yet')]) {
      assert.ok(!fsbrowse.locationWarnings(dir).some((w) => w.code === 'SYSTEM_FOLDER'), dir);
    }
  } finally {
    for (const [k, v] of [['TEMP', before[0]], ['TMPDIR', before[1]], ['LOCALAPPDATA', local]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.unlinkSync(other);
  }
});
