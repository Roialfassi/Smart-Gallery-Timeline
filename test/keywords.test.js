'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-keywords-'));
process.env.SGT_CACHE_DIR = path.join(TMP, 'cache');

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const runtimePaths = require('../src/runtime-paths');
const { getDb, closeDb, openCatalog } = require('../src/db/database');
const { extractKeywords, regenerateFolderTags, normalizeTagName, parseTagInput } = require('../src/services/keywords');

before(() => { runtimePaths.setActive({ baseDir: TMP, sgDir: path.join(TMP, '.smartgallery'), name: 'K' }); openCatalog(path.join(runtimePaths.paths().cacheDir, 'gallery.db'), { create: true }).close(); });
after(() => { closeDb(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('folder keywords in any script, without generic words', () => {
  const table = {
    'Zürich 2019': ['zürich'],
    'Zu\u0308rich': ['zürich'],
    'München Oktoberfest': ['münchen', 'oktoberfest'],
    'Café de Flore': ['café', 'flore'],
    'טיול לאילת': ['טיול', 'לאילת'],
    'ים': ['ים'],
    'हिन्दी': ['हिन्दी'],
    'BeachTrip': ['beach', 'trip'],
    'NYCTrip': ['nyc', 'trip'],
    'New_York-2020': ['york'],
    "John's Birthday": ['john', 'birthday'],
    'Day 1': [], 'Camera Roll': [], 'Imported': [], 'imported photos 3': [], 'WhatsApp Images': [],
    'iPhone': [], '100CANON': [], '101MSDCF': [], 'DCIM': [], 'IMG_01': [], '2024-05 May': [], '': [],
  };
  for (const [name, want] of Object.entries(table)) assert.deepStrictEqual(extractKeywords(name), want, name);
  assert.deepStrictEqual(extractKeywords('Rome Italy', ['ITALY']), ['rome']);
});

test('normalizeTagName and parseTagInput', () => {
  assert.strictEqual(normalizeTagName('  New \t  York '), 'new york');
  assert.strictEqual(normalizeTagName('Zu\u0308rich'), 'zürich');
  assert.strictEqual(normalizeTagName('\u200fחיפה\u200e'), 'חיפה');
  assert.strictEqual(normalizeTagName('👨‍👩‍👧'), '👨‍👩‍👧');
  assert.strictEqual([...normalizeTagName('😀'.repeat(64))].length, 64);
  for (const bad of ['', '   ', '\u200e', 'a\u0000b', 'a\u0085\u0007', '\ud800', 'x'.repeat(65), null, 5]) {
    assert.throws(() => normalizeTagName(bad), (e) => e.errorCode === 'VALIDATION_ERROR', JSON.stringify(bad));
  }
  assert.deepStrictEqual(parseTagInput('Beach, sunset ,, beach,New  York'), ['beach', 'sunset', 'new york']);
  assert.deepStrictEqual(parseTagInput(' , '), []);
  assert.throws(() => parseTagInput('ok, a\u0001'), (e) => e.errorCode === 'VALIDATION_ERROR');
});

test('a removed folder tag stays removed, with or without the suppressions table', () => {
  const db = getDb();
  db.prepare("INSERT INTO directories (id, path) VALUES (1, ?)").run(TMP);
  const add = (i) => db.prepare(`INSERT INTO photos (id, directory_id, file_path, file_name, folder_name, file_size, mtime)
    VALUES (?, 1, ?, 'a.jpg', 'Lisbon', 1, 1)`).run(i, path.join(TMP, 'Lisbon', `${i}.jpg`));
  add(1);
  db.exec('DROP TABLE IF EXISTS photo_tag_suppressions');
  regenerateFolderTags();
  const links = () => db.prepare('SELECT photo_id FROM photo_tags ORDER BY photo_id').pluck().all();
  assert.deepStrictEqual(links(), [1]);

  db.exec(`CREATE TABLE photo_tag_suppressions (
    photo_id INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY (photo_id, tag_id))`);
  db.exec('INSERT INTO photo_tag_suppressions SELECT photo_id, tag_id FROM photo_tags; DELETE FROM photo_tags;');
  regenerateFolderTags(); // the tag now has no links, but must not be swept away
  regenerateFolderTags();
  assert.deepStrictEqual(links(), []);
  add(2);
  regenerateFolderTags();
  assert.deepStrictEqual(links(), [2], 'other photos in the folder still get it');
});
