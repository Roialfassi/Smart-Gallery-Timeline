'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { haversine } = require('./spatial');
const { isValidCoord } = require('./geocode');

/**
 * Offline nearest-city lookup, so that photos can be found and named by city.
 *
 * The answer is the city people would say they were in, not the closest dot on the
 * map: a photo in Shibuya is in Tokyo. Each city within reach is therefore weighed
 * by its size against its distance.
 */

const CELL = 0.5; // degrees
const REACH_KM = 35;
const SCALE_KM = 5; // beyond this, distance starts to outweigh size
const LOOKUP_VERSION = 1;

let index = null;

function load() {
  if (index) return index;
  index = { version: 'none', cells: new Map(), all: [] };
  try {
    const data = JSON.parse(fs.readFileSync(path.join(config.paths.dataDir, 'cities.json'), 'utf8'));
    for (const c of data.cities) {
      const key = `${Math.floor(c[2] / CELL)},${Math.floor(c[3] / CELL)}`;
      if (!index.cells.has(key)) index.cells.set(key, []);
      index.cells.get(key).push(c);
    }
    index.all = data.cities;
    index.version = `${data.version}/${LOOKUP_VERSION}`;
  } catch (_) { /* without the list, photos simply have no city */ }
  return index;
}

/** Every city: [name, country code, latitude, longitude, thousands of people]. */
const listCities = () => load().all;

/** City name for a coordinate, or null when none is near. Only cities of `iso` count, if given. */
function cityForCoord(latitude, longitude, iso) {
  if (!isValidCoord(latitude, longitude)) return null;
  const { cells } = load();
  const row = Math.floor(latitude / CELL);
  const spanLat = REACH_KM / 111;
  const spanLon = spanLat / Math.max(0.1, Math.cos((latitude * Math.PI) / 180));
  const width = Math.ceil(spanLon / CELL);
  const columns = 360 / CELL;
  let best = null;
  let bestScore = 0;
  for (let r = row - 1; r <= row + 1; r++) {
    for (let d = -width; d <= width; d++) {
      let col = Math.floor(longitude / CELL) + d;
      if (col < -columns / 2) col += columns; else if (col >= columns / 2) col -= columns;
      for (const c of cells.get(`${r},${col}`) || []) {
        if (iso && c[1] !== iso) continue;
        const km = haversine(latitude, longitude, c[2], c[3]) / 1000;
        if (km > REACH_KM) continue;
        const score = Math.max(1, c[4]) / (1 + km / SCALE_KM) ** 2;
        if (score > bestScore) { bestScore = score; best = c[0]; }
      }
    }
  }
  return best;
}

const META_KEY = 'cities_version';

/** Fill in cities for a catalog made before they existed, or after the list changed. Returns how many changed. */
function refreshCities(db) {
  const { version } = load();
  if (version === 'none') return 0;
  const seen = db.prepare('SELECT value FROM meta WHERE key = ?').pluck().get(META_KEY);
  if (seen === version) return 0;
  let changed = 0;
  db.transaction(() => {
    const set = db.prepare('UPDATE photos SET city = ? WHERE id = ?');
    const known = new Map(); // photos cluster heavily, so most lookups repeat
    for (const p of db.prepare('SELECT id, latitude, longitude, country_code, city FROM photos WHERE latitude IS NOT NULL AND placed = 0').all()) {
      const key = `${p.latitude.toFixed(3)},${p.longitude.toFixed(3)},${p.country_code}`;
      if (!known.has(key)) known.set(key, cityForCoord(p.latitude, p.longitude, p.country_code));
      if (known.get(key) !== p.city) { set.run(known.get(key), p.id); changed++; }
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(META_KEY, version);
  })();
  return changed;
}

module.exports = { cityForCoord, listCities, refreshCities };
