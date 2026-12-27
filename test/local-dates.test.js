'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-local-'));
process.env.SGT_CACHE_DIR = path.join(tmp, 'cache');
const project = require('../src/services/project');
const { getDb } = require('../src/db/database');
const queries = require('../src/api/queries');
const grouping = require('../src/services/grouping');

test.before(() => {
  project.createProject({ baseDir: path.join(tmp, 'lib'), name: 'T' });
  const db = getDb();
  db.prepare("INSERT INTO directories (id, path) VALUES (1, 'x')").run();
  const add = db.prepare(`INSERT INTO photos (id, directory_id, file_path, file_name, folder_name, file_size, mtime, date_taken, date_local, tz_offset, hidden)
    VALUES (?, 1, ?, ?, 'f', 1, 1, ?, ?, ?, ?)`);
  // 00:30 on New Year's Day in Tokyo is still the previous year in UTC.
  add.run(1, 'a', 'a.jpg', '2023-12-31T15:30:00.000Z', '2024-01-01T00:30:00', '+09:00', 0);
  add.run(2, 'b', 'b.jpg', '2024-06-01T10:00:00.000Z', '2024-06-01T10:00:00', '+00:00', 1);
});
test.after(() => { project.closeProject(); fs.rmSync(tmp, { recursive: true, force: true }); });

const ids = (q) => queries.timeline(q).photos.map((p) => p.id);

test('year, month and day filters follow the clock where the photo was taken', () => {
  assert.deepEqual(ids({ year: '2024' }), [1]);
  assert.deepEqual(ids({ year: '2023' }), []);
  assert.deepEqual(ids({ month: '2024-01' }), [1]);
  assert.deepEqual(ids({ day: '2024-01-01' }), [1]);
  assert.deepEqual(queries.stats().years, [{ year: '2024', n: 1 }]);
  assert.deepEqual(queries.calendar({ year: '2024' }).months, [{ month: '2024-01', n: 1 }]);
});

test('event cards are labelled with the local date', () => {
  const [g] = grouping.listGroups({}, { mode: 'time', step: 0 }).groups;
  assert.equal(g.start, '2024-01-01T00:30:00');
  assert.equal(g.dateLabel, 'Jan 1, 2024');
});

test('hidden photos stay out, and unhiding refreshes the cached timeline', () => {
  assert.equal(queries.stats().total, 1);
  assert.equal(grouping.listGroups({}, {}).total, 1);
  getDb().prepare('UPDATE photos SET hidden = 0').run();
  assert.equal(grouping.listGroups({}, {}).total, 2);
});

test('a date filter can use the index', () => {
  const { where, params } = queries.buildFilters({ year: '2024' });
  const plan = getDb().prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM photos WHERE ${where}`).all(params);
  assert.match(plan.map((r) => r.detail).join(), /idx_photos_date_local/);
});

test('the index for text searches does not displace the ones for a place or favorites', () => {
  const plan = (filters) => {
    const { where, params } = queries.buildFilters(filters);
    return getDb().prepare(`EXPLAIN QUERY PLAN SELECT id FROM photos WHERE ${where}`).all(params).map((r) => r.detail).join();
  };
  assert.match(plan({ city: 'Paris' }), /idx_photos_city/);
  assert.match(plan({ favorite: '1' }), /idx_photos_favorite/);
});
