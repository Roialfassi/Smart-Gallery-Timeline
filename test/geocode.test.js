'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const Database = require('better-sqlite3');
const geocode = require('../src/services/geocode');
const { countryForCoord, isLoaded } = require('../src/services/geocode');

test('the bundled country dataset loads', () => {
  assert.ok(isLoaded(), 'data/countries.json should be present and non-empty');
});

test('resolves well-known coordinates to ISO codes', () => {
  assert.strictEqual(countryForCoord(48.8566, 2.3522), 'FR');  // Paris
  assert.strictEqual(countryForCoord(35.6762, 139.6503), 'JP'); // Tokyo
  assert.strictEqual(countryForCoord(41.9028, 12.4964), 'IT');  // Rome
});

test('open ocean and bad input resolve to null', () => {
  assert.strictEqual(countryForCoord(0, -160), null);  // mid-Pacific
  assert.strictEqual(countryForCoord(null, null), null);
  assert.strictEqual(countryForCoord(NaN, NaN), null);
});

test('landmarks on coasts, in harbours, enclaves and microstates (SM-7, MP-5)', () => {
  const at = {
    'Golden Gate Bridge': [37.8199, -122.4783, 'US'], 'Statue of Liberty': [40.6892, -74.0445, 'US'],
    'Times Square': [40.758, -73.9855, 'US'], 'Miami Beach': [25.79, -80.13, 'US'], 'Key West': [24.5551, -81.78, 'US'],
    'Hong Kong Central': [22.2819, 114.1582, 'HK'], Shenzhen: [22.5431, 114.0579, 'CN'], Macau: [22.1974, 113.5409, 'MO'],
    Venice: [45.4342, 12.3388, 'IT'], Positano: [40.628, 14.485, 'IT'], Capri: [40.5507, 14.2426, 'IT'],
    Monaco: [43.7384, 7.4246, 'MC'], Nice: [43.6961, 7.2717, 'FR'], 'San Marino': [43.9356, 12.4473, 'SM'],
    'Vatican, St Peter\'s': [41.9022, 12.4539, 'VA'], 'Castel Sant\'Angelo': [41.9031, 12.4663, 'IT'],
    Maseru: [-29.3167, 27.4833, 'LS'], Istanbul: [41.0082, 28.9784, 'TR'], Santorini: [36.4618, 25.3753, 'GR'],
    Kastellorizo: [36.15, 29.59, 'GR'], Kas: [36.2, 29.64, 'TR'], Male: [4.1755, 73.5093, 'MV'],
    Gibraltar: [36.1408, -5.3536, 'GI'], 'La Linea': [36.168, -5.348, 'ES'], Taipei: [25.033, 121.5654, 'TW'],
    'Taveuni, across 180': [-16.85, -179.97, 'FJ'], Detroit: [42.3314, -83.0458, 'US'], Windsor: [42.3149, -83.0364, 'CA'],
  };
  for (const [name, [lat, lon, iso]] of Object.entries(at)) assert.strictEqual(countryForCoord(lat, lon), iso, name);
});

test('open sea, no-fix and impossible coordinates stay null', () => {
  for (const [lat, lon] of [[40, -40], [30, -140], [-30, 80], [-38, 160], [35.5, 18.5], [56, 3], [45.5, -5], [26, -90],
    [51.02, 1.55] /* mid Dover Strait: England and France equally near */, [0, 0], [91, 10], [10, 181], [-95, 200]]) {
    assert.strictEqual(countryForCoord(lat, lon), null, `${lat},${lon}`);
  }
});

test('names: the short everyday form, and not a breakaway region\'s', () => {
  assert.strictEqual(geocode.countryName('CY'), 'Cyprus');
  assert.strictEqual(geocode.countryName('SO'), 'Somalia');
  assert.strictEqual(geocode.countryName('TW'), 'Taiwan');
  assert.strictEqual(geocode.countryName('HK'), 'Hong Kong');
});

test('every zone in the table exists in this ICU', () => {
  const zones = new Set(Object.values(geocode.ONE_ZONE));
  for (const f of Object.values(geocode.MANY_ZONES)) {
    for (let lat = -60; lat < 80; lat += 5) for (let lon = -180; lon <= 180; lon += 4) zones.add(f(lat, lon).zone);
  }
  for (const timeZone of zones) assert.doesNotThrow(() => new Intl.DateTimeFormat('en', { timeZone }), timeZone);
});

test('lookups stay cheap', () => {
  const t = performance.now();
  for (let i = 0; i < 10000; i++) countryForCoord(50 + (i % 100) / 10, -10 + (i % 317) / 10);
  assert.ok(performance.now() - t < 5000, 'under 0.5 ms each, with a wide margin');
});

test('regeocodeAll upgrades a catalog once', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE photos (id INTEGER PRIMARY KEY, latitude REAL, longitude REAL, country_code TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO photos VALUES (1, -29.3167, 27.4833, 'ZA'), (2, 45.4342, 12.3388, NULL), (3, 0, 0, NULL),
      (4, NULL, NULL, NULL), (5, 48.8566, 2.3522, 'FR'), (6, 25.033, 121.5654, 'CN-TW');`);
  const r = geocode.regeocodeAll(db);
  assert.deepStrictEqual({ ...r, version: 0 }, { version: 0, skipped: false, checked: 5, changed: 3, cleared: 1 });
  assert.deepStrictEqual(db.prepare('SELECT country_code FROM photos ORDER BY id').pluck().all(), ['LS', 'IT', null, null, 'FR', 'TW']);
  assert.strictEqual(db.prepare('SELECT latitude FROM photos WHERE id = 3').pluck().get(), null);
  assert.strictEqual(geocode.regeocodeAll(db).skipped, true);
  assert.strictEqual(geocode.regeocodeAll(db, { force: true }).changed, 0);
  db.exec('DROP TABLE meta');
  assert.strictEqual(geocode.regeocodeAll(db).checked, 4, 'works without a meta table');
  db.close();
});
