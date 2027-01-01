'use strict';

const { getDb } = require('../db/database');
const config = require('../config');
const search = require('../services/search');
const { library, facets } = require('../services/library');

/**
 * Read queries for the timeline grid and detail views.
 * Timeline uses keyset/cursor pagination on (date_taken, id) DESC
 * (plan/features.md Section 1) — no LIMIT/OFFSET.
 */

const PHOTO_COLS =
  'id, file_name, folder_name, date_taken, date_local, date_source, tz_offset, country_code, ' +
  'latitude, longitude, camera_make, camera_model, width, height, format, writable';

function buildFilters(q) {
  // "+": nearly every photo has a date, so an index is no use for that condition.
  const where = ["status = 'active'", '+date_taken IS NOT NULL', 'hidden = 0'];
  const params = {};
  // Calendar filters use the wall clock where the photo was taken. Written as a
  // prefix range ('~' sorts after every date character) so the index is usable.
  const onDate = (key, prefix) => {
    where.push(`date_local >= @${key} AND date_local < @${key}End`);
    params[key] = String(prefix);
    params[`${key}End`] = `${prefix}~`;
  };
  if (q.country) { where.push('country_code = @country'); params.country = q.country; }
  if (q.year) onDate('year', q.year);
  if (q.month) onDate('month', q.month);
  if (q.day) onDate('day', q.day);
  if (q.camera) { where.push('camera_model = @camera'); params.camera = q.camera; }
  if (q.cluster) { where.push('id IN (SELECT photo_id FROM photo_clusters WHERE cluster_id = @cluster)'); params.cluster = Number(q.cluster); }
  if (q.tag) { where.push('id IN (SELECT photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.name = @tag)'); params.tag = String(q.tag).toLowerCase(); }
  if (q.tagsAll) {
    const tags = String(q.tagsAll).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    tags.forEach((tg, i) => {
      where.push(`id IN (SELECT photo_id FROM photo_tags pt JOIN tags t ON t.id = pt.tag_id WHERE t.name = @tagAll${i})`);
      params[`tagAll${i}`] = tg;
    });
  }
  if (q.city) { where.push('city = @city'); params.city = String(q.city); }
  if (q.favorite) where.push('favorite = 1');
  if (q.album) { where.push('id IN (SELECT photo_id FROM album_photos WHERE album_id = @album)'); params.album = Number(q.album); }
  if (Array.isArray(q.ids)) { where.push('id IN (SELECT value FROM json_each(@ids))'); params.ids = JSON.stringify(q.ids.map(Number)); }
  if (q.q) { // what was typed in the search box
    const found = search.toSql(q.q);
    where.push(...found.where);
    Object.assign(params, found.params);
  }
  if (q.search) {
    where.push('(lower(file_name) LIKE @s OR lower(folder_name) LIKE @s)');
    params.s = '%' + String(q.search).toLowerCase() + '%';
  }
  return { where: where.join(' AND '), params };
}

function timeline(q = {}) {
  const db = getDb();
  const limit = Math.min(Number(q.limit) || config.server.PAGE_SIZE, 500);
  const { where, params } = buildFilters(q);

  let cursorClause = '';
  if (q.cursor) {
    const sep = String(q.cursor).lastIndexOf('|');
    params.cd = String(q.cursor).slice(0, sep);
    params.ci = Number(String(q.cursor).slice(sep + 1));
    cursorClause = ' AND (date_taken < @cd OR (date_taken = @cd AND id < @ci))';
  }

  const rows = db.prepare(
    `SELECT ${PHOTO_COLS} FROM photos WHERE ${where}${cursorClause} ` +
    `ORDER BY date_taken DESC, id DESC LIMIT @limit`
  ).all({ ...params, limit });

  let nextCursor = null;
  if (rows.length === limit) {
    const last = rows[rows.length - 1];
    nextCursor = `${last.date_taken}|${last.id}`;
  }
  return { photos: rows, nextCursor, count: rows.length };
}

function photoDetail(id) {
  const db = getDb();
  const photo = db.prepare('SELECT * FROM photos WHERE id = ?').get(id);
  if (!photo) return null;
  photo.tags = db
    // `type` is this photo's link origin, so the "folder" badge is per photo.
    .prepare('SELECT t.id, t.name, pt.source AS type FROM tags t JOIN photo_tags pt ON pt.tag_id = t.id WHERE pt.photo_id = ? ORDER BY t.name')
    .all(id);
  return photo;
}

function rollups(periodType) {
  const db = getDb();
  const rows = db
    .prepare('SELECT period_key, photo_count, countries_list, camera_models_counts FROM timeline_rollups WHERE period_type = ? ORDER BY period_key DESC')
    .all(periodType);
  return rows.map((r) => ({
    period_key: r.period_key,
    photo_count: r.photo_count,
    countries: JSON.parse(r.countries_list || '[]'),
    cameras: JSON.parse(r.camera_models_counts || '{}'),
  }));
}

function stats() {
  const db = getDb();
  const f = facets(db);
  const { rows } = library(db);
  let first = null;
  let last = null;
  for (const p of rows) {
    if (first === null || p.date_local < first) first = p.date_local;
    if (last === null || p.date_local > last) last = p.date_local;
  }
  const base = { total: f.total, geotagged: f.located, min_date: first, max_date: last };
  const countries = f.countries.map((c) => ({ code: c.name, n: c.count }));
  const cities = f.cities.slice(0, 200).map((c) => ({ name: c.name, code: c.code, n: c.count }));
  const cameras = f.cameras.map((c) => ({ model: c.name, n: c.count }));
  const years = f.years.map((y) => ({ year: y.name, n: y.count }));
  const folders = f.folders.slice(0, 200).map((x) => ({ name: x.name, n: x.count }));
  // Most-used tags first. `auto` marks tags with no user-added link (purely
  // folder-derived), so the UI can list the user's own tags ahead of them.
  const tags = db.prepare(
    "SELECT t.name, COUNT(*) n, (SUM(pt.source = 'manual') = 0) auto FROM tags t " +
    "JOIN photo_tags pt ON pt.tag_id = t.id JOIN photos p ON p.id = pt.photo_id " +
    "WHERE p.status='active' AND p.hidden=0 AND p.date_taken IS NOT NULL GROUP BY t.id ORDER BY auto ASC, n DESC, t.name ASC"
  ).all();
  const missing = db.prepare("SELECT COUNT(*) n FROM photos WHERE status='missing'").get().n;
  const favorites = db.prepare(`SELECT COUNT(*) FROM photos WHERE status = 'active' AND hidden = 0 AND favorite = 1`).pluck().get();
  return { ...base, missing, favorites, countries, cities, cameras, years, folders, tags };
}

/**
 * Calendar drill-down counts for the Date tab.
 *   - no year         -> { level:'years',  years:[{year,n}] }
 *   - year, no month  -> { level:'months', year, months:[{month:'YYYY-MM', n}] }
 *   - year + month    -> { level:'days',   year, month, days:[{day:'YYYY-MM-DD', n}] }
 */
function calendar({ year, month } = {}) {
  const db = getDb();
  const base = "FROM photos WHERE status='active' AND hidden=0 AND date_taken IS NOT NULL";

  if (!year) {
    const years = db.prepare(
      `SELECT substr(date_local,1,4) year, COUNT(*) n ${base} GROUP BY year ORDER BY year DESC`
    ).all();
    return { level: 'years', years };
  }

  if (!month) {
    const months = db.prepare(
      `SELECT substr(date_local,1,7) month, COUNT(*) n ${base} AND substr(date_local,1,4) = @year ` +
      `GROUP BY month ORDER BY month ASC`
    ).all({ year: String(year) });
    return { level: 'months', year: String(year), months };
  }

  // month is 'YYYY-MM'
  const days = db.prepare(
    `SELECT substr(date_local,1,10) day, COUNT(*) n ${base} AND substr(date_local,1,7) = @month ` +
    `GROUP BY day ORDER BY day ASC`
  ).all({ month: String(month) });
  return { level: 'days', year: String(year), month: String(month), days };
}

module.exports = { timeline, photoDetail, rollups, stats, buildFilters, calendar };
