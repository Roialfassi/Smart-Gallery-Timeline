'use strict';

const { getDb } = require('../db/database');
const config = require('../config');
const { haversine } = require('./spatial');
const { buildFilters } = require('../api/queries');
const { place: placeOf, dateRangeLabel } = require('./naming');
const { countryName } = require('./geocode');

const { library, home: findHome, awayFlags, matching, reset: resetLibrary } = require('./library');
const events = require('./events');

/**
 * Unified spatiotemporal grouping — the engine behind the zoomable Timeline view
 * (and the successor to the old fixed Moments + spatial-DBSCAN split).
 *
 * The catalog is a single chronological spine. Between each adjacent pair of
 * photos there is a boundary with two strengths: a TIME gap and (when both have
 * GPS) a SPATIAL jump. A *group* is a maximal run with no active boundary inside
 * it. A single "scale" slider sets the thresholds:
 *
 *   time       mode -> break when Δt > tau(scale)
 *   spacetime  mode -> break when Δt > tau(scale)  OR  Δd > delta(scale)
 *
 * Both tau and delta grow monotonically with scale, so widening only ever MERGES
 * neighbouring groups and narrowing only ever SPLITS them — the zoom never
 * reshuffles. tau/delta anchors + slider resolution live in config.grouping.
 *
 * The wide half of the slider follows the calendar instead: "Months" are months and
 * "Years" are years, however densely someone takes photos. In the narrow half a run
 * that never pauses (everyday photos at home) is cut at month ends.
 *
 * Groups are always worked out over the whole library and only then filtered. A trip
 * keeps its identity, name and corrections whichever of its photos are being shown.
 */

const PHOTO_COLS =
  'id, file_name, folder_name, date_taken, date_local, date_source, tz_offset, country_code, ' +
  'latitude, longitude, camera_make, camera_model, width, height, format, writable';

const MODES = new Set(['time', 'spacetime']);
// Share of a group's photos whose folders must name the same place before a
// time-mode group is titled with it instead of its dates.
const PLACE_TITLE_MIN_SHARE = 0.6;

/* ------------------------------ scale resolution -------------------------- */

const logLerp = (a, b, f) => Math.exp(Math.log(a) * (1 - f) + Math.log(b) * f);

/**
 * Map an integer slider step (0 = narrowest .. STEPS = widest) to concrete
 * thresholds plus the nearest named tier (for the snap label). Anchors are
 * spread evenly across the slider and log-interpolated between.
 */
function resolveScale(step) {
  const { TIERS, STEPS } = config.grouping;
  const s = Math.max(0, Math.min(STEPS, Number.isFinite(+step) ? +step : config.grouping.DEFAULT_STEP));
  const x = (s / STEPS) * (TIERS.length - 1); // position in tier-space [0, n-1]
  const i = Math.min(TIERS.length - 2, Math.floor(x));
  const f = x - i;
  return {
    step: s,
    tau: logLerp(TIERS[i].tau, TIERS[i + 1].tau, f),
    delta: logLerp(TIERS[i].delta, TIERS[i + 1].delta, f),
    tier: TIERS[Math.round(x)].name,
    calendar: x >= TIERS.length - 1.5 ? 'year' : x >= TIERS.length - 2.5 ? 'month' : null,
  };
}

/* ------------------------------ core segmentation ------------------------- */

/**
 * Split time-ordered `rows` into groups at the given thresholds (pure; no DB).
 * `rows` must be ascending by date and each carry a numeric `t` (epoch ms).
 * Spatial breaks compare against the last GPS-bearing photo (carry-forward), so
 * GPS-less shots inside a continuous stay don't fragment it.
 */
function segmentByScale(rows, { mode, tau, delta }) {
  const groups = [];
  let cur = null;
  let prevGeo = null; // last photo that had coordinates
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i];
    let brk = false;
    if (cur) {
      if (p.t - rows[i - 1].t > tau) brk = true;
      else if (mode === 'spacetime' && p.latitude != null && prevGeo) {
        if (haversine(prevGeo.latitude, prevGeo.longitude, p.latitude, p.longitude) > delta) brk = true;
      }
    }
    if (brk) cur = null;
    if (!cur) { cur = []; groups.push(cur); }
    cur.push(p);
    if (p.latitude != null) prevGeo = p;
  }
  return groups;
}

/* ------------------------------ summaries / labels ------------------------ */

function uniqueCountries(photos) {
  const seen = new Set();
  const out = [];
  for (const p of photos) {
    if (p.country_code && !seen.has(p.country_code)) { seen.add(p.country_code); out.push(p.country_code); }
  }
  return out;
}

function coverId(photos) {
  return (photos.find((p) => p.favorite) || photos.find((p) => p.latitude != null) || photos[0]).id;
}

/** Up to `n` representative photo ids sampled evenly across the run. */
function previewIds(photos, n = 5) {
  if (photos.length <= n) return photos.map((p) => p.id);
  const out = [];
  for (let i = 0; i < n; i++) out.push(photos[Math.round((i * (photos.length - 1)) / (n - 1))].id);
  return [...new Set(out)];
}

/** Centroid, bbox and travelled path length over a group's GPS photos. */
function geoSummary(photos) {
  let sLat = 0, sLon = 0, n = 0, km = 0, prev = null;
  let minLat = Infinity, minLon = Infinity, maxLat = -Infinity, maxLon = -Infinity;
  for (const p of photos) {
    if (p.latitude == null) continue;
    sLat += p.latitude; sLon += p.longitude; n++;
    minLat = Math.min(minLat, p.latitude); maxLat = Math.max(maxLat, p.latitude);
    minLon = Math.min(minLon, p.longitude); maxLon = Math.max(maxLon, p.longitude);
    if (prev) km += haversine(prev.latitude, prev.longitude, p.latitude, p.longitude) / 1000;
    prev = p;
  }
  if (!n) return { centroid: null, bbox: null, km: 0, geoCount: 0 };
  return {
    centroid: { lat: sLat / n, lon: sLon / n },
    bbox: [minLat, minLon, maxLat, maxLon],
    km: Math.round(km),
    geoCount: n,
  };
}

/**
 * The city or country a run of photos was mostly taken in: { name, city, country } or null.
 */
function whereabouts(photos) {
  const counts = new Map();
  let located = 0;
  for (const p of photos) {
    if (!p.country_code) continue;
    located++;
    for (const key of p.city ? [`${p.city}|${p.country_code}`, `|${p.country_code}`] : [`|${p.country_code}`]) {
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  const most = (isCity) => [...counts].filter(([k]) => (k[0] !== '|') === isCity).sort((a, b) => b[1] - a[1])[0];
  for (const hit of [most(true), most(false)]) {
    if (!hit || hit[1] < located * 0.6 || located < photos.length * 0.3) continue;
    const [city, country] = hit[0].split('|');
    const name = !city ? countryName(country) : city === countryName(country) ? city : `${city}, ${countryName(country)}`;
    return { name, city: city || null, country };
  }
  return null;
}

function makeCard(photos, scale, mode, home) {
  const last = photos[photos.length - 1];
  // Shown to people, so local to where the photos were taken; ordering uses UTC.
  const start = photos[0].date_local || photos[0].date_taken;
  const end = last.date_local || last.date_taken;
  const { name: folderPlace, share } = placeOf(photos);
  const geo = geoSummary(photos);
  const where = geo.geoCount ? whereabouts(photos) : null;
  // What the folder says beats the map ("Grandma's house"); the map beats "Area".
  const place = share >= PLACE_TITLE_MIN_SHARE || !where ? folderPlace : where.name;
  const away = !!(where && home && geo.centroid &&
    haversine(geo.centroid.lat, geo.centroid.lon, home.latitude, home.longitude) > 100000);
  const dateLabel = scale.calendar
    ? calendarLabel(start, scale.calendar)
    : dateRangeLabel(start, end, { latitude: geo.centroid ? geo.centroid.lat : null });
  // In space+time the place leads (qualified by dates in the sub-line). In time
  // mode the date range is the title unless the photos' folders clearly agree
  // on a place ("London England Weekend 2022" -> "London, United Kingdom") or
  // they were taken away from home.
  // Either way the group must be geotagged: without a location a folder word
  // is as likely "Phone Dump" or "Camera Roll" as a place.
  const named = !scale.calendar && geo.geoCount > 0 &&
    (mode === 'spacetime' || share >= PLACE_TITLE_MIN_SHARE || away);
  const days = Math.round((Date.parse(end.slice(0, 10)) - Date.parse(start.slice(0, 10))) / 86400000) + 1;
  return {
    id: `g${photos[0].id}`,
    title: named ? place : dateLabel,
    place,
    dateLabel,
    start,
    end,
    photoCount: photos.length,
    totalCount: photos.length,
    countries: uniqueCountries(photos),
    coverPhotoId: coverId(photos),
    previewIds: previewIds(photos),
    centroid: geo.centroid,
    bbox: geo.bbox,
    km: geo.km,
    isGeo: geo.geoCount > 0,
    isTrip: !scale.calendar && photos.length >= 5 && geo.geoCount > 0 && (away || (named && days > 1)),
    custom: false,
  };
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function calendarLabel(local, unit) {
  return unit === 'year' ? local.slice(0, 4) : `${MONTHS[Number(local.slice(5, 7)) - 1]} ${local.slice(0, 4)}`;
}

/* --------------------------------- library -------------------------------- */
/* Everything that depends only on which photos exist is worked out once: the rows,
 * then the groups for each (mode, step) in use. Filtering picks from those. */

const ENDLESS_MS = 45 * 24 * 3600e3;
const MAX_SCALES = 6;


/** Groups of the whole library at one zoom level: [{ from, to, card, meta }], oldest first. */
function groupsAt(db, mode, scale) {
  const lib = library(db);
  const key = `${mode}:${scale.step}`;
  const known = lib.scales.get(key);
  if (known) return known;
  const { rows } = lib;
  const breaks = new Uint8Array(rows.length + 1);
  let at = 0;
  const auto = segmentByScale(rows, { mode, tau: scale.calendar ? Infinity : scale.tau, delta: scale.delta });
  const unit = scale.calendar === 'year' ? 4 : 7;
  const month = (p) => p.date_local.slice(0, unit);
  // Leaving home or coming back ends a group even when photos are taken every day.
  const away = scale.calendar ? null : awayFlags(db);
  for (const run of auto) {
    breaks[at] = 1;
    if (away) for (let i = 1; i < run.length; i++) if (away[at + i] !== away[at + i - 1]) breaks[at + i] = 1;
    if (scale.calendar || run[run.length - 1].t - run[0].t > ENDLESS_MS) {
      for (let i = 1; i < run.length; i++) {
        if (month(run[i]) !== month(run[i - 1]) && !(away && away[at + i])) breaks[at + i] = 1;
      }
    }
    at += run.length;
  }
  if (!scale.calendar) events.applyEdits(db, rows, breaks, scale.step);

  const groups = [];
  for (let from = 0, i = 1; i <= rows.length; i++) {
    if (i < rows.length && !breaks[i]) continue;
    groups.push({ from, to: i, t0: rows[from].t, t1: rows[i - 1].t, card: null, meta: null });
    from = i;
  }
  for (const [i, meta] of events.matchNames(db, groups, !!scale.calendar)) groups[i].meta = meta;
  const home = findHome(db);
  for (const g of groups) {
    const photos = rows.slice(g.from, g.to);
    g.card = makeCard(photos, scale, mode, home);
    if (g.meta && g.meta.title) Object.assign(g.card, { title: g.meta.title, custom: true });
    if (g.meta && g.meta.cover_photo_id && photos.some((p) => p.id === g.meta.cover_photo_id)) {
      g.card.coverPhotoId = g.meta.cover_photo_id;
      g.card.customCover = true;
    }
  }
  lib.scales.set(key, groups);
  if (lib.scales.size > MAX_SCALES) lib.scales.delete(lib.scales.keys().next().value);
  return groups;
}

/** Ids passing the filters, or null when there are none and everything passes. */
function filteredIds(q, db) {
  const none = buildFilters({}).where;
  const { where, params } = buildFilters(q);
  return where === none ? null : matching(where, params, db);
}

/** Drop memoized state (tests; production self-invalidates via the signature). */
function _resetCache() { resetLibrary(); }

/* --------------------------------- public --------------------------------- */

/**
 * Build the full group list at a scale step, each group carrying its photos
 * (ascending) for the detail view. Newest group first.
 */
function buildGroups(q = {}, { mode = 'time', step } = {}) {
  if (!MODES.has(mode)) mode = 'time';
  const db = getDb();
  const scale = resolveScale(step);
  const all = groupsAt(db, mode, scale);
  const { rows } = library(db);
  const ids = filteredIds(q, db);
  const groups = [];
  let total = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const { from, to, card } = all[i];
    let photos = rows.slice(from, to);
    let shown = card;
    if (ids) {
      photos = photos.filter((p) => ids.has(p.id));
      if (!photos.length) continue;
      if (photos.length < to - from) {
        shown = {
          ...card,
          photoCount: photos.length,
          previewIds: previewIds(photos),
          coverPhotoId: ids.has(card.coverPhotoId) ? card.coverPhotoId : coverId(photos),
        };
      }
    }
    total += photos.length;
    groups.push({ ...shown, index: groups.length, photos });
  }
  return { mode, scale, total, count: groups.length, groups };
}

/** Cards only (drops per-group photo arrays) for the rail/spine. */
function listGroups(q = {}, opts = {}) {
  const r = buildGroups(q, opts);
  return {
    mode: r.mode,
    scale: r.scale,
    total: r.total,
    count: r.count,
    tiers: config.grouping.TIERS.map((t) => t.name),
    steps: config.grouping.STEPS,
    groups: r.groups.map(({ photos, ...card }) => card), // eslint-disable-line no-unused-vars
  };
}

/** Width over height as whole hundredths, limited so that panoramas stay usable. */
function shape(p) {
  return p.width > 0 && p.height > 0 ? Math.round(Math.min(3, Math.max(0.5, p.width / p.height)) * 100) : 150;
}

/**
 * Everything the photo grid needs to place every photo, and nothing else: parallel
 * lists of ids and shapes in display order, plus each group's card and its days as
 * [date, count]. About ten bytes a photo, so the whole library fits in one answer.
 *
 * `order` 'newest' puts the latest photo first; 'oldest' reads start to finish.
 * `group` limits the answer to one group.
 */
function layout(q = {}, { group, order = 'newest', ...opts } = {}) {
  const r = buildGroups(q, opts);
  const oldest = order === 'oldest';
  const list = group ? r.groups.filter((g) => g.id === group) : r.groups;
  if (oldest) list.reverse();
  const ids = [];
  const shapes = [];
  const favorites = [];
  const fav = new Set(getDb().prepare('SELECT id FROM photos WHERE favorite = 1').pluck().all());
  const cards = list.map(({ photos, ...card }) => {
    const days = [];
    for (let i = 0; i < photos.length; i++) {
      const p = photos[oldest ? i : photos.length - 1 - i];
      ids.push(p.id);
      shapes.push(shape(p));
      if (fav.has(p.id)) favorites.push(p.id);
      const day = (p.date_local || p.date_taken).slice(0, 10);
      const d = days[days.length - 1];
      if (d && d[0] === day) d[1]++; else days.push([day, 1]);
    }
    return { ...card, days };
  });
  return {
    mode: r.mode, step: r.scale.step, tier: r.scale.tier, calendar: r.scale.calendar, order: oldest ? 'oldest' : 'newest',
    tiers: config.grouping.TIERS.map((t) => t.name), steps: config.grouping.STEPS,
    total: ids.length, ids, shapes, favorites, groups: cards,
  };
}

/** Ascending photo list for one group, found by its stable id at this scale. */
function groupPhotos(q, id, opts = {}) {
  const r = buildGroups(q, opts);
  const g = r.groups.find((x) => x.id === id);
  if (!g) return null;
  return getDb().prepare(
    `SELECT ${PHOTO_COLS}, city, favorite FROM photos WHERE id IN (SELECT value FROM json_each(?)) ORDER BY date_taken ASC, id ASC`
  ).all(JSON.stringify(g.photos.map((p) => p.id)));
}

/** The unfiltered group containing a photo, with its neighbours, for changing events. */
function groupAround(photoId, { mode = 'time', step } = {}) {
  if (!MODES.has(mode)) mode = 'time';
  const db = getDb();
  const scale = resolveScale(step);
  const all = groupsAt(db, mode, scale);
  const { rows } = library(db);
  const at = rows.findIndex((r) => r.id === photoId);
  if (at < 0) return null;
  const i = all.findIndex((g) => at >= g.from && at < g.to);
  const g = all[i];
  return {
    id: g.card.id, step: scale.step, calendar: scale.calendar, meta: g.meta,
    first: rows[g.from], last: rows[g.to - 1],
    ids: new Set(rows.slice(g.from, g.to).map((r) => r.id)),
    previous: i > 0 ? rows[all[i - 1].from].id : null,
    next: i < all.length - 1 ? rows[all[i + 1].from].id : null,
  };
}

module.exports = { shape, buildGroups, listGroups, layout, groupPhotos, groupAround, resolveScale, segmentByScale, _resetCache };
