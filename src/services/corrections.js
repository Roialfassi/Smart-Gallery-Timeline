'use strict';

const crypto = require('crypto');
const { getDb, getMeta, setMeta } = require('../db/database');
const events = require('./events');
const rollups = require('./rollups');
const places = require('./places');
const { cityForCoord } = require('./cities');
const { timed } = require('./when');

/**
 * Where and when photos were taken, said by the user. Their word stands in `photos` (placed = 1,
 * dated = 1), so that everything else simply reads it; what the file says is kept beside it in
 * photo_recorded, follows the file when it is read again (scanner.js), and can be brought back.
 * Files are never written to.
 */

const PLACE = ['latitude', 'longitude', 'country_code', 'city'];
const DATE = ['date_taken', 'date_local', 'tz_offset', 'tz_source', 'date_source'];
const ALL = [...PLACE, ...DATE];
const DAY_MS = 86400000;
const UNDO_STEPS = 20;
const IN = 'IN (SELECT value FROM json_each(@ids))';
const SET = { placed: PLACE, dated: DATE };

const fail = (message) => Object.assign(new Error(message), { errorCode: 'VALIDATION_ERROR', status: 400 });
const assign = (fields) => fields.map((f) => `${f} = @${f}`).join(', ');

/** The last changes, newest last: { token, db, rows, events }. Only for undo, so memory is enough. */
const done = [];

/** Groups, facets and Home are kept until this changes (signature.js). */
function touch(db) {
  setMeta(db, 'places_revision', Number(getMeta(db, 'places_revision') || 0) + 1);
  rollups.rebuildAll();
}

/**
 * Change the place (`flag` 'placed') or date ('dated') of photos. `next(row, i)` gets each photo
 * in time order and returns its new values, null to leave it, or 'recorded' for what the file says.
 */
function change(ids, flag, next) {
  const db = getDb();
  const fields = SET[flag];
  return db.transaction(() => {
    const list = JSON.stringify(ids);
    const rows = db.prepare(`SELECT id, placed, dated, ${ALL.join(', ')} FROM photos WHERE status = 'active' AND id ${IN} ORDER BY date_taken, id`).all({ ids: list });
    const recorded = new Map(db.prepare(`SELECT * FROM photo_recorded WHERE photo_id ${IN}`).all({ ids: list }).map((r) => [r.photo_id, r]));
    // Until the first change, the photo itself holds what the file says.
    const keep = db.prepare(`INSERT OR IGNORE INTO photo_recorded (photo_id, ${ALL.join(', ')}) SELECT id, ${ALL.join(', ')} FROM photos WHERE id = ?`);
    const write = db.prepare(`UPDATE photos SET ${assign(fields)}, ${flag} = @flag WHERE id = @id`);
    const before = [];
    const moved = new Map();
    rows.forEach((row, i) => {
      let to = next(row, i);
      if (!to || (to === 'recorded' && !row[flag])) return;
      const own = recorded.get(row.id) || row;
      const back = to === 'recorded' || (flag === 'placed' && to.latitude === null && own.latitude === null);
      if (back) to = flag === 'placed' && own.latitude !== null ? { ...own, city: cityForCoord(own.latitude, own.longitude, own.country_code) } : own;
      keep.run(row.id);
      write.run({ ...Object.fromEntries(fields.map((f) => [f, to[f]])), flag: back ? 0 : 1, id: row.id });
      before.push(row);
      if (flag === 'dated' && to.date_taken !== row.date_taken) moved.set(row.id, [row.date_taken, to.date_taken]);
    });
    if (!before.length) return { ids: [], undo: null };
    tidy(db, list);
    const event = events.follow(db, moved);
    touch(db);
    const token = crypto.randomUUID();
    done.push({ token, db, flag, rows: before, event });
    if (done.length > UNDO_STEPS) done.shift();
    return { ids: before.map((r) => r.id), undo: token };
  })();
}

/** What the file says needs no second copy where nothing else is said. */
function tidy(db, list) {
  db.prepare(`DELETE FROM photo_recorded WHERE photo_id ${IN} AND EXISTS (SELECT 1 FROM photos WHERE id = photo_id AND placed = 0 AND dated = 0)`).run({ ids: list });
}

/** Take a change back: everything is as it was before it. */
function undo(token) {
  const i = done.findIndex((d) => d.token === token);
  const db = getDb();
  if (i < 0 || done[i].db !== db) throw fail('That can’t be undone any more.');
  const [{ flag, rows, event }] = done.splice(i, 1);
  const fields = SET[flag];
  db.transaction(() => {
    const list = JSON.stringify(rows.map((r) => r.id));
    const keep = db.prepare(`INSERT OR IGNORE INTO photo_recorded (photo_id, ${ALL.join(', ')}) SELECT id, ${ALL.join(', ')} FROM photos WHERE id = ?`);
    const now = db.prepare('SELECT * FROM photo_recorded WHERE photo_id = ?');
    const write = db.prepare(`UPDATE photos SET ${assign(fields)}, ${flag} = @flag WHERE id = @id`);
    for (const r of rows) {
      // The file may have been read again since: then what it says now counts.
      const to = r[flag] ? r : now.get(r.id) || r;
      if (r[flag]) keep.run(r.id);
      write.run({ ...Object.fromEntries(fields.map((f) => [f, to[f]])), flag: r[flag], id: r.id });
    }
    tidy(db, list);
    events.restore(db, event);
    touch(db);
  })();
  return { ids: rows.map((r) => r.id) };
}

/* ----------------------------------- places ----------------------------------- */

/** Say where photos were taken. Those that have a place keep it unless `replace`. */
function setPlace(ids, place, { replace = false } = {}) {
  const at = places.resolve(place);
  const to = { latitude: at.latitude, longitude: at.longitude, country_code: at.code, city: at.whole ? null : at.city };
  const r = change(ids, 'placed', (row) => (replace || row.latitude === null ? to : null));
  return { ...r, kept: ids.length - r.ids.length, place: at };
}
/** The place is wrong and the right one isn't known. */
const removePlace = (ids) => change(ids, 'placed', (row) => (row.latitude === null ? null : { latitude: null, longitude: null, country_code: null, city: null }));
const recordedPlace = (ids) => change(ids, 'placed', () => 'recorded');

/* ------------------------------------ dates ----------------------------------- */

const local = (ms) => new Date(ms).toISOString().slice(0, 19);
const offsetMs = (tz) => { const m = /^([+-])(\d\d):(\d\d)$/.exec(tz || ''); return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60000 : 0; };
const LENGTH = { day: 10, month: 7, year: 4 };

/** Say on which day, in which month or in which year photos were taken. They keep their order. */
function setDate(ids, { precision, value }) {
  const text = String(value || '');
  const from = Date.parse(`${`${text}-01-01`.slice(0, 10)}T00:00:00Z`);
  const year = Number(text.slice(0, 4));
  if (!LENGTH[precision] || text.length !== LENGTH[precision] || !/^\d{4}(-\d\d){0,2}$/.test(text) || !Number.isFinite(from) ||
    local(from).slice(0, text.length) !== text || year < 1826 || year > new Date().getFullYear() + 1) throw fail('Choose a day, month or year that exists.');
  const db = getDb();
  const all = db.prepare(`SELECT id, date_local, tz_offset, tz_source, date_source FROM photos WHERE status = 'active' AND id ${IN} ORDER BY date_taken, id`).all({ ids: JSON.stringify(ids) });
  // One real day under a wrong date: the times of day are still right.
  const real = precision === 'day' && all.length > 0 && all.every((p) => timed(p.date_source) && p.date_local && p.date_local.slice(0, 10) === all[0].date_local.slice(0, 10));
  const start = precision === 'day' ? from + DAY_MS / 2 : from;
  const apart = Math.min(1000, Math.floor((DAY_MS / 3) / Math.max(1, all.length)));
  const tz = (all[0] && all[0].tz_offset) || '+00:00';
  const at = new Map(all.map((p, i) => [p.id, i]));
  return change(ids, 'dated', (row) => {
    const offset = real ? row.tz_offset || tz : tz;
    const wall = real ? from + (Date.parse(`${row.date_local.slice(0, 19)}Z`) % DAY_MS) : start + at.get(row.id) * apart;
    return { date_taken: new Date(wall - offsetMs(offset)).toISOString(), date_local: local(wall), tz_offset: offset, tz_source: row.tz_source, date_source: real ? 'user' : `user-${precision}` };
  });
}

/** The camera's clock was wrong: move all photos by the same time. */
function shiftDate(ids, by) {
  if (!Number.isFinite(by) || !Math.round(by)) throw fail('Choose how far the clock was off.');
  const ms = Math.round(by);
  return change(ids, 'dated', (row) => {
    const utc = Date.parse(row.date_taken) + ms;
    const wall = Date.parse(`${(row.date_local || row.date_taken).slice(0, 19)}Z`) + ms;
    const year = new Date(wall).getUTCFullYear();
    if (!(year >= 1826 && year <= new Date().getFullYear() + 1)) throw fail('That would move photos out of any real time.');
    return { date_taken: new Date(utc).toISOString(), date_local: local(wall), tz_offset: row.tz_offset, tz_source: row.tz_source, date_source: timed(row.date_source) ? 'user' : row.date_source };
  });
}

/** The date is wrong and the right one isn't known. The photos stay where they are, marked as such. */
const removeDate = (ids) => change(ids, 'dated', (row) => (row.date_source === 'user-none' ? null : { ...row, date_source: 'user-none' }));
const recordedDate = (ids) => change(ids, 'dated', () => 'recorded');

module.exports = { setPlace, removePlace, recordedPlace, setDate, shiftDate, removeDate, recordedDate, undo };
