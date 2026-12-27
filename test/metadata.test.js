'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseOffset, formatOffset, dateFromFilename, fallbackDate } = require('../src/services/metadata');

test('parseOffset: parses the supported shapes', () => {
  assert.strictEqual(parseOffset('+02:00'), 120);
  assert.strictEqual(parseOffset('-07:30'), -450);
  assert.strictEqual(parseOffset('+0200'), 120);
  assert.strictEqual(parseOffset('Z'), 0);
});

test('parseOffset: rejects junk', () => {
  assert.strictEqual(parseOffset(''), null);
  assert.strictEqual(parseOffset('nope'), null);
  assert.strictEqual(parseOffset(null), null);
  assert.strictEqual(parseOffset(undefined), null);
});

test('formatOffset: minutes -> string', () => {
  assert.strictEqual(formatOffset(120), '+02:00');
  assert.strictEqual(formatOffset(-450), '-07:30');
  assert.strictEqual(formatOffset(0), '+00:00');
});

test('offset round-trips through parse/format', () => {
  for (const m of [-720, -450, 0, 120, 330, 840]) {
    assert.strictEqual(parseOffset(formatOffset(m)), m);
  }
});

test('dateFromFilename: phone, camera and app naming schemes', () => {
  const at = (y, mo, d, h, mi, s) => ({ y, mo, d, h, mi, s });
  assert.deepStrictEqual(dateFromFilename('IMG_20240512_143015.jpg'), at(2024, 5, 12, 14, 30, 15));
  assert.deepStrictEqual(dateFromFilename('PXL_20240512_143015123.jpg'), at(2024, 5, 12, 14, 30, 15));
  assert.deepStrictEqual(dateFromFilename('20240512_143015.heic'), at(2024, 5, 12, 14, 30, 15));
  assert.deepStrictEqual(dateFromFilename('Screenshot 2024-05-12 at 14.30.15.png'), at(2024, 5, 12, 14, 30, 15));
  assert.deepStrictEqual(dateFromFilename('WhatsApp Image 2024-05-12 at 14.30.15.jpeg'), at(2024, 5, 12, 14, 30, 15));
  assert.deepStrictEqual(dateFromFilename('Screenshot_2024-05-12-14-30-15.png'), at(2024, 5, 12, 14, 30, 15));
  // Date only -> local noon, so a timezone shift can't move it to another day.
  assert.deepStrictEqual(dateFromFilename('IMG-20240512-WA0001.jpg'), at(2024, 5, 12, 12, 0, 0));
});

test('dateFromFilename: ignores names that only look date-ish', () => {
  assert.strictEqual(dateFromFilename('IMG_1234.jpg'), null);
  assert.strictEqual(dateFromFilename('DSC01234.JPG'), null);
  assert.strictEqual(dateFromFilename('photo_20241301.jpg'), null);     // month 13
  assert.strictEqual(dateFromFilename('scan_20240230.jpg'), null);      // Feb 30
  assert.strictEqual(dateFromFilename('id_9920240512.jpg'), null);      // inside a longer number
  assert.strictEqual(dateFromFilename('frame_2024051299.jpg'), null);   // runs into more digits
  assert.strictEqual(dateFromFilename('12-05-2024.jpg'), null);         // day-first is ambiguous
  assert.strictEqual(dateFromFilename('Trip 2024.jpg'), null);
});

test('fallbackDate: file name wins over mtime and is read as local wall time', () => {
  const fb = fallbackDate('IMG_20240512_143015.jpg', Date.UTC(2020, 0, 1), 120);
  assert.deepStrictEqual(fb, {
    date_taken: '2024-05-12T12:30:15.000Z', date_local: '2024-05-12T14:30:15',
    tz_offset: '+02:00', tz_source: null, date_source: 'filename',
  });
});

test('fallbackDate: falls back to the file modified time, else null', () => {
  const mtime = Date.UTC(2023, 6, 4, 9, 15, 0);
  assert.deepStrictEqual(fallbackDate('DSC01234.JPG', mtime, 0),
    { date_taken: '2023-07-04T09:15:00.000Z', date_local: '2023-07-04T09:15:00', tz_offset: '+00:00', tz_source: null, date_source: 'file' });
  assert.strictEqual(fallbackDate('DSC01234.JPG', 0, 0), null);
});
