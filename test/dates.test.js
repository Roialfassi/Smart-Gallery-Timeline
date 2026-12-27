'use strict';

// Local capture time, offset inference and date validation. Expectations hold in
// any host time zone; the last test re-runs the host-dependent part in several.
const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const sharp = require('sharp');
const piexif = require('piexifjs');
const {
  extractMetadata, resolveDates, localFromUtc, parseOffset, parseExifDateString, offsetFromGps,
} = require('../src/services/metadata');

const TOKYO = { latitude: 35.6595, longitude: 139.7005, country: 'JP' };
const PARIS = { latitude: 48.8584, longitude: 2.2945, country: 'FR' };
const DELHI = { latitude: 28.6129, longitude: 77.2295, country: 'IN' };
const SF = { latitude: 37.7749, longitude: -122.4194, country: 'US' };
const pick = (r) => [r.date_local, r.date_taken, r.tz_offset, r.tz_source];
const wall = (str, extra) => ({ DateTimeOriginal: str, ...extra });

// piexifjs predates this tag.
piexif.TAGS.Exif[36881] = { name: 'OffsetTimeOriginal', type: 'Ascii' };

async function jpeg({ zeroth = {}, exif = {}, gps = {} }) {
  const plain = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#888' } }).jpeg().toBuffer();
  return Buffer.from(piexif.insert(piexif.dump({ '0th': zeroth, Exif: exif, GPS: gps }), plain.toString('binary')), 'binary');
}
const dms = (v) => [[Math.floor(v), 1], [Math.round((v % 1) * 60e6), 1e6], [0, 1]];
const gpsTags = (lat, lon, more) => ({ 1: lat < 0 ? 'S' : 'N', 2: dms(Math.abs(lat)), 3: lon < 0 ? 'W' : 'E', 4: dms(Math.abs(lon)), ...more });

test('real JPEG: Tokyo 09:00 stays 09:00, whichever way the offset is found', async () => {
  const at = { 36867: '2025:03:21 09:00:00', 37521: '25' };
  const cases = {
    exif: { exif: { ...at, 36881: '+09:00' } },
    gps: { exif: at, gps: gpsTags(35.6595, 139.7005, { 7: [[0, 1], [0, 1], [3, 1]], 29: '2025:03:21' }) },
    country: { exif: at, gps: gpsTags(35.6595, 139.7005) },
  };
  for (const [source, tags] of Object.entries(cases)) {
    const m = await extractMetadata('IMG_1000.jpg', await jpeg(tags), { mtimeMs: 1 });
    assert.deepStrictEqual(pick(m), ['2025-03-21T09:00:00', '2025-03-21T00:00:00.250Z', '+09:00', source]);
    assert.strictEqual(m.date_source, 'exif');
  }
  const host = await extractMetadata('x.jpg', await jpeg({ exif: at }), { mtimeMs: 1 });
  assert.strictEqual(host.date_local, '2025-03-21T09:00:00', 'wall clock is kept even with no offset at all');
  assert.strictEqual(host.tz_source, 'host');
});

test('real JPEG: 0,0 GPS is no GPS, and an all-zero date falls through', async () => {
  const m = await extractMetadata('IMG_20240512_143015.jpg', await jpeg({
    exif: { 36867: '0000:00:00 00:00:00' }, gps: gpsTags(0, 0),
  }), { mtimeMs: Date.UTC(2026, 0, 1) });
  assert.deepStrictEqual([m.latitude, m.longitude, m.country_code], [null, null, null]);
  assert.strictEqual(m.date_local, '2024-05-12T14:30:15');
  assert.strictEqual(m.date_source, 'filename');
});

test('real JPEG: a date found only in ModifyDate is an estimate', async () => {
  const m = await extractMetadata('scan.jpg', await jpeg({ zeroth: { 306: '2021:02:03 04:05:06' } }), { mtimeMs: Date.UTC(2026, 0, 1) });
  assert.strictEqual(m.date_local, '2021-02-03T04:05:06');
  assert.strictEqual(m.date_source, 'exif-modified');
});

test('New Year\'s Eve stays in the old year, and New Year\'s Day in the new one', () => {
  for (const [place, utcEve, utcDay] of [
    [TOKYO, '2023-12-31T14:59:59.000Z', '2023-12-31T15:00:30.000Z'],
    [SF, '2024-01-01T07:59:59.000Z', '2024-01-01T08:00:30.000Z'],
    [{ latitude: 32.08, longitude: 34.78, country: 'IL' }, '2023-12-31T21:59:59.000Z', '2023-12-31T22:00:30.000Z'],
    [{ latitude: -36.85, longitude: 174.76, country: 'NZ' }, '2023-12-31T10:59:59.000Z', '2023-12-31T11:00:30.000Z'],
  ]) {
    const eve = resolveDates(wall('2023:12:31 23:59:59'), place);
    const day = resolveDates(wall('2024:01:01 00:00:30'), place);
    assert.deepStrictEqual([eve.date_local, eve.date_taken], ['2023-12-31T23:59:59', utcEve]);
    assert.deepStrictEqual([day.date_local, day.date_taken], ['2024-01-01T00:00:30', utcDay]);
  }
});

test('DST follows the date of the photo, in both hemispheres', () => {
  const offset = (str, place) => resolveDates(wall(str), place).tz_offset;
  assert.strictEqual(offset('2024:01:15 12:00:00', PARIS), '+01:00');
  assert.strictEqual(offset('2024:07:15 12:00:00', PARIS), '+02:00');
  const auckland = { latitude: -36.85, longitude: 174.76, country: 'NZ' };
  assert.strictEqual(offset('2024:01:15 12:00:00', auckland), '+13:00');
  assert.strictEqual(offset('2024:07:15 12:00:00', auckland), '+12:00');
  // Around the switch itself: 31 Mar 2024 01:59 -> 03:00; 27 Oct 2024 03:00 -> 02:00.
  assert.strictEqual(offset('2024:03:31 01:59:00', PARIS), '+01:00');
  assert.strictEqual(offset('2024:03:31 03:00:00', PARIS), '+02:00');
  assert.strictEqual(offset('2024:10:27 02:30:00', PARIS), '+02:00', 'repeated hour: first pass');
  assert.strictEqual(offset('2024:10:27 03:00:00', PARIS), '+01:00');
});

test('a country with several zones is an estimate, never certain', () => {
  const july = resolveDates(wall('2024:07:08 10:00:00'), SF);
  assert.deepStrictEqual([july.tz_offset, july.tz_source, july.date_local], ['-07:00', 'longitude', '2024-07-08T10:00:00']);
  // Sea between the zones settles it: the Canaries are an hour behind Madrid.
  const canary = resolveDates(wall('2024:07:08 10:00:00'), { latitude: 28.1, longitude: -15.4, country: 'ES' });
  assert.deepStrictEqual([canary.tz_offset, canary.tz_source], ['+01:00', 'country']);
  const atSea = resolveDates(wall('2024:07:08 10:00:00'), { latitude: 30, longitude: -40, country: null });
  assert.deepStrictEqual([atSea.tz_offset, atSea.tz_source], ['-03:00', 'longitude']);
});

test('GPS time gives the offset, including +05:30, and tolerates small clock drift', () => {
  const gps = (str, stamp, date, place) => resolveDates(wall(str, { GPSTimeStamp: stamp, GPSDateStamp: date }), place);
  assert.deepStrictEqual(pick(gps('2024:05:12 08:00:00', [2, 30, 0], '2024:05:12', DELHI)),
    ['2024-05-12T08:00:00', '2024-05-12T02:30:00.000Z', '+05:30', 'gps']);
  assert.strictEqual(gps('2024:05:12 08:03:00', [2, 30, 0], '2024:05:12', DELHI).tz_offset, '+05:30');
  assert.strictEqual(gps('2024:05:12 08:00:00', [23, 0, 0], '2024:05:11', TOKYO).tz_offset, '+09:00', 'previous UTC day');
  assert.strictEqual(gps('2024:07:08 20:00:00', [3, 0, 0], '2024:07:09', SF).tz_source, 'gps', 'settles a multi-zone country');
});

test('GPS time that cannot be right is ignored', () => {
  const offset = (stamp, date) => offsetFromGps(Date.UTC(2024, 4, 12, 8), stamp, date, 77.2);
  assert.strictEqual(offset([2, 30, 0], '2024:05:12'), 330);
  assert.strictEqual(offset([2, 0, 0], '2024:05:11'), null, 'a day-old fix');
  assert.strictEqual(offset([2, 38, 0], '2024:05:12'), null, 'not near a quarter hour');
  assert.strictEqual(offset([2, 15, 0], '2024:05:12'), 345, 'Nepal is a civil offset');
  assert.strictEqual(offset([3, 15, 0], '2024:05:12'), null, '+04:45 is not');
  assert.strictEqual(offset([2, 30, 0], '2004:09:26'), null, 'GPS week rollover');
  assert.strictEqual(offset([2, 30, 0], undefined), 330, 'no date stamp: longitude picks the day');
  assert.strictEqual(offset([25, 0, 0], '2024:05:12'), null);
  assert.strictEqual(offset(undefined, '2024:05:12'), null);
});

test('EXIF dates must be real; old scans are kept', () => {
  for (const bad of ['0000:00:00 00:00:00', '2024:13:01 10:00:00', '2024:02:30 10:00:00', '2023:02:29 10:00:00',
    '2024:05:12 25:00:00', '2024:05:12 10:61:00', '1700:01:02 10:00:00', `${new Date().getUTCFullYear() + 2}:01:02 10:00:00`,
    '', '    :  :     :  :  ', null]) {
    assert.strictEqual(parseExifDateString(bad), null, String(bad));
  }
  assert.ok(parseExifDateString('2024:02:29 10:00:00'));
  assert.ok(parseExifDateString(`${new Date().getUTCFullYear() + 1}:01:02 10:00:00`));
  assert.strictEqual(resolveDates(wall('1962:08:19 15:00:00'), PARIS).date_local, '1962-08-19T15:00:00');
  assert.strictEqual(resolveDates(wall('1974:06:15'), PARIS).date_local, '1974-06-15T12:00:00', 'date without a time');
});

test('clock-never-set dates are not capture dates', () => {
  const src = (str, extra) => resolveDates(wall(str, extra), { mtimeMs: Date.UTC(2024, 5, 1) }).date_source;
  assert.strictEqual(src('1970:01:01 00:00:00'), 'file');
  assert.strictEqual(src('1980:01:01 00:10:00', { ExposureTime: 0.01 }), 'file');
  assert.strictEqual(src('1980:01:01 00:00:00'), 'exif', 'a print dated "1980"');
});

test('an invalid DateTimeOriginal falls through to the next capture tag', () => {
  const r = resolveDates({ DateTimeOriginal: '0000:00:00 00:00:00', CreateDate: '2024:05:12 08:00:00', SubSecTimeDigitized: '5' }, TOKYO);
  assert.deepStrictEqual(pick(r), ['2024-05-12T08:00:00', '2024-05-11T23:00:00.500Z', '+09:00', 'country']);
  assert.strictEqual(r.date_source, 'exif');
});

test('Pixel file names are UTC', () => {
  const r = resolveDates({}, { fileName: 'PXL_20240512_230000123.jpg', ...TOKYO });
  assert.deepStrictEqual([r.date_local, r.date_taken], ['2024-05-13T08:00:00', '2024-05-12T23:00:00.000Z']);
});

test('localFromUtc', () => {
  assert.strictEqual(localFromUtc('2025-03-21T00:00:00.250Z', '+09:00'), '2025-03-21T09:00:00');
  assert.strictEqual(localFromUtc('2024-01-01T03:00:00.000Z', '-05:00'), '2023-12-31T22:00:00');
  assert.strictEqual(localFromUtc('2024-01-01T03:00:00.000Z', '+05:30'), '2024-01-01T08:30:00');
  assert.strictEqual(localFromUtc('2024-01-01T03:00:00.000Z', null), '2024-01-01T03:00:00');
  assert.strictEqual(localFromUtc(null, '+09:00'), null);
  assert.strictEqual(localFromUtc('nonsense', '+09:00'), null);
});

test('parseOffset rejects offsets no place uses', () => {
  for (const bad of ['+15:00', '-13:00', '+09:75', '+9:00']) assert.strictEqual(parseOffset(bad), null, bad);
});

test('the host zone is applied for the photo\'s own date', () => {
  const script = `
    const { fallbackDate, resolveDates } = require('./src/services/metadata');
    const f = (n, ms) => { const r = fallbackDate(n, ms); return [r.date_local, r.tz_offset, r.tz_source]; };
    const w = resolveDates({ DateTimeOriginal: '2024:07:15 12:00:00' });
    console.log(JSON.stringify({
      january: new Date(2024, 0, 15).getTimezoneOffset(),
      winter: f('a.jpg', Date.UTC(2024, 0, 15, 12)), summer: f('a.jpg', Date.UTC(2024, 6, 15, 12)),
      named: f('IMG_20240715_120000.jpg', 1), exif: [w.date_local, w.date_taken],
    }));`;
  const expected = {
    UTC: [0, '+00:00', '+00:00', '2024-01-15T12:00:00', '2024-07-15T12:00:00', '2024-07-15T12:00:00.000Z'],
    'America/New_York': [300, '-05:00', '-04:00', '2024-01-15T07:00:00', '2024-07-15T08:00:00', '2024-07-15T16:00:00.000Z'],
    'Asia/Tokyo': [-540, '+09:00', '+09:00', '2024-01-15T21:00:00', '2024-07-15T21:00:00', '2024-07-15T03:00:00.000Z'],
  };
  for (const [TZ, [january, winter, summer, winterLocal, summerLocal, exifUtc]] of Object.entries(expected)) {
    const out = JSON.parse(execFileSync(process.execPath, ['-e', script], {
      cwd: require('node:path').join(__dirname, '..'), env: { ...process.env, TZ }, encoding: 'utf8',
    }));
    assert.strictEqual(out.january, january, `TZ=${TZ} must take effect in the child process`);
    assert.deepStrictEqual(out.winter, [winterLocal, winter, 'host'], TZ);
    assert.deepStrictEqual(out.summer, [summerLocal, summer, 'host'], TZ);
    assert.deepStrictEqual(out.named, ['2024-07-15T12:00:00', summer, 'host'], TZ);
    assert.deepStrictEqual(out.exif, ['2024-07-15T12:00:00', exifUtc], TZ);
  }
});
