'use strict';

// Rollups, journeys, clusters and keyword itemsets against a real catalog in a
// temp folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-places-'));
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const runtimePaths = require('../src/runtime-paths');
const { getDb, closeDb, openCatalog } = require('../src/db/database');
const rollups = require('../src/services/rollups');
const clustering = require('../src/services/clustering');
const { buildJourneys, segmentTrack } = require('../src/services/journeys');
const { localFromUtc } = require('../src/services/metadata');

let db;
let n = 0;
beforeEach(() => {
  closeDb();
  const baseDir = path.join(TMP, `p${++n}`);
  runtimePaths.setActive({ baseDir, sgDir: path.join(baseDir, '.smartgallery'), name: 'T' }); openCatalog(path.join(runtimePaths.paths().cacheDir, 'gallery.db'), { create: true }).close();
  db = getDb();
  db.prepare("INSERT INTO directories (id, path) VALUES (1, 'x')").run();
});
after(() => { closeDb(); runtimePaths.clear(); fs.rmSync(TMP, { recursive: true, force: true }); });

let seq = 0;
function add({ date = '2024-05-12T08:00:00.000Z', tz = '+00:00', lat = null, lon = null, cc = null, folder = 'F', source = 'exif', camera = null }) {
  seq++;
  const id = db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, date_taken,
    tz_offset, date_source, latitude, longitude, country_code, camera_model) VALUES (1, ?, 'a.jpg', ?, 1, 1, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`f${seq}`, folder, date, tz, source, lat, lon, cc, camera).lastInsertRowid;
  const cols = db.prepare('PRAGMA table_info(photos)').all().map((c) => c.name);
  if (cols.includes('date_local')) db.prepare('UPDATE photos SET date_local = ? WHERE id = ?').run(localFromUtc(date, tz), id);
  return id;
}
const months = () => db.prepare("SELECT period_key, photo_count FROM timeline_rollups WHERE period_type = 'month' ORDER BY 1").all()
  .map((r) => `${r.period_key}:${r.photo_count}`);

test('rollups bucket by local date and skip hidden photos', () => {
  add({ date: '2023-12-31T22:30:00.000Z', tz: '+02:00', cc: 'IL', camera: 'A' }); // 00:30 on New Year's Day
  add({ date: '2024-01-01T03:00:00.000Z', tz: '-05:00', cc: 'US', camera: 'A' }); // 22:00 on New Year's Eve
  const hidden = add({ date: '2024-03-01T12:00:00.000Z' });
  db.prepare('UPDATE photos SET hidden = 1 WHERE id = ?').run(hidden);
  rollups.rebuildAll();
  assert.deepStrictEqual(months(), ['2023-12:1', '2024-01:1']);
  const decade = db.prepare("SELECT * FROM timeline_rollups WHERE period_type = 'decade'").get();
  assert.deepStrictEqual([decade.period_key, decade.photo_count, decade.countries_list, decade.camera_models_counts],
    ['2020s', 2, '["IL","US"]', '{"A":2}']);
});

test('rollups and journeys work on a catalog without date_local', () => {
  db.exec('DROP INDEX IF EXISTS idx_photos_date_local; DROP INDEX IF EXISTS idx_photos_search; ALTER TABLE photos DROP COLUMN date_local');
  add({ date: '2024-01-01T03:00:00.000Z', tz: '-05:00', lat: 40, lon: -74 });
  rollups.rebuildAll();
  assert.deepStrictEqual(months(), ['2024-01:1']);
  assert.strictEqual(buildJourneys().stats.firstDay, '2024-01-01');
});

test('segmentTrack: breaks, estimated dates, order and the antimeridian', () => {
  const p = (id, h, lat, lon, more) => ({ id, latitude: lat, longitude: lon, date_taken: new Date(Date.UTC(2024, 0, 1, h)).toISOString(), ...more });
  const ids = (segs) => segs.map((s) => s.points.map((x) => x.id));
  assert.deepStrictEqual(ids(segmentTrack([p(1, 0, 48, 2), p(2, 1, 48.1, 2), p(3, 2, 41, 12), p(4, 11, 41, 12)])), [[1, 2], [3], [4]]);
  // Estimated times would draw a false line; NULL is a pre-migration EXIF date.
  assert.deepStrictEqual(ids(segmentTrack([
    p(1, 0, 48, 2), p(2, 1, 48, 2, { date_source: 'file' }), p(3, 1, 48, 2, { date_source: 'filename' }),
    p(4, 1, 48, 2, { date_source: 'exif-modified' }), p(5, 1, 48, 2, { date_source: null }), p(6, 1, 0, 0),
  ])), [[1, 5]]);
  // Same second: id decides, whatever the input order.
  assert.deepStrictEqual(ids(segmentTrack([p(9, 0, 48, 2), p(7, 0, 48, 2), p(8, 0, 48, 2)])), [[7, 8, 9]]);
  const [fiji] = segmentTrack([p(1, 0, -17, 179.9), p(2, 1, -17, -179.9), p(3, 2, -17, 179.95)]);
  assert.deepStrictEqual(fiji.points.map((x) => +x.lon.toFixed(2)), [179.9, 180.1, 179.95]);
  assert.ok(fiji.km > 30 && fiji.km < 45, `${fiji.km} km`);
  // Map-shaped points are accepted too.
  assert.strictEqual(segmentTrack([{ id: 1, lat: 48, lon: 2, date: '2024-01-01T00:00:00Z' }]).length, 1);
});

test('buildJourneys: compact points, local days, estimated photos counted apart', () => {
  add({ date: '2024-05-11T23:00:00.000Z', tz: '+09:00', lat: 35.66, lon: 139.70, cc: 'JP' });
  add({ date: '2024-05-12T01:00:00.000Z', tz: '+09:00', lat: 35.71, lon: 139.79, cc: 'JP' });
  add({ date: '2024-05-12T02:00:00.000Z', lat: 35.71, lon: 139.79, cc: 'JP', source: 'file' });
  const j = buildJourneys();
  assert.strictEqual(j.tracks.length, 1);
  assert.deepStrictEqual(Object.keys(j.tracks[0].points[0]), ['id', 'lat', 'lon']);
  assert.deepStrictEqual([j.tracks[0].start, j.tracks[0].countries], ['2024-05-12', ['JP']]);
  assert.deepStrictEqual(j.stats, { photos: 3, segments: 1, standalone: 0, estimated: 1, totalKm: 10, days: 1,
    firstDay: '2024-05-12', lastDay: '2024-05-12', countries: ['JP'] });
});

test('a filtered recompute leaves every stored cluster as it was (MP-9)', () => {
  const paris = [1, 2, 3].map((i) => add({ lat: 48.85 + i * 1e-4, lon: 2.35, cc: 'FR', camera: i === 1 ? 'X' : 'Y' }));
  [1, 2].forEach((i) => add({ lat: 41.9 + i * 1e-4, lon: 12.5, cc: 'IT', camera: 'Y' }));
  const first = clustering.computeSpatialClusters(300);
  assert.strictEqual(first.count, 2);
  for (const c of first.clusters) db.prepare('UPDATE clusters SET name = ?, custom_named = 1 WHERE id = ?').run(`mine ${c.id}`, c.id);
  const state = () => JSON.stringify([db.prepare('SELECT * FROM clusters ORDER BY id').all(), db.prepare('SELECT * FROM photo_clusters ORDER BY 1, 2').all()]);
  const before = state();

  const filtered = clustering.computeSpatialClusters(300, { camera: 'X' });
  assert.strictEqual(state(), before);
  assert.deepStrictEqual(filtered.clusters.map((c) => [c.name, c.sampleIds, c.photoCount]), [[`mine ${first.clusters[0].id}`, [paris[0]], 1]]);
  assert.strictEqual(clustering.computeSpatialClusters(300, { country: 'IT' }).count, 1);
  assert.strictEqual(state(), before);

  // Photos temporarily gone: the user's name waits for them.
  db.prepare("UPDATE photos SET status = 'missing' WHERE country_code = 'IT'").run();
  clustering.computeSpatialClusters(300);
  db.prepare("UPDATE photos SET status = 'active'").run();
  assert.deepStrictEqual(clustering.computeSpatialClusters(300).clusters.map((c) => c.name).sort(), first.clusters.map((c) => `mine ${c.id}`).sort());
});

test('wordItemsets matches a brute-force count, with and without a filter (MP-11)', () => {
  const tags = ['beach', 'city', 'food', 'night', 'sunset', 'rare'];
  tags.forEach((t, i) => db.prepare('INSERT INTO tags (id, name) VALUES (?, ?)').run(i + 1, t));
  const has = new Map();
  for (let i = 0; i < 120; i++) {
    const id = add({ cc: i % 3 ? 'FR' : 'IT' });
    has.set(id, { cc: i % 3 ? 'FR' : 'IT', tags: tags.filter((_, k) => (k < 5 ? (i * (k + 3)) % 7 < 3 : i === 5)) });
    for (const t of has.get(id).tags) db.prepare('INSERT INTO photo_tags (photo_id, tag_id) VALUES (?, ?)').run(id, tags.indexOf(t) + 1);
  }
  for (const q of [{}, { country: 'IT' }]) {
    const rows = [...has.values()].filter((r) => !q.country || r.cc === q.country);
    const min = Math.max(2, Math.ceil(0.05 * rows.length));
    const want = [];
    for (let a = 0; a < tags.length; a++) for (let b = a + 1; b < tags.length; b++) for (let c = b; c < tags.length; c++) {
      const items = [...new Set([tags[a], tags[b], tags[c]])].sort();
      const count = rows.filter((r) => items.every((t) => r.tags.includes(t))).length;
      if (count >= min) want.push(`${items}=${count}`);
    }
    const got = clustering.wordItemsets(q);
    assert.strictEqual(got.total, rows.length);
    assert.ok(want.length > 5 && want.length <= 40, `${want.length} itemsets`);
    assert.deepStrictEqual(got.itemsets.map((s) => `${s.items}=${s.count}`).sort(), want.sort());
  }
});
