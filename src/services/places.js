'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { getDb } = require('../db/database');
const { listCities, cityForCoord } = require('./cities');
const { countryName, countryForCoord, allCountryNames, isValidCoord } = require('./geocode');
const { haversine } = require('./spatial');
const { folderPhrase } = require('./naming');
const { library, home } = require('./library');
const { unsure, coarse } = require('./when');

/**
 * Places to choose from when the user says where photos were taken: by name, by a point on the
 * map, or suggested. Everything comes from the lists that come with the app, so it works offline.
 * A suggestion is only ever offered; corrections.js keeps what the user says.
 *
 * A place is { name, label, city, code, country, latitude, longitude }, with `whole` when it is a
 * country and nothing closer is known.
 */

const DAY_MS = 86400000;
const fail = (message) => Object.assign(new Error(message), { errorCode: 'VALIDATION_ERROR', status: 400 });
const fold = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

let folded = null; // [folded name, city], largest city first
let byName = null; // folded name -> largest city
function cities() {
  if (!folded || !folded.length) {
    folded = listCities().map((c) => [fold(c[0]), c]).sort((a, b) => b[1][4] - a[1][4]);
    byName = new Map();
    for (const [name, c] of folded) if (!byName.has(name)) byName.set(name, c);
  }
  return folded;
}
const labelOf = (city, code) => { const land = countryName(code); return !city ? land : !code || city === land ? city : `${city}, ${land}`; };
const shape = (c) => ({ name: c[0], city: c[0], code: c[1], country: countryName(c[1]), latitude: c[2], longitude: c[3], label: labelOf(c[0], c[1]) });

/** The middle of each country's largest piece of land, where photos of "somewhere in Greece" go. */
let middles = null;
function middle(code) {
  if (!middles) {
    middles = new Map();
    let countries = [];
    try { ({ countries } = JSON.parse(fs.readFileSync(path.join(config.paths.dataDir, 'countries.json'), 'utf8'))); } catch (_) { /* then its largest city */ }
    for (const c of countries) {
      let best = null;
      for (const ring of c.polys) {
        let [area, x, y] = [0, 0, 0];
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const k = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
          area += k; x += (ring[j][0] + ring[i][0]) * k; y += (ring[j][1] + ring[i][1]) * k;
        }
        if (area && (!best || Math.abs(area) > best.size)) best = { size: Math.abs(area), at: [y / (3 * area), x / (3 * area)] };
      }
      if (best && countryForCoord(...best.at) === c.iso) middles.set(c.iso, best.at);
    }
  }
  if (middles.has(code)) return middles.get(code);
  cities();
  const city = folded.find(([, c]) => c[1] === code);
  return city ? [city[1][2], city[1][3]] : null;
}
function whole(code) {
  const at = allCountryNames().has(code) ? middle(code) : null;
  return at && { name: countryName(code), city: null, code, country: countryName(code), latitude: Math.round(at[0] * 1e4) / 1e4, longitude: Math.round(at[1] * 1e4) / 1e4, label: countryName(code), whole: true };
}

/** Places for what was typed: "par", "paris, france", or a country, then its largest cities. */
function find(text, limit = 8) {
  const [head, tail] = String(text || '').slice(0, 100).split(',').map(fold);
  if (!head) return [];
  const names = [...allCountryNames()];
  const inTail = tail ? new Set(names.filter(([iso, name]) => fold(name).startsWith(tail) || iso.toLowerCase() === tail).map(([iso]) => iso)) : null;
  const lands = tail ? [] : names.filter(([, name]) => fold(name) === head || (head.length > 2 && fold(name).startsWith(head))).map(([iso]) => iso);
  const own = new Set(lands);
  const ranks = [[], [], []];
  for (const [name, c] of cities()) {
    if (inTail && !inTail.has(c[1])) continue;
    if (name === head) ranks[0].push(c);
    else if (name.startsWith(head)) ranks[1].push(c);
    else if (own.has(c[1]) || name.includes(` ${head}`)) ranks[2].push(c);
  }
  const whole_ = lands.slice(0, 3).map(whole).filter(Boolean);
  const exact = whole_.filter((w) => fold(w.name) === head);
  return [...exact, ...ranks[0].map(shape), ...whole_.filter((w) => !exact.includes(w)), ...ranks[1].map(shape), ...ranks[2].map(shape)].slice(0, limit);
}

/** What a request says ({ latitude, longitude } or { code, whole }) as a full place. */
function resolve(place) {
  const { latitude, longitude, code } = place || {};
  if (place && place.whole) {
    const w = whole(String(code || ''));
    if (!w) throw fail('Choose a place from the list.');
    return w;
  }
  if (typeof latitude !== 'number' || typeof longitude !== 'number' || !isValidCoord(latitude, longitude)) throw fail('Choose a place from the list or on the map.');
  const city = listCities().find((x) => x[2] === latitude && x[3] === longitude);
  if (city) return shape(city);
  const iso = countryForCoord(latitude, longitude);
  const name = cityForCoord(latitude, longitude, iso);
  return { name: name || countryName(iso) || 'This spot', city: name, code: iso, country: iso ? countryName(iso) : '', latitude, longitude, label: labelOf(name, iso) || `${latitude.toFixed(2)}, ${longitude.toFixed(2)}`, exact: true };
}

/** What a point on the map may mean: that very spot, the cities around it, or only its country. */
function near(latitude, longitude, reach = 60) {
  const here = resolve({ latitude, longitude });
  const around = [];
  for (const [, c] of cities()) {
    if (Math.abs(c[2] - latitude) > reach / 100) continue;
    const km = haversine(latitude, longitude, c[2], c[3]) / 1000;
    if (km <= reach) around.push({ ...shape(c), km: Math.round(km), score: Math.max(1, c[4]) / (1 + km / (reach / 6)) ** 2 });
  }
  around.sort((a, b) => b.score - a.score);
  const list = around.slice(0, 4).map(({ score, ...p }) => p); // eslint-disable-line no-unused-vars
  // At sea, or beside a border, the nearest city still says which country was meant.
  const code = here.code || (list[0] && list[0].code);
  return { here, cities: list, country: code ? whole(code) : null };
}

/** The city a folder seems to be named after, as a suggestion only. */
function guess(folder) {
  const phrase = folderPhrase(folder);
  if (!phrase) return null;
  cities();
  const words = fold(phrase.name).split(/[\s,]+/);
  // "Paris France", "London England Weekend": the longest beginning that is a city of some size.
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const hit = byName.get(words.slice(0, n).join(' '));
    if (hit && hit[4] >= 100) return shape(hit);
  }
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const name = words.slice(0, n).join(' ');
    const land = [...allCountryNames()].find(([, x]) => fold(x) === name);
    if (land) return whole(land[0]);
  }
  return null;
}

const MONTH = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** The date a folder is named after, as far as it says: { precision, value } or null. */
function guessDate(folder) {
  const text = String(folder || '');
  const full = /(?<!\d)((?:19|20)\d\d)[-_. ]?(0[1-9]|1[0-2])[-_. ]?(0[1-9]|[12]\d|3[01])(?!\d)/.exec(text);
  const real = full && !Number.isNaN(Date.parse(`${full[1]}-${full[2]}-${full[3]}`)) && new Date(`${full[1]}-${full[2]}-${full[3]}`).getUTCDate() === Number(full[3]);
  if (real) return { precision: 'day', value: `${full[1]}-${full[2]}-${full[3]}` };
  const year = /(?<!\d)(?:19|20)\d\d(?!\d)/.exec(text);
  const month = /(?<!\d)((?:19|20)\d\d)[-_. ](0[1-9]|1[0-2])(?!\d)/.exec(text);
  if (month) return { precision: 'month', value: `${month[1]}-${month[2]}` };
  if (!year || Number(year[0]) > new Date().getFullYear()) return null;
  const word = text.toLowerCase().match(/\p{L}+/gu) || [];
  const m = MONTH.findIndex((name) => word.some((w) => w === name || (w.length > 3 && { jan: 'january', feb: 'february', mar: 'march', apr: 'april', jun: 'june', jul: 'july', aug: 'august', sep: 'september', oct: 'october', nov: 'november', dec: 'december' }[name] || '').startsWith(w) && w.startsWith(name)));
  return m >= 0 ? { precision: 'month', value: `${year[0]}-${String(m + 1).padStart(2, '0')}` } : { precision: 'year', value: year[0] };
}

/** The place most of these library rows were taken in, if most agree: { place, count } or null. */
function mostly(rows) {
  const counts = new Map();
  for (const p of rows) { const key = `${p.city || ''}|${p.country_code || ''}`; const c = counts.get(key) || { n: 0, p }; c.n++; counts.set(key, c); }
  const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  if (!top || top.n < rows.length * 0.5) return null;
  const { city, country_code: code, latitude, longitude } = top.p;
  const listed = city && listCities().find((c) => c[0] === city && c[1] === code);
  return { count: top.n, place: listed ? shape(listed) : city || !code ? resolve({ latitude, longitude }) : whole(code) || resolve({ latitude, longitude }) };
}

/**
 * Where and when these photos may have been taken, best guess first, each with its reason.
 * @returns {{places: object[], when: {precision, value, folder}|null}}
 */
function suggest(ids) {
  const db = getDb();
  const { rows } = library(db);
  const wanted = new Set(ids);
  const mine = rows.filter((p) => wanted.has(p.id));
  const out = [];
  const offer = (place, why) => { if (place && !out.some((o) => o.label === place.label)) out.push({ ...place, why }); };
  if (!mine.length) return { places: [], when: null };

  const [from, to] = [mine[0].t, mine[mine.length - 1].t];
  const dated = mine.filter((p) => !unsure(p.date_source) && !coarse(p.date_source)).length > mine.length / 2;
  if (dated) {
    const located = rows.filter((p) => p.latitude !== null && !wanted.has(p.id) && !coarse(p.date_source) && p.t >= from - 2 * DAY_MS && p.t <= to + 2 * DAY_MS);
    const same = located.filter((p) => p.t >= from - DAY_MS / 4 && p.t <= to + DAY_MS / 4);
    const during = mostly(same);
    if (during) offer(during.place, `${during.count} other photo${during.count === 1 ? '' : 's'} from the same time`);
    const before = located.findLast((p) => p.t < from);
    const after = located.find((p) => p.t > to);
    for (const [p, words] of [[before, 'before'], [after, 'after']]) {
      const near_ = p && mostly([p]);
      if (near_) offer(near_.place, `You were there shortly ${words}`);
    }
  }
  const folders = new Map();
  for (const p of mine) folders.set(p.folder_name, (folders.get(p.folder_name) || 0) + 1);
  const [folder, n] = [...folders].sort((a, b) => b[1] - a[1])[0];
  const shared = folder && n >= mine.length * 0.6;
  if (shared) offer(guess(folder), `The folder is called “${folder}”`);
  const lives = home(db);
  if (lives) { const c = listCities().find((x) => x[0] === lives.city && x[1] === lives.country); if (c) offer(shape(c), 'Where you take most photos'); }
  const when = shared ? guessDate(folder) : null;
  return { places: out.slice(0, 4), when: when && { ...when, folder } };
}

module.exports = { find, resolve, near, guess, guessDate, suggest };
