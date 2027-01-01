'use strict';

const { getDb } = require('../db/database');
const runtimePaths = require('../runtime-paths');
const { haversine } = require('./spatial');
const { catalogSignature, photosSignature } = require('./signature');

/**
 * The visible photos of the open project, in time order, read once and kept until they
 * change. Timeline, search, filters and Home all start from the same list; a single
 * pass over it is many times faster than a query for each of them.
 */

// Read by position in library() below: keep the two in step.
const COLS = 'id, date_taken, date_local, folder_name, country_code, city, latitude, longitude, width, height, camera_model, camera_make, favorite, date_source';
const AWAY_KM = 100;

let current = { key: null };

function library(db = getDb()) {
  const active = runtimePaths.getActive();
  const key = `${active ? active.sgDir : db.name}|${photosSignature(db)}`;
  if (current.key === key && current.db === db) return current;
  // Arrays are read about twice as fast as objects; the repeated strings are shared.
  const seen = new Map();
  const share = (s) => { if (s === null) return null; let v = seen.get(s); if (v === undefined) seen.set(s, v = s); return v; };
  const rows = [];
  for (const r of db.prepare(
    `SELECT ${COLS} FROM photos WHERE status = 'active' AND date_taken IS NOT NULL AND hidden = 0 ORDER BY date_taken ASC, id ASC`
  ).raw().iterate()) {
    rows.push({
      id: r[0], date_taken: r[1], date_local: r[2] || r[1], folder_name: share(r[3]), country_code: share(r[4]), city: share(r[5]),
      latitude: r[6], longitude: r[7], width: r[8], height: r[9], camera_model: share(r[10]), camera_make: share(r[11]),
      favorite: r[12], date_source: share(r[13]), t: Date.parse(r[1]),
    });
  }
  current = { key, db, rows, facets: null, home: undefined, away: null, scales: new Map() };
  return current;
}

/** How many photos each country, city, camera, folder and month has, most first. */
function facets(db) {
  const lib = library(db);
  if (lib.facets) return lib.facets;
  const maps = { countries: new Map(), cities: new Map(), cameras: new Map(), makes: new Map(), folders: new Map(), months: new Map() };
  const bump = (map, key) => { if (key) map.set(key, (map.get(key) || 0) + 1); };
  let located = 0;
  for (const p of lib.rows) {
    bump(maps.countries, p.country_code);
    if (p.city) bump(maps.cities, `${p.city}|${p.country_code || ''}`);
    bump(maps.cameras, p.camera_model);
    bump(maps.makes, p.camera_make);
    bump(maps.folders, p.folder_name);
    bump(maps.months, p.date_local.slice(0, 7));
    if (p.latitude !== null) located++;
  }
  const sorted = (map) => [...map].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1));
  const months = sorted(maps.months).sort((a, b) => (a.name < b.name ? 1 : -1));
  const years = new Map();
  for (const m of months) years.set(m.name.slice(0, 4), (years.get(m.name.slice(0, 4)) || 0) + m.count);
  lib.facets = {
    total: lib.rows.length, located, months,
    countries: sorted(maps.countries), cameras: sorted(maps.cameras), makes: sorted(maps.makes), folders: sorted(maps.folders),
    cities: sorted(maps.cities).map(({ name, count }) => ({ name: name.split('|')[0], code: name.split('|')[1] || null, count })),
    years: [...years].map(([name, count]) => ({ name, count })),
  };
  return lib.facets;
}

/**
 * Where the user seems to live: the city with photos on the most days, if it clearly
 * stands out. { city, country, latitude, longitude } or null.
 */
function home(db) {
  const lib = library(db);
  if (lib.home !== undefined) return lib.home;
  const days = new Map();
  const all = new Set();
  let lastKey = null; // photos of a day mostly share a city, so most repeats are neighbours
  for (const p of lib.rows) {
    if (!p.city) continue;
    const day = p.date_local.slice(0, 10);
    const key = `${p.city}|${p.country_code}`;
    if (lastKey === key + day) continue;
    lastKey = key + day;
    if (!days.has(key)) days.set(key, new Set());
    days.get(key).add(day);
    all.add(day);
  }
  const top = [...days].sort((a, b) => b[1].size - a[1].size)[0];
  lib.home = null;
  if (top && top[1].size >= 20 && top[1].size >= all.size * 0.3) {
    const [city, country] = top[0].split('|');
    const there = lib.rows.filter((p) => p.city === city && p.country_code === country && p.latitude !== null);
    const mean = (k) => there.reduce((n, p) => n + p[k], 0) / there.length;
    lib.home = { city, country, latitude: mean('latitude'), longitude: mean('longitude') };
  }
  return lib.home;
}

/**
 * For each row, 1 while the user was travelling. Photos without a location count as
 * being wherever the one before was. Null when no home is known.
 */
function awayFlags(db) {
  const lib = library(db);
  const h = home(db);
  if (!h) return null;
  if (lib.away) return lib.away;
  lib.away = new Uint8Array(lib.rows.length);
  let now = 0;
  lib.rows.forEach((p, i) => {
    if (p.latitude !== null) now = haversine(p.latitude, p.longitude, h.latitude, h.longitude) > AWAY_KM * 1000 ? 1 : 0;
    lib.away[i] = now;
  });
  return lib.away;
}

/**
 * Ids passing `where` (from buildFilters), as a Set. The last few answers are kept, so
 * that typing a search, counting it, previewing it and opening it look only once.
 */
const answers = new Map();
function matching(where, params, db = getDb()) {
  const active = runtimePaths.getActive();
  const key = `${active ? active.sgDir : db.name}|${catalogSignature(db)}|${where}|${JSON.stringify(params)}`;
  let ids = answers.get(key);
  if (!ids) {
    ids = new Set(db.prepare(`SELECT id FROM photos WHERE ${where}`).pluck().all(params));
    if (answers.size >= 8) answers.delete(answers.keys().next().value);
    answers.set(key, ids);
  }
  return ids;
}

const reset = () => { current = { key: null }; answers.clear(); };

module.exports = { library, matching, facets, home, awayFlags, reset };
