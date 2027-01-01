'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const sharp = require('sharp');
const { largestEmbeddedJpeg, renderJpeg, isBrowserNative } = require('../src/services/imagedecode');

const jpeg = (width, height) => sharp({
  create: { width, height, channels: 3, background: '#3366cc' },
}).jpeg().toBuffer();

test('largestEmbeddedJpeg: finds the biggest preview inside a RAW-like container', async () => {
  const small = await jpeg(160, 120);
  const big = await jpeg(1200, 800);
  const junk = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0xff, 0xd8, 0x00, 0xff, 0x12]); // TIFF-ish + a false SOI
  const raw = Buffer.concat([junk, small, Buffer.alloc(64, 0xff), big, junk]);
  const found = await largestEmbeddedJpeg(raw);
  assert.ok(found);
  assert.strictEqual((await sharp(found).metadata()).width, 1200);
});

test('largestEmbeddedJpeg: null when there is no JPEG', async () => {
  assert.strictEqual(await largestEmbeddedJpeg(Buffer.from('not an image at all')), null);
});

test('largestEmbeddedJpeg: skips sensor data packed as lossless JPEG, even when it is wider', async () => {
  const jpeg = (width) => sharp({ create: { width, height: 200, channels: 3, background: '#48c' } }).jpeg().toBuffer();
  const sensor = await jpeg(900);
  sensor[sensor.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc3;
  const raw = Buffer.concat([Buffer.from('II*'), await jpeg(300), sensor]);
  assert.strictEqual((await sharp(await largestEmbeddedJpeg(raw)).metadata()).width, 300);
  assert.strictEqual((await sharp(await renderJpeg(raw, 'cr2', { width: 1000, height: 1000, quality: 80 })).metadata()).width, 300);
});

test('renderJpeg: RAW formats render from the embedded preview', async () => {
  const raw = Buffer.concat([Buffer.alloc(32, 0x00), await jpeg(1600, 1000), Buffer.alloc(32, 0x00)]);
  const out = await renderJpeg(raw, 'nef', { width: 800, quality: 80 });
  const m = await sharp(out).metadata();
  assert.strictEqual(m.format, 'jpeg');
  assert.strictEqual(m.width, 800);
});

test('isBrowserNative: HEIC and RAW need a server render', () => {
  assert.ok(isBrowserNative('jpg') && isBrowserNative('PNG') && isBrowserNative('webp'));
  assert.ok(!isBrowserNative('heic') && !isBrowserNative('cr2') && !isBrowserNative('dng'));
});

test('TIFF scans are photos: found, measured and shown as JPEG, as browsers cannot show them', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { discover } = require('../src/services/scanner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgt-tiff-'));
  try {
    const tif = await sharp({ create: { width: 900, height: 600, channels: 3, background: '#a63' } }).tiff({ compression: 'lzw' }).toBuffer();
    fs.writeFileSync(path.join(dir, 'Scan.TIF'), tif);
    fs.writeFileSync(path.join(dir, 'scan2.tiff'), tif);
    assert.strictEqual((await discover(dir)).length, 2);
    assert.strictEqual(isBrowserNative('tif'), false);
    assert.strictEqual(isBrowserNative('tiff'), false);
    const m = await sharp(await renderJpeg(tif, 'tif', { width: 300, height: 300, quality: 80 })).metadata();
    assert.deepStrictEqual([m.format, m.width], ['jpeg', 300]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
