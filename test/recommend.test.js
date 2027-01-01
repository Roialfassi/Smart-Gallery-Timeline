'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-recommend-'));
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const runtimePaths = require('../src/runtime-paths');
const { getDb, closeDb, openCatalog } = require('../src/db/database');
const { recommend } = require('../src/services/recommend');

const ROOT = path.join(TMP, 'photos');
let db;

before(() => {
  runtimePaths.setActive({ baseDir: TMP, sgDir: path.join(TMP, '.smartgallery'), name: 'R' }); openCatalog(path.join(runtimePaths.paths().cacheDir, 'gallery.db'), { create: true }).close();
  db = getDb();
  db.prepare('INSERT INTO directories (id, path) VALUES (1, ?)').run(ROOT);
});
beforeEach(() => { db.exec('DELETE FROM photos; DELETE FROM tags;'); });
after(() => { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); });

const HOUR = 3600e3;
const at = (h) => new Date(Date.UTC(2024, 4, 1, 12) + h * HOUR).toISOString();
let seq = 0;
function photo(dir, { h, lat, lon, tags = [], auto = [], status = 'active' } = {}) {
  const file = `${++seq}.jpg`;
  const id = db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, date_taken, latitude, longitude, status)
    VALUES (1, ?, ?, ?, 1, 1, ?, ?, ?, ?)`).run(path.join(ROOT, dir, file), file, path.basename(dir),
    h === undefined ? null : at(h), lat ?? null, lon ?? null, status).lastInsertRowid;
  for (const [list, source] of [[tags, 'manual'], [auto, 'automatic']]) {
    for (const t of list) {
      db.prepare('INSERT OR IGNORE INTO tags (name, type) VALUES (?, ?)').run(t, source);
      db.prepare('INSERT INTO photo_tags SELECT ?, id, ? FROM tags WHERE name = ?').run(id, source, t);
    }
  }
  return id;
}
const names = (id) => recommend(id).map((r) => r.name);

test('scores spatial, temporal and folder shares and explains them with counts', () => {
  const p = photo('a', { h: 0, lat: 32, lon: 34 });
  photo('b', { h: 1, lat: 32.001, lon: 34, tags: ['beach'] });      // 111 m, 1 h
  photo('b', { h: 11.9, lat: 32.0017, lon: 34, tags: ['beach'] });  // 189 m
  photo('b', { h: 100, lat: 32.0019, lon: 34, tags: ['far'] });     // 211 m: outside
  photo('b', { h: 12.1, tags: ['late'] });
  const [r, ...rest] = recommend(p);
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual({ ...r, id: 0 }, {
    id: 0, name: 'beach', type: 'manual', score: 1, breakdown: { spatial: 1, temporal: 1, folder: 0 },
    reasons: [{ signal: 'spatial', count: 2, total: 2 }, { signal: 'temporal', count: 2, total: 2 }],
  });
});

test('finds neighbours across the antimeridian', () => {
  const p = photo('a', { lat: 0, lon: 179.9995 });
  photo('b', { lat: 0, lon: -179.9995, tags: ['date line'] });
  assert.deepStrictEqual(names(p), ['date line']);
});

test('"same folder" means the same directory, not the same name or a subfolder', () => {
  const p = photo('2019/Camera');
  photo('2020/Camera', { tags: ['other camera'] });
  photo('2019/Camera/sub', { tags: ['subfolder'] });
  photo('2019/Camera2', { tags: ['sibling'] });
  photo('2019/Camera', { tags: ['right'] });
  assert.deepStrictEqual(names(p), ['right']);
});

test('one tag in a big folder is not suggested; a common one is, without GPS or dates', () => {
  const p = photo('trip');
  for (let i = 0; i < 20; i++) photo('trip', { tags: i < 12 ? ['japan'] : i === 12 ? ['ramen'] : [] });
  const [r, ...rest] = recommend(p);
  assert.deepStrictEqual(rest, []);
  assert.strictEqual(r.name, 'japan');
  assert.strictEqual(r.score, 0.6);
  assert.deepStrictEqual(r.reasons, [{ signal: 'folder', count: 12, total: 20 }]);
  assert.deepStrictEqual(recommend(photo('empty')), []);
  assert.deepStrictEqual(recommend(999999999), []);
});

test('folder-derived tags rank below chosen ones', () => {
  const p = photo('x', { h: 0 });
  for (let i = 0; i < 4; i++) photo('y', { h: 1, auto: ['auto'], tags: ['zebra'] });
  const got = recommend(p);
  assert.deepStrictEqual(got.map((r) => [r.name, r.score]), [['zebra', 1], ['auto', 0.3]]);
  assert.strictEqual(got[1].reasons[0].count, 4, 'the count shown stays the real count');
});

test('skips existing, suppressed, missing and hidden', () => {
  if (!db.prepare('PRAGMA table_info(photos)').all().some((c) => c.name === 'hidden')) {
    db.exec('ALTER TABLE photos ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE TABLE IF NOT EXISTS photo_tag_suppressions (photo_id INTEGER, tag_id INTEGER, PRIMARY KEY (photo_id, tag_id))');
  const p = photo('f', { tags: ['have'] });
  photo('f', { tags: ['have', 'rejected', 'good'] });
  photo('f', { tags: ['gone'], status: 'missing' });
  db.prepare('UPDATE photos SET hidden = 1 WHERE id = ?').run(photo('f', { tags: ['secret'] }));
  db.prepare("INSERT INTO photo_tag_suppressions SELECT ?, id FROM tags WHERE name = 'rejected'").run(p);
  assert.deepStrictEqual(names(p), ['good']);
});

test('more than 32,766 photos in one folder', () => {
  const N = 40000;
  const p = photo('dump', { h: 0, lat: 32, lon: 34 });
  db.prepare("INSERT INTO tags (id, name) VALUES (900, 'phone dump')").run();
  db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${N})
    INSERT INTO photos (id, directory_id, file_path, file_name, folder_name, file_size, mtime, date_taken, latitude, longitude)
    SELECT 1000000 + i, 1, ? || i || '.jpg', i || '.jpg', 'dump', 1, 1, ?, 32, 34 FROM n`)
    .run(path.join(ROOT, 'dump', 'IMG_'), at(1));
  db.exec('INSERT INTO photo_tags (photo_id, tag_id) SELECT id, 900 FROM photos WHERE id > 1000000 AND id % 2 = 0');
  const t = process.hrtime.bigint();
  const [r] = recommend(p);
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  assert.strictEqual(r.name, 'phone dump');
  assert.deepStrictEqual(r.reasons.map((x) => [x.count, x.total]), [[N / 2, N], [N / 2, N], [N / 2, N]]);
  console.log(`# recommend() with ${N} peers in every signal: ${ms.toFixed(0)} ms`);
});
