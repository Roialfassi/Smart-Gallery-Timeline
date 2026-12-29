'use strict';

const { photo, orientation, newProject, rows, byName } = require('../test-support/library');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const config = require('../src/config');
const imagedecode = require('../src/services/imagedecode');

// Count and slow down renders. Must happen before thumbnails.js is loaded.
const realRender = imagedecode.renderJpeg;
let renders = [];
let busy = 0;
let busiest = 0;
let delay = 0;
imagedecode.renderJpeg = async (input, format, tier) => {
  renders.push(tier.width);
  busiest = Math.max(busiest, ++busy);
  try {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return await realRender(input, format, tier);
  } finally { busy--; }
};
const thumbnails = require('../src/services/thumbnails');
const { getDb } = require('../src/db/database');
const { scanDirectory } = require('../src/services/scanner');

let base;
beforeEach(() => { base = newProject(); renders = []; busiest = 0; delay = 0; });
const at = (...p) => path.join(base, ...p);
const thumbDir = () => at('.smartgallery', 'thumbnails');
const thumbs = () => fs.readdirSync(thumbDir()).filter((n) => n.endsWith('.jpg'));
const size = async (file) => { const m = await sharp(file).metadata(); return [m.width, m.height]; };
const settle = () => new Promise((r) => setTimeout(r, 20));

test('the scan makes GRID only; the other tiers fit their box on demand; MICRO is GRID', async () => {
  await photo(at('wide.jpg'), { width: 2400, height: 1200 });
  await photo(at('tall.jpg'), { width: 1000, height: 2000 });
  await scanDirectory(base);
  assert.strictEqual(thumbs().length, 2);
  const wide = byName('wide.jpg').id;
  assert.deepStrictEqual(await size(await thumbnails.resolveThumbnail(wide, 'GRID')), [400, 200]);
  assert.deepStrictEqual(await size(await thumbnails.resolveThumbnail(byName('tall.jpg').id, 'MICRO')), [200, 400]);
  assert.deepStrictEqual(await size(await thumbnails.resolveThumbnail(wide, 'PREVIEW')), [1600, 800]);
  assert.deepStrictEqual(await size(await thumbnails.resolveThumbnail(wide, 'LARGE')), [2048, 1024]);
  assert.strictEqual(await thumbnails.resolveThumbnail(999, 'GRID'), null);
});

test('dimensions are as displayed, and rotating a photo renews its thumbnail', async () => {
  await photo(at('r.jpg'), { seed: 5, width: 400, height: 300, exif: orientation(1) });
  await scanDirectory(base);
  const before = byName('r.jpg');
  const old = await thumbnails.resolveThumbnail(before.id, 'GRID');
  await photo(at('r.jpg'), { seed: 5, width: 400, height: 300, exif: orientation(6) });
  fs.utimesSync(at('r.jpg'), new Date(), new Date(Date.now() + 5000));
  await scanDirectory(base);
  const after = byName('r.jpg');
  assert.strictEqual(after.content_hash, before.content_hash);
  assert.deepStrictEqual([after.orientation, after.width, after.height], [6, 300, 400]);
  assert.deepStrictEqual(await size(await thumbnails.resolveThumbnail(after.id, 'GRID')), [300, 400]);
  assert.ok(!fs.existsSync(old), 'the stale file is removed');
});

test('RAW dimensions come from the oriented preview', async () => {
  const jpeg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#369' } }).jpeg().toBuffer();
  assert.deepStrictEqual(await imagedecode.readGeometry(Buffer.concat([Buffer.alloc(32), jpeg]), 'nef'),
    { width: 1200, height: 800, orientation: 1 });
});

test('truncated, empty and deleted thumbnails are made again', async () => {
  await photo(at('a.jpg'), { width: 600, height: 400 });
  await scanDirectory(base);
  const { id } = byName('a.jpg');
  const file = await thumbnails.resolveThumbnail(id, 'GRID');
  const whole = fs.statSync(file).size;
  for (const damage of [() => fs.truncateSync(file, whole >> 1), () => fs.truncateSync(file, 0), () => fs.unlinkSync(file)]) {
    damage();
    assert.strictEqual(await thumbnails.resolveThumbnail(id, 'GRID'), file);
    assert.strictEqual(fs.statSync(file).size, whole);
  }
});

test('concurrent requests share one render, few run at once, and GRID goes first', async () => {
  for (let i = 0; i < 8; i++) await photo(at(`${i}.jpg`), { width: 900, height: 600 });
  await scanDirectory(base);
  const ids = rows().map((r) => r.id);
  for (const t of thumbs()) fs.unlinkSync(path.join(thumbDir(), t));
  renders = []; busiest = 0; delay = 15;
  const same = await Promise.all(Array.from({ length: 10 }, () => thumbnails.resolveThumbnail(ids[0], 'GRID')));
  assert.strictEqual(renders.length, 1);
  assert.strictEqual(new Set(same).size, 1);

  renders = [];
  await Promise.all([
    ...ids.map((id) => thumbnails.resolveThumbnail(id, 'LARGE')),
    ...ids.slice(1).map((id) => thumbnails.resolveThumbnail(id, 'GRID')),
  ]);
  assert.ok(busiest <= config.scanning.THUMBNAIL_ON_DEMAND_CONCURRENCY, `at most 3 at once, saw ${busiest}`);
  const lastGrid = renders.lastIndexOf(400);
  const largeBeforeGrid = renders.slice(0, lastGrid).filter((w) => w === 2048).length;
  assert.ok(largeBeforeGrid <= 3, `GRID overtakes waiting LARGE renders: ${renders}`);
});

test('a failed write leaves neither a thumbnail nor a temporary file', async () => {
  await photo(at('a.jpg'));
  await scanDirectory(base);
  const original = fsp.rename;
  fsp.rename = () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
  try {
    assert.strictEqual(await thumbnails.resolveThumbnail(rows()[0].id, 'PREVIEW'), null);
  } finally { fsp.rename = original; }
  assert.strictEqual(thumbs().length, 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(thumbDir(), 'tmp')), []);
});

test('the cap removes the least recently used PREVIEW and LARGE files, never GRID', async () => {
  for (let i = 0; i < 3; i++) await photo(at(`${i}.jpg`), { width: 800, height: 600 });
  await scanDirectory(base);
  const files = [];
  for (const r of rows()) { files.push(await thumbnails.resolveThumbnail(r.id, 'PREVIEW')); await settle(); }
  const cap = config.cache.THUMBNAIL_MAX_BYTES;
  config.cache.THUMBNAIL_MAX_BYTES = fs.statSync(files[2]).size + 10;
  const statSync = fs.statSync;
  let stats = 0;
  fs.statSync = (...a) => { stats++; return statSync(...a); };
  try {
    assert.strictEqual(thumbnails.enforceLruEviction().evicted, 2);
  } finally { config.cache.THUMBNAIL_MAX_BYTES = cap; fs.statSync = statSync; }
  assert.strictEqual(stats, 0);
  assert.deepStrictEqual(files.map((f) => fs.existsSync(f)), [false, false, true]);
  assert.strictEqual(thumbs().filter((n) => n.includes('GRID')).length, 3);
});

test('old thumbnails serve while the photo is offline, and go once they are replaced', async () => {
  await photo(at('a.jpg'), { width: 600, height: 400 });
  await scanDirectory(base);
  const { id, content_hash: hash } = rows()[0];
  // As after upgrading: no new thumbnails yet, only files named the old way.
  const legacy = path.join(thumbDir(), `${hash}_PREVIEW.jpg`);
  fs.renameSync(path.join(thumbDir(), thumbs()[0]), legacy);
  getDb().exec("DELETE FROM thumbnail_cache; INSERT INTO meta VALUES ('legacy_thumbnails', '1')");
  fs.renameSync(at('a.jpg'), at('offline'));
  assert.strictEqual(await thumbnails.resolveThumbnail(id, 'GRID'), legacy);
  await thumbnails.cleanStaleFiles();
  assert.ok(fs.existsSync(legacy), 'kept while it is the only picture');

  fs.renameSync(at('offline'), at('a.jpg'));
  const s = await scanDirectory(base);
  assert.strictEqual(s.repaired, 1);
  assert.ok(!fs.existsSync(legacy));
  assert.strictEqual(thumbs().length, 1);
});

test('a file replaced since the last scan does not poison the old content\'s thumbnail', async () => {
  await photo(at('a.jpg'), { seed: 71, width: 500, height: 300 });
  await scanDirectory(base);
  const row = rows()[0];
  const own = thumbnails.thumbFile(row.content_hash, 'PREVIEW', 1);
  await photo(at('a.jpg'), { seed: 72, width: 300, height: 500 });
  const served = await thumbnails.resolveThumbnail(row.id, 'PREVIEW');
  assert.deepStrictEqual(await size(served), [300, 500]);
  assert.ok(served !== own && !fs.existsSync(own));
});
