'use strict';

const { getDb, getMeta, setMeta } = require('../db/database');

/**
 * The user's own corrections to events: where one ends, what it is called, and which
 * photo represents it. They are stored against photos rather than against computed
 * groups, so they hold after rescans, after new photos arrive and at other zoom levels.
 *
 * Splits and merges are looked up by position in time. If the photo they were made at
 * is later hidden or deleted, the correction still falls in the same place.
 */

const PAD_MS = 60 * 60 * 1000; // so that short events overlap measurably
const MIN_OVERLAP = 0.5;
const TITLE_MAX = 200;

const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });
const ms = (iso) => new Date(iso).getTime();

/** First index in time-ordered `rows` at or after (t, id). */
function indexAt(rows, t, id = 0) {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].t < t || (rows[mid].t === t && rows[mid].id < id)) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * Apply splits and merges to `breaks`, where breaks[i] means "a group starts at row i".
 * A split counts at the zoom it was made at and closer, a merge at that zoom and wider.
 */
function applyEdits(db, rows, breaks, step) {
  const edits = db.prepare(
    'SELECT e.photo_id id, e.kind, e.step, e.from_at, p.date_taken FROM event_edits e JOIN photos p ON p.id = e.photo_id WHERE p.date_taken IS NOT NULL'
  ).all();
  const inForce = (e) => e.step == null || (e.kind === 'split' ? step <= e.step : step >= e.step);
  for (const e of edits.filter((x) => x.kind === 'merge' && inForce(x))) {
    const at = indexAt(rows, ms(e.date_taken), e.id);
    const from = e.from_at ? indexAt(rows, ms(e.from_at) + 1) : at;
    for (let i = Math.max(1, Math.min(from, at)); i <= at && i < rows.length; i++) breaks[i] = 0;
  }
  for (const e of edits.filter((x) => x.kind === 'split' && inForce(x))) {
    const at = indexAt(rows, ms(e.date_taken), e.id);
    if (at > 0 && at < rows.length) breaks[at] = 1;
  }
}

/** Names and covers by group index, for groups given as [{ t0, t1 }] in time order. */
function matchNames(db, spans, isCalendar) {
  const out = new Map();
  if (!spans.length) return out;
  const best = new Map();
  for (const m of db.prepare('SELECT * FROM event_meta WHERE start_at IS NOT NULL').all()) {
    if ((m.step >= 12) !== isCalendar) continue; // a trip's name is not the month's
    const a = ms(m.start_at) - PAD_MS;
    const b = ms(m.end_at) + PAD_MS;
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid].t1 + PAD_MS < a) lo = mid + 1; else hi = mid; }
    for (let i = lo; i < spans.length && spans[i].t0 - PAD_MS <= b; i++) {
      const s = spans[i].t0 - PAD_MS;
      const e = spans[i].t1 + PAD_MS;
      const overlap = (Math.min(b, e) - Math.max(a, s)) / (Math.max(b, e) - Math.min(a, s));
      if (overlap >= MIN_OVERLAP && overlap > (best.get(i) || 0)) { best.set(i, overlap); out.set(i, m); }
    }
  }
  return out;
}

/** Tell cached groupings and searches that events look different now. */
function touch(db) {
  setMeta(db, 'events_revision', Number(getMeta(db, 'events_revision') || 0) + 1);
}

/* --------------------------------- changes --------------------------------- */

// Required late: grouping reads events, and changing one starts from the current groups.
const grouping = () => require('./grouping');

function locate(photoId, opts) {
  const found = grouping().groupAround(Number(photoId), opts);
  if (!found) throw fail('PATH_NOT_FOUND', 'That event is no longer there. The timeline may have changed.', 404);
  return found;
}

function saveMeta(db, group, step, { title, cover }) {
  const old = group.meta;
  const next = {
    title: title === undefined ? (old ? old.title : null) : title,
    cover: cover === undefined ? (old ? old.cover_photo_id : null) : cover,
  };
  if (old) db.prepare('DELETE FROM event_meta WHERE photo_id = ? AND step = ?').run(old.photo_id, old.step);
  if (next.title == null && next.cover == null) return;
  db.prepare(`INSERT OR REPLACE INTO event_meta (photo_id, step, title, cover_photo_id, start_at, end_at)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(group.first.id, step, next.title, next.cover, group.first.date_taken, group.last.date_taken);
}

const change = (fn) => {
  const db = getDb();
  return db.transaction(() => { const r = fn(db); touch(db); return r; })();
};

/** Rename the event holding `photoId`, or set its cover. An empty title brings the automatic one back. */
function update(photoId, { title, coverPhotoId, ...opts }) {
  const group = locate(photoId, opts);
  const patch = {};
  if (title !== undefined) patch.title = String(title || '').trim().slice(0, TITLE_MAX) || null;
  if (coverPhotoId !== undefined) {
    if (coverPhotoId !== null && !group.ids.has(Number(coverPhotoId))) {
      throw fail('VALIDATION_ERROR', 'Choose a cover from the photos of this event.');
    }
    patch.cover = coverPhotoId === null ? null : Number(coverPhotoId);
  }
  change((db) => saveMeta(db, group, group.step, patch));
  return { groupId: group.id };
}

function requireEvents(group) {
  if (group.calendar) {
    throw fail('VALIDATION_ERROR', 'Months and years follow the calendar. Switch to Events or Trips to join or divide them.');
  }
}

/** Start a new event at `photoId`. */
function split(photoId, opts) {
  const group = locate(photoId, opts);
  requireEvents(group);
  if (group.first.id === Number(photoId)) throw fail('VALIDATION_ERROR', 'The event already starts with this photo.');
  change((db) => {
    // A merge made here earlier would otherwise be a leftover contradiction.
    db.prepare("DELETE FROM event_edits WHERE photo_id = ? AND kind = 'merge'").run(photoId);
    db.prepare("INSERT OR REPLACE INTO event_edits (photo_id, kind, step) VALUES (?, 'split', ?)").run(photoId, group.step);
  });
  keepName(group, group.first.id, opts);
  return { groupId: grouping().groupAround(Number(photoId), opts).id };
}

/** Join the event holding `photoId` with the one before it ('previous') or after it ('next'). */
function merge(photoId, direction, opts) {
  let later = locate(photoId, opts);
  let earlier;
  if (direction === 'next') { earlier = later; later = earlier.next && locate(earlier.next, opts); } else earlier = later.previous && locate(later.previous, opts);
  requireEvents(later || earlier);
  if (!earlier || !later) throw fail('VALIDATION_ERROR', 'There is no event to join on that side.');
  change((db) => {
    db.prepare("DELETE FROM event_edits WHERE photo_id = ? AND kind = 'split'").run(later.first.id);
    db.prepare("INSERT OR REPLACE INTO event_edits (photo_id, kind, step, from_at) VALUES (?, 'merge', ?, ?)")
      .run(later.first.id, later.step, earlier.last.date_taken);
    if (earlier.meta && later.meta) db.prepare('DELETE FROM event_meta WHERE photo_id = ? AND step = ?').run(later.meta.photo_id, later.meta.step);
  });
  keepName(earlier.meta ? earlier : later, earlier.first.id, opts);
  // `joinedAt` is where a split would undo this.
  return { groupId: grouping().groupAround(earlier.first.id, opts).id, joinedAt: later.first.id };
}

/** After an event changed size, re-attach the name it had to its new time span. */
function keepName(before, photoId, opts) {
  if (!before.meta) return;
  const now = grouping().groupAround(photoId, opts);
  const cover = before.meta.cover_photo_id;
  change((db) => saveMeta(db, { ...now, meta: before.meta }, now.step, { cover: now.ids.has(cover) ? cover : null }));
}

/** Drop every correction to the event holding `photoId`. */
function reset(photoId, opts) {
  const group = locate(photoId, opts);
  change((db) => {
    if (group.meta) db.prepare('DELETE FROM event_meta WHERE photo_id = ? AND step = ?').run(group.meta.photo_id, group.meta.step);
    db.prepare(`DELETE FROM event_edits WHERE photo_id IN (SELECT id FROM photos WHERE date_taken BETWEEN ? AND ?)`)
      .run(group.first.date_taken, group.last.date_taken);
  });
  return { groupId: grouping().groupAround(Number(photoId), opts).id };
}

/**
 * Photos got other dates; `moved` is id -> [before, after]. A name goes along with the photos it
 * was given to, and a join holds only if both its ends went along. Returns what restore() needs.
 */
function follow(db, moved) {
  const before = { meta: [], edits: [] };
  if (!moved.size) return before;
  const list = [...moved].sort((a, b) => (a[1][0] < b[1][0] ? -1 : 1));
  for (const m of db.prepare('SELECT * FROM event_meta WHERE start_at IS NOT NULL').all()) {
    const mine = list.filter(([, [from]]) => from >= m.start_at && from <= m.end_at).map(([, [, to]]) => to);
    if (!mine.length) continue;
    // Those that moved are no longer in the old span, unless they moved within it.
    const left = db.prepare("SELECT id FROM photos WHERE status = 'active' AND date_taken BETWEEN ? AND ?").pluck().all(m.start_at, m.end_at).filter((id) => !moved.has(id)).length;
    if (left > mine.length) continue;
    before.meta.push(m);
    db.prepare('UPDATE event_meta SET start_at = ?, end_at = ? WHERE photo_id = ? AND step = ?')
      .run(mine.reduce((a, b) => (b < a ? b : a)), mine.reduce((a, b) => (b > a ? b : a)), m.photo_id, m.step);
  }
  const went = new Map(list.map(([, [from, to]]) => [from, to]));
  for (const e of db.prepare("SELECT * FROM event_edits WHERE kind = 'merge' AND from_at IS NOT NULL").all()) {
    if (!moved.has(e.photo_id)) continue;
    before.edits.push(e);
    if (went.has(e.from_at)) db.prepare("UPDATE event_edits SET from_at = ? WHERE photo_id = ? AND kind = 'merge'").run(went.get(e.from_at), e.photo_id);
    else db.prepare("DELETE FROM event_edits WHERE photo_id = ? AND kind = 'merge'").run(e.photo_id);
  }
  return before;
}
function restore(db, { meta, edits }) {
  for (const m of meta) db.prepare('UPDATE event_meta SET start_at = ?, end_at = ? WHERE photo_id = ? AND step = ?').run(m.start_at, m.end_at, m.photo_id, m.step);
  for (const e of edits) db.prepare('INSERT OR REPLACE INTO event_edits (photo_id, kind, step, from_at) VALUES (?, ?, ?, ?)').run(e.photo_id, e.kind, e.step, e.from_at);
}

module.exports = { applyEdits, matchNames, update, split, merge, reset, indexAt, follow, restore };
