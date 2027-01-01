'use strict';

const { getDb } = require('../db/database');
const grouping = require('./grouping');
const { countryName } = require('./geocode');
const { HOLIDAYS } = require('./search');
const { library } = require('./library');
const { folderPhrase } = require('./naming');
const { coarse } = require('./when');

/**
 * The Home page: photographs worth seeing again. Everything is chosen from the local
 * catalog, and the choice is stable for a day, so the page doesn't shuffle on every visit.
 *
 * Whatever the user hides from memories stays in the library but never appears here:
 * a single photo ('photo', id), a stretch of time ('range', 'from/to'), or a whole
 * section ('section', name).
 */

const SECTIONS = ['onThisDay', 'trips', 'forgotten', 'favorites', 'recent', 'yearInReview', 'places', 'collections', 'storyOffer', 'ideas', 'highlights', 'everyYear'];
const TRIP_STEP = 8;
const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });

function hides(db = getDb()) {
  const list = db.prepare('SELECT kind, key FROM memory_hides ORDER BY kind, key').all();
  return {
    list,
    sections: new Set(list.filter((h) => h.kind === 'section').map((h) => h.key)),
    ranges: list.filter((h) => h.kind === 'range').map((h) => h.key.split('/')),
  };
}

const RANGE = /^\d{4}-\d\d-\d\d\/\d{4}-\d\d-\d\d$/;

function checkHide(kind, key) {
  const text = String(key);
  const ok = (kind === 'photo' && /^\d+$/.test(text)) || (kind === 'range' && RANGE.test(text)) ||
    (kind === 'section' && SECTIONS.includes(text));
  if (!ok) throw fail('VALIDATION_ERROR', 'That cannot be hidden from memories.');
  return text;
}

function hide(kind, key) {
  getDb().prepare('INSERT OR IGNORE INTO memory_hides (kind, key) VALUES (?, ?)').run(kind, checkHide(kind, key));
}
function unhide(kind, key) {
  getDb().prepare('DELETE FROM memory_hides WHERE kind = ? AND key = ?').run(String(kind), String(key));
}

/** Small repeatable random generator, so that a day always gives the same choices. */
function seeded(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

function pick(list, n, random) {
  const pool = list.slice();
  const out = [];
  while (pool.length && out.length < n) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return out;
}

/** Up to `n` items spread evenly over a list. */
const spread = (list, n) => (list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]));

const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function home({ now = new Date() } = {}) {
  const db = getDb();
  const hidden = hides(db);
  const today = iso(now);
  const thisYear = today.slice(0, 4);
  const random = seeded(today);
  const hiddenPhotos = new Set(hidden.list.filter((h) => h.kind === 'photo').map((h) => Number(h.key)));
  const inRange = (from, to) => hidden.ranges.some(([a, b]) => from.slice(0, 10) <= b && to.slice(0, 10) >= a);
  const shown = (p) => !hiddenPhotos.has(p.id) && !inRange(p.date_local, p.date_local);
  const all = library(db).rows;
  const rows = hidden.ranges.length || hiddenPhotos.size ? all.filter(shown) : all; // oldest first

  const result = { today, total: rows.length, sections: {}, hidden: hidden.list };
  if (!rows.length) return result;
  const s = result.sections;
  const want = (name) => !hidden.sections.has(name);
  const idsOf = (list) => list.map((p) => p.id);
  const newestFirst = (list) => list.slice().reverse();
  const lovedFirst = (list) => [...list.filter((p) => p.favorite), ...list.filter((p) => !p.favorite)];
  const card = (g) => {
    const previews = g.previewIds.filter((id) => !hiddenPhotos.has(id));
    return {
      groupId: g.id, title: g.title, dateLabel: g.dateLabel, start: g.start, end: g.end, photoCount: g.photoCount,
      countries: g.countries, km: g.km, isGeo: g.isGeo, previewIds: previews,
      coverPhotoId: hiddenPhotos.has(g.coverPhotoId) ? previews[0] : g.coverPhotoId,
    };
  };

  // One pass sorts the photos into everything the sections below ask for.
  const days = new Map();
  const years = new Map();
  const countries = new Map();
  const cities = new Map();
  const summers = new Map();
  const holidays = HOLIDAYS.map((h) => ({ h, list: [] }));
  const favorites = [];
  const put = (map, key, p) => { const list = map.get(key); if (list) list.push(p); else map.set(key, [p]); };
  for (const p of rows) {
    const year = p.date_local.slice(0, 4);
    const md = p.date_local.slice(5, 10);
    // Photos of which only the month or year is known belong to no day, and the latter to no season.
    const known = coarse(p.date_source);
    if (!known && p.date_source !== 'user-none') put(days, md, p);
    put(years, year, p);
    if (p.country_code) put(countries, p.country_code, p);
    if (p.city) put(cities, p.city, p);
    if (p.favorite) favorites.push(p);
    if (known) continue;
    if (md >= '06' && md < '09' && !(p.latitude < 0)) put(summers, year, p);
    for (const { h, list } of holidays) if (h.from <= h.to ? md >= h.from && md <= h.to : md >= h.from || md <= h.to) list.push(p);
  }

  if (want('onThisDay')) {
    // The very day if possible, otherwise the days around it.
    for (const around of [0, 3]) {
      const found = [];
      for (let d = -around; d <= around; d++) {
        found.push(...(days.get(iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() + d)).slice(5)) || []));
      }
      const past = new Map();
      for (const p of found) if (p.date_local.slice(0, 4) < thisYear) put(past, p.date_local.slice(0, 4), p);
      if (!past.size) continue;
      s.onThisDay = {
        exact: around === 0,
        years: [...past].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([year, list]) => ({
          year, yearsAgo: Number(thisYear) - Number(year), count: list.length,
          from: list[0].date_local.slice(0, 10), to: list[list.length - 1].date_local.slice(0, 10),
          ids: idsOf(spread(lovedFirst(newestFirst(list)), 12)),
        })),
      };
      break;
    }
  }

  const groups = grouping.listGroups({}, { mode: 'time', step: TRIP_STEP }).groups
    .filter((g) => !inRange(g.start, g.end) && g.previewIds.some((id) => !hiddenPhotos.has(id)));
  const trips = groups.filter((g) => g.isTrip).sort((a, b) => (a.start < b.start ? 1 : -1));
  if (want('trips') && trips.length) s.trips = trips.slice(0, 8).map(card);
  // Without places there are no trips; days with many photos were special too.
  const big = groups.filter((g) => !g.isTrip && g.photoCount >= 12).sort((a, b) => b.photoCount - a.photoCount).slice(0, 8)
    .sort((a, b) => (a.start < b.start ? 1 : -1)).map(card);
  if (want('highlights') && trips.length < 4 && big.length) s.highlights = big;
  // Offered until the first story is made or the offer is turned down.
  const candidates = s.trips || big;
  if (candidates.length && want('storyOffer') && !db.prepare('SELECT 1 FROM stories LIMIT 1').get()) {
    result.storyOffer = candidates.find((t) => t.photoCount >= 20) || [...candidates].sort((a, b) => b.photoCount - a.photoCount)[0];
  }
  if (want('ideas')) s.ideas = { ids: idsOf(pick(favorites.length >= 8 ? favorites : rows, 8, random)), event: candidates[0] || null, located: rows.some((p) => p.latitude !== null) };

  if (want('everyYear')) {
    // The same month in different years, this month if possible.
    const months = new Map();
    for (const p of rows) { if (coarse(p.date_source) === 'year') continue; const m = p.date_local.slice(5, 7); if (!months.has(m)) months.set(m, new Map()); put(months.get(m), p.date_local.slice(0, 4), p); }
    const now_ = today.slice(5, 7);
    const best = [...months].filter(([, y]) => y.size >= 3).sort((a, b) => (b[0] === now_) - (a[0] === now_) || b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))[0];
    if (best) {
      s.everyYear = { month: best[0], years: [...best[1]].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 12)
        .map(([year, list]) => ({ year, count: list.length, coverPhotoId: pick(list.some((p) => p.favorite) ? list.filter((p) => p.favorite) : list, 1, random)[0].id, query: `${year}-${best[0]}` })) };
    }
  }

  if (want('forgotten')) {
    // Good-sized moments from more than a year ago that are not already on the page.
    const yearAgo = `${Number(thisYear) - 1}${today.slice(4)}`;
    const onPage = new Set([...(s.trips || []), ...(s.highlights || [])].map((t) => t.groupId));
    const old = groups.filter((g) => g.end.slice(0, 10) < yearAgo && g.photoCount >= 6 && !onPage.has(g.id));
    if (old.length) s.forgotten = pick(old, 4, random).map(card);
  }

  if (want('favorites') && favorites.length) s.favorites = { ids: idsOf(newestFirst(favorites).slice(0, 12)), count: favorites.length };

  if (want('recent')) {
    // A few more than needed, in case some are hidden.
    const visible = new Set(idsOf(rows));
    const latest = db.prepare('SELECT id, added_at FROM photos WHERE added_at IS NOT NULL ORDER BY added_at DESC, id DESC');
    const ids = [];
    let addedAt = null;
    for (const r of latest.iterate()) {
      if (!visible.has(r.id)) continue;
      addedAt = addedAt || r.added_at;
      if (ids.push(r.id) === 12) break;
    }
    if (ids.length) s.recent = { ids, addedAt };
  }

  if (want('yearInReview')) {
    const list = [...years].filter(([, photos]) => photos.length >= 8).map(([y]) => y).sort().reverse();
    // In December the year is worth looking back on; before that, last year is.
    const year = now.getMonth() === 11 ? list[0] : list.find((y) => y < thisYear) || list[0];
    if (year) {
      const photos = years.get(year);
      const months = new Map();
      for (const p of photos) put(months, p.date_local.slice(5, 7), p);
      const each = Math.max(1, Math.ceil(24 / months.size));
      s.yearInReview = {
        year, years: list, count: photos.length,
        countries: [...new Set(photos.map((p) => p.country_code).filter(Boolean))],
        cities: new Set(photos.map((p) => p.city).filter(Boolean)).size,
        trips: trips.filter((t) => t.start.startsWith(year)).length,
        ids: [...months.values()].flatMap((month) => {
          const loved = month.filter((p) => p.favorite);
          return idsOf(loved.length >= each ? spread(loved, each) : spread(month, each));
        }),
      };
    }
  }

  if (want('places') && countries.size) {
    s.places = [...countries].sort((a, b) => b[1].length - a[1].length).slice(0, 24).map(([code, list]) => ({
      code, count: list.length, cities: new Set(list.map((p) => p.city).filter(Boolean)).size,
      coverPhotoId: (list.find((p) => p.favorite) || list[0]).id, name: countryName(code), query: countryName(code),
    }));
  }

  if (want('collections')) {
    const out = [];
    const suggest = (title, query, min, list) => {
      if (list.length < min || list.length === rows.length) return;
      out.push({ title, query, count: list.length, previewIds: idsOf(spread(lovedFirst(newestFirst(list)), 4)) });
    };
    for (const { h, list } of holidays) suggest(h.label, h.names[0], 4, list);
    for (const [year, list] of [...summers].reverse().filter(([, l]) => l.length >= 8).slice(0, 2)) suggest(`Summer ${year}`, `summer ${year}`, 8, list);
    const byId = new Map(rows.map((p) => [p.id, p]));
    const tagged = new Map();
    for (const [name, id] of db.prepare(`SELECT t.name, pt.photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id
      WHERE pt.source = 'manual' ORDER BY pt.photo_id`).raw().iterate()) if (byId.has(id)) put(tagged, name, byId.get(id));
    for (const [name, list] of [...tagged].sort((a, b) => b[1].length - a[1].length).slice(0, 4)) {
      suggest(name[0].toUpperCase() + name.slice(1), `tag:"${name}"`, 4, list);
    }
    const yearsIn = (list) => new Set(list.map((p) => p.date_local.slice(0, 4))).size;
    const best = [...cities].filter(([, l]) => l.length >= 6).map(([city, list]) => ({ city, list, n: yearsIn(list) }))
      .sort((a, b) => b.n - a.n || b.list.length - a.list.length).slice(0, 4);
    for (const { city, list, n } of best) suggest(n > 1 ? `${city} over the years` : `Best of ${city}`, city, 6, list);
    if (!best.length) {
      // Without cities, the user's own folders say what photos are about.
      const sizes = new Map();
      for (const p of rows) sizes.set(p.folder_name, (sizes.get(p.folder_name) || 0) + 1);
      const names = [...sizes].sort((a, b) => b[1] - a[1]).filter(([f]) => f && folderPhrase(f)).slice(0, 6).map(([f]) => f);
      const found = names.map((name) => ({ name, list: rows.filter((p) => p.folder_name && p.folder_name.toLowerCase().includes(name.toLowerCase())) }));
      for (const { name, list } of found.sort((a, b) => b.list.length - a.list.length).slice(0, 4)) suggest(folderPhrase(name).name, `folder:"${name.replace(/"/g, '')}"`, 6, list);
    }
    if (out.length) s.collections = out.slice(0, 8);
  }
  return result;
}

/** Events with enough photos for a good story: trips first, then the largest. */
function storyIdeas(limit = 24) {
  const hidden = hides();
  return grouping.listGroups({}, { mode: 'time', step: TRIP_STEP }).groups
    .filter((g) => g.photoCount >= 10 && !hidden.ranges.some(([a, b]) => g.start.slice(0, 10) <= b && g.end.slice(0, 10) >= a))
    .sort((a, b) => b.isTrip - a.isTrip || b.photoCount - a.photoCount).slice(0, limit)
    .map((g) => ({ groupId: g.id, title: g.title, dateLabel: g.dateLabel, photoCount: g.photoCount, coverPhotoId: g.coverPhotoId }));
}

module.exports = { home, storyIdeas, hides, hide, unhide, SECTIONS };
