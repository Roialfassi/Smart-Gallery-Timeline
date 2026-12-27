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
