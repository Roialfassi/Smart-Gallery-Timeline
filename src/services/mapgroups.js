'use strict';

const path = require('path');
const { getDb } = require('../db/database');
const grouping = require('./grouping');
const { library, matching } = require('./library');
const { buildFilters } = require('../api/queries');
const { dateRangeLabel } = require('./naming');
const { unsure, coarse } = require('./when');

/**
 * The groups in the strip under the map, oldest first, at five distances: everything, years,
 * months, trips and days. To look at (`apart`), the photos of a group that have no place form a
 * group of their own right after it, so there is one for the whole library, one for each month
 * and so on. To tag, a group stays whole and says which of its photos lack something.
 */

const LEVELS = { year: { mode: 'time', step: 20 }, month: { mode: 'time', step: 16 }, trip: { mode: 'trip', step: 8 } };
const span = (rows) => [rows[0].date_local, rows.reduce((end, p) => (p.date_local > end ? p.date_local : end), rows[0].date_local)];
const title = (rows) => grouping.coarseLabel(rows) || dateRangeLabel(...span(rows));
const tally = (rows, key) => { const m = new Map(); for (const p of rows) if (p[key]) m.set(p[key], (m.get(p[key]) || 0) + 1); return [...m].sort((a, b) => b[1] - a[1]).map(([k]) => k); };

function card(rows, more) {
  const located = rows.filter((p) => p.latitude !== null);
  const [start, end] = span(rows);
  const pool = located.length ? located : rows;
  return {
    title: title(rows), dateLabel: title(rows), start, end, count: rows.length, ids: rows.map((p) => p.id),
    noPlace: rows.filter((p) => p.latitude === null).map((p) => p.id),
    noDate: rows.filter((p) => unsure(p.date_source)).map((p) => p.id),
    countries: tally(rows, 'country_code'), cities: tally(rows, 'city').slice(0, 3),
    cover: (pool.find((p) => p.favorite) || pool[pool.length >> 1]).id, ...more,
  };
}

/** Photos whose date isn't known, by the folder they are in: nothing else says what belongs together. */
function undated(rows) {
  const list = rows.filter((p) => unsure(p.date_source));
  const where = new Map(getDb().prepare('SELECT id, file_path FROM photos WHERE id IN (SELECT value FROM json_each(?))').raw().all(JSON.stringify(list.map((p) => p.id))));
  const folders = new Map();
  for (const p of list) { const dir = path.dirname(where.get(p.id)); if (!folders.has(dir)) folders.set(dir, []); folders.get(dir).push(p); }
  return [...folders].map(([dir, photos]) => card(photos, { id: `f${photos[0].id}`, title: path.basename(dir), folder: dir })).sort((a, b) => b.count - a.count);
}

/**
 * @param {{q?:string, ids?:number[]}} filter which photos
 * @param {{by:string, apart?:boolean, need?:string}} options `need` 'date' lists only photos without a real date
 */
function groups(filter, { by = 'trip', apart = false, need } = {}) {
  const db = getDb();
  const none = buildFilters({}).where;
  const { where, params } = buildFilters(filter);
  const ids = where === none ? null : matching(where, params, db);
  const rows = ids ? library(db).rows.filter((p) => ids.has(p.id)) : library(db).rows;
  const result = { total: rows.length, located: rows.filter((p) => p.latitude !== null).length, noDate: rows.filter((p) => unsure(p.date_source)).length, by, groups: [] };
  if (!rows.length) return result;
  if (need === 'date') return { ...result, groups: undated(rows) };

  let list; // [{ rows, more }]
  if (by === 'all') list = [{ rows, more: { id: 'all', ...(rows.length > 1 && { title: ids ? 'All of these photos' : 'All photos' }) } }];
  else if (by === 'day') {
    const days = new Map();
    for (const p of rows) { const day = `${p.date_local.slice(0, 10)}${coarse(p.date_source) || ''}`; if (!days.has(day)) days.set(day, []); days.get(day).push(p); }
    list = [...days].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, photos]) => ({ rows: photos, more: { id: `d${day}` } }));
  } else {
    const level = LEVELS[by] || LEVELS.trip;
    list = grouping.buildGroups(filter, level).groups.reverse().map(({ photos, id, title: t, dateLabel, custom, customCover, coverPhotoId }) =>
      ({ rows: photos, more: { id, title: t, dateLabel, custom, at: photos[0].id, ...(customCover && { cover: coverPhotoId }) } }));
  }
  for (const g of list) {
    const open = apart ? g.rows.filter((p) => p.latitude === null) : [];
    if (!open.length) { result.groups.push(card(g.rows, g.more)); continue; }
    if (open.length < g.rows.length) result.groups.push(card(g.rows.filter((p) => p.latitude !== null), { ...g.more, mixed: open.length }));
    const { cover, ...more } = g.more; // eslint-disable-line no-unused-vars
    result.groups.push(card(open, { ...more, id: `${g.more.id}-open`, open: true, mixed: g.rows.length - open.length }));
  }
  return result;
}

module.exports = { groups };
