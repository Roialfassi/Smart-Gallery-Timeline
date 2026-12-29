'use strict';

const path = require('path');
const { getDb } = require('../db/database');
const config = require('../config');
const { countryName, isValidCoord } = require('./geocode');
const { haversine } = require('./spatial');
const curation = require('./analysis/curation');
const { fail, normalizeOptions, cleanText, layout, estimateBytes, FPS } = require('./video/options');
const { localDate, formatDate, formatRange, joinNames, defaultTitle, videoFileName } = require('./video/captions');

/**
 * Stories: a set of photos turned into an ordered list of scenes that can be edited,
 * previewed and made into a video. The app proposes; everything it proposed can be changed.
 *
 * A story is one JSON document:
 *   options  length (seconds), aspect, quality, transition, motion, background, captions, musicPath
 *   scenes   { id, type: title | chapter | photo | map | closing, seconds, photo?, heading?, sub?, caption?, note? }
 *   source   ids of the photos it was made from, for suggesting others
 *   edited   true once the user has changed something, so that the app stops rearranging it
 */

const MAX_SOURCE = 20000;
const MAX_SCENES = 1000;
const TYPES = ['title', 'chapter', 'photo', 'map', 'closing'];
const TRANSITIONS = ['crossfade', 'dip', 'cut'];
const LENGTHS = { highlights: 30, recap: 60, travel: 180 };
const invalid = (m) => fail('VALIDATION_ERROR', m, { status: 400 });

/* ------------------------------------ words ------------------------------------- */

const dayOf = (p) => (p.date_local || p.date_taken || '').slice(0, 10);
const placeOf = (p) => p.city || (p.country_code ? countryName(p.country_code) : null);

/** Titles to choose from, most fitting first. */
function titles(rows, given) {
  const dates = rows.map(localDate);
  const days = [...new Set(rows.map(dayOf).filter(Boolean))].sort();
  const span = days.length ? Math.round((Date.parse(days[days.length - 1]) - Date.parse(days[0])) / 86400000) + 1 : 0;
  const tally = (key) => {
    const n = new Map();
    for (const p of rows) { const v = key(p); if (v) n.set(v, (n.get(v) || 0) + 1); }
    return [...n].sort((a, b) => b[1] - a[1]).filter(([, c]) => c >= rows.length * 0.04).map(([v]) => v);
  };
  const cities = tally((p) => p.city);
  const countries = tally((p) => p.country_code).map(countryName);
  const place = cities.length === 1 ? cities[0] : countries.length ? joinNames(countries) : null;
  const first = days.length && new Date(`${days[0]}T12:00:00Z`).getUTCDay();
  const time = span === 1 ? 'A day' : span <= 4 && (first === 5 || first === 6) ? 'A weekend' : span >= 6 && span <= 8 ? 'A week' : span <= 31 && span > 1 ? `${span} days` : null;
  return [...new Set([
    given && cleanText(given).slice(0, 80),
    place && time && `${time} in ${place}`,
    cities.length > 1 && cities.length <= 4 && joinNames(cities),
    place,
    defaultTitle([], dates),
  ].filter(Boolean))].slice(0, 4);
}

/** Consecutive photos of one place, or of one day where nothing has a place. */
function chapters(rows, most) {
  const cities = new Set(rows.map((p) => p.city).filter(Boolean));
  const located = rows.filter(placeOf).length > rows.length * 0.4;
  // Within one city days say more than its name; across many, the country does.
  const key = located && cities.size > 1 ? placeOf : located && !cities.size ? placeOf : dayOf;
  let list = [];
  let last = null;
  for (const p of rows) {
    const k = key(p) || last;
    if (!list.length || (k !== last && k !== null)) list.push({ key: k, rows: [p], names: new Map() }); else list[list.length - 1].rows.push(p);
    const now = list[list.length - 1].names;
    now.set(k, (now.get(k) || 0) + 1);
    last = k;
  }
  const merge = (i, j) => { const [a, b] = [list[i], list[j]]; for (const [k, n] of b.names) a.names.set(k, (a.names.get(k) || 0) + n); a.rows.push(...b.rows); if (b.rows.length > a.rows.length / 2) a.key = b.key; list.splice(j, 1); };
  // A short stop on the way belongs to its neighbour; then the smallest go until few enough are left.
  for (;;) {
    let small = 0;
    list.forEach((c, i) => { if (c.rows.length < list[small].rows.length) small = i; });
    const again = list.findIndex((c, i) => i && c.key === list[i - 1].key);
    if (again > 0) { merge(again - 1, again); continue; }
    if (list.length < 2 || (list.length <= most && list[small].rows.length >= Math.max(2, rows.length * 0.03))) break;
    const before = small > 0 && (small === list.length - 1 || list[small - 1].rows.length <= list[small + 1].rows.length);
    if (before) merge(small - 1, small); else merge(small, small + 1);
  }
  return list.map((c) => {
    const range = formatRange(c.rows.map(localDate));
    const [first, second] = [...c.names].filter(([k]) => k).sort((a, b) => b[1] - a[1]); // two places that were joined
    if (second && second[1] > first[1] * 0.4) c.key = [...c.names.keys()].filter((k) => k === first[0] || k === second[0]).join(' & ');
    return key === dayOf ? { heading: range || 'More photos', sub: '', rows: c.rows } : { heading: c.key || 'On the way', sub: range, rows: c.rows };
  });
}

/* ------------------------------------ the draft ---------------------------------- */

let sceneId = 0;
const newId = () => `s${Date.now().toString(36)}${(++sceneId).toString(36)}`;

/** Points worth drawing: in time order, without those that would fall on top of each other. */
function routeOf(rows) {
  const all = rows.filter((p) => isValidCoord(p.latitude, p.longitude));
  if (all.length < 2) return null;
  let far = 0;
  for (const p of all) far = Math.max(far, haversine(all[0].latitude, all[0].longitude, p.latitude, p.longitude));
  const points = [];
  for (const p of all) {
    const q = points[points.length - 1];
    if (!q || haversine(q.latitude, q.longitude, p.latitude, p.longitude) > Math.max(150, far / 120)) points.push(p);
  }
  return points.length > 1 && far > 3000 ? { points, far } : null;
}

/**
 * Propose a story from any set of photos.
 * @param {number[]} ids
 * @param {{title?:string, length?:number, options?:object}} want length in seconds
 */
function draft(ids, { title, length = LENGTHS.recap, options = {} } = {}) {
  if (!Array.isArray(ids) || !ids.length) throw invalid('Choose some photos first.');
  const seconds = Math.round(Math.max(8, Math.min(1800, Number(length) || LENGTHS.recap)));
  const rows = curation.read(ids.slice(0, MAX_SOURCE)).filter((p) => p.t !== null);
  if (!rows.length) throw invalid('None of these photos can be used.');

  const map = seconds >= 45 ? routeOf(rows) : null;
  const wantChapters = seconds >= 45 && rows.length >= 12;
  const parts = chapters(rows, wantChapters ? Math.max(2, Math.min(9, Math.floor(seconds / 14))) : 1);
  const cards = { title: 2.5, closing: 2.5, map: map ? Math.min(6, 3 + seconds / 60) : 0, chapter: parts.length > 1 ? 2.4 : 0 };
  const forPhotos = Math.max(3, seconds - cards.title - cards.closing - cards.map - cards.chapter * parts.length);
  const pace = seconds <= 40 ? 1.9 : seconds <= 90 ? 2.5 : 3.2;
  const places = Math.max(1, Math.round(forPhotos / pace));

  // Every chapter gets its best; busier ones more, but not in proportion.
  const slots = curation.share(parts.map((c) => ({ weight: Math.sqrt(c.rows.length) + c.rows.filter((p) => p.favorite || p.choice === 'pick').length, room: c.rows.length })), places);
  const picked = parts.map((c, i) => (slots[i] ? curation.best(c.rows.map((p) => p.id), slots[i]).ids : []));
  const count = picked.flat().length;
  const byId = new Map(rows.map((p) => [p.id, p]));
  // Few photos make a shorter story rather than a slow one.
  const each = Math.min(4.5, Math.round((forPhotos / Math.max(1, count)) * 10) / 10);

  const names = titles(rows, title);
  const range = formatRange(rows.map(localDate));
  const favorite = (list) => list.map((id) => byId.get(id)).sort((a, b) => curation.importance(b) * 10 + curation.quality(b) - curation.importance(a) * 10 - curation.quality(a))[0];
  const all = picked.flat();
  const scenes = [{ id: newId(), type: 'title', seconds: cards.title, photo: favorite(all).id, heading: names[0], sub: range === names[0] ? '' : range }];
  if (map) scenes.push({ id: newId(), type: 'map', seconds: Math.round(cards.map * 10) / 10 });
  let place = null;
  parts.forEach((c, i) => {
    if (!picked[i].length) return;
    if (cards.chapter) scenes.push({ id: newId(), type: 'chapter', seconds: cards.chapter, photo: favorite(picked[i]).id, heading: c.heading, sub: c.sub });
    for (const id of picked[i]) {
      const p = byId.get(id);
      // Said once, when it changes: words under every picture stop being read.
      const now = [placeOf(p), formatDate(localDate(p))].filter(Boolean).join('|');
      scenes.push({ id: newId(), type: 'photo', seconds: each, photo: id, caption: now !== place && !(cards.chapter && scenes[scenes.length - 1].type === 'chapter') });
      place = now;
    }
  });
  const km = map ? tripKm(rows) : 0;
  const days = new Set(rows.map(dayOf)).size;
  scenes.push({ id: newId(), type: 'closing', seconds: cards.closing, photo: all[all.length - 1], heading: names[0],
    sub: [days > 1 && `${days} days`, km >= 5 && `about ${Math.round(km).toLocaleString('en-US')} km`].filter(Boolean).join(', ') });
  return {
    title: names[0],
    titles: names,
    doc: checkDoc({ options: { transition: 'crossfade', captions: true, ...options, length: seconds }, scenes, source: rows.map((p) => p.id), edited: false }),
    analysed: rows.filter((p) => p.look).length,
    of: rows.length,
  };
}

function tripKm(rows) {
  let km = 0;
  let prev = null;
  for (const p of rows) {
    if (!isValidCoord(p.latitude, p.longitude)) continue;
    if (prev) { const d = haversine(prev.latitude, prev.longitude, p.latitude, p.longitude) / 1000; if (d > 0.2) { km += d; prev = p; } } else prev = p;
  }
  return km;
}

/* ------------------------------------ keeping ----------------------------------- */

const seconds = (v, fallback) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.max(0.5, Math.min(30, n)) * 10) / 10 : fallback; };
const text = (v) => cleanText(v == null ? '' : v).slice(0, 200);

/** A document with only known fields and usable values. */
function checkDoc(doc) {
  if (!doc || !Array.isArray(doc.scenes) || !doc.scenes.length) throw invalid('A story needs at least one scene.');
  if (doc.scenes.length > MAX_SCENES) throw invalid(`A story can have at most ${MAX_SCENES} scenes.`);
  const o = doc.options || {};
  const transition = TRANSITIONS.includes(o.transition) ? o.transition : 'crossfade';
  const n = normalizeOptions({ ...o, transition: 'crossfade', photoIds: undefined, title: undefined, secondsPerPhoto: undefined, filters: undefined });
  const seen = new Set();
  return {
    options: {
      length: Math.max(8, Math.min(1800, Math.round(Number(o.length)) || LENGTHS.recap)), aspect: n.aspect, quality: n.quality, motion: n.motion,
      background: n.background, transition, captions: o.captions !== false, musicPath: n.musicPath,
    },
    scenes: doc.scenes.map((s) => {
      if (!s || !TYPES.includes(s.type)) throw invalid('The story contains an unknown scene.');
      const photo = Number.isSafeInteger(s.photo) && s.photo > 0 ? s.photo : null;
      if (s.type === 'photo' && !photo) throw invalid('A photo scene needs a photo.');
      let id = String(s.id || '').slice(0, 40);
      if (!id || seen.has(id)) id = newId();
      seen.add(id);
      const out = { id, type: s.type, seconds: seconds(s.seconds, 2.5) };
      if (photo) out.photo = photo;
      if (s.type === 'photo') { out.caption = !!s.caption; if (text(s.note)) out.note = text(s.note); } else if (s.type !== 'map') { out.heading = text(s.heading); out.sub = text(s.sub); }
      return out;
    }),
    source: (Array.isArray(doc.source) ? doc.source : []).filter((v) => Number.isSafeInteger(v) && v > 0).slice(0, MAX_SOURCE),
    edited: !!doc.edited,
  };
}

const lengthOf = (doc) => Math.round(doc.scenes.reduce((n, s) => n + s.seconds, 0) * 10) / 10;

function find(id) {
  const row = getDb().prepare('SELECT * FROM stories WHERE id = ?').get(Number(id));
  if (!row) throw fail('PATH_NOT_FOUND', 'That story no longer exists.', { status: 404 });
  return row;
}

const lineCaption = (p) => ({ place: [p.city, p.country_code && countryName(p.country_code)].filter(Boolean).join(', '), date: formatDate(localDate(p)) });

function get(id) {
  const row = find(id);
  const doc = JSON.parse(row.doc);
  const photos = {};
  const ids = [...new Set(doc.scenes.map((s) => s.photo).filter(Boolean))];
  for (const p of getDb().prepare('SELECT * FROM photos WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids))) {
    photos[p.id] = { ...lineCaption(p), width: p.width, height: p.height, missing: p.status !== 'active' };
  }
  const { source, ...rest } = doc;
  const known = curation.read(source).filter((p) => p.t !== null);
  return {
    id: row.id, title: row.title, updated_at: row.updated_at, doc: rest, photos, seconds: lengthOf(doc), titles: titles(known.length ? known : [{}], row.title),
    of: known.length, analysed: known.filter((p) => p.look).length, hasRoute: !!routeOf(known),
  };
}

function list() {
  return getDb().prepare('SELECT * FROM stories ORDER BY updated_at DESC, id DESC').all().map((r) => {
    const doc = JSON.parse(r.doc);
    const first = doc.scenes.find((s) => s.photo);
    return { id: r.id, title: r.title, updated_at: r.updated_at, seconds: lengthOf(doc), photos: doc.scenes.filter((s) => s.type === 'photo').length, coverPhotoId: first ? first.photo : null };
  });
}

function create(ids, want) {
  const d = draft(ids, want);
  const now = new Date().toISOString();
  const { lastInsertRowid } = getDb().prepare('INSERT INTO stories (title, created_at, updated_at, doc) VALUES (?, ?, ?, ?)').run(d.title, now, now, JSON.stringify(d.doc));
  return get(Number(lastInsertRowid));
}

/** Save what the user changed. The photos it was made from stay as they are. */
function update(id, { title, doc }) {
  const row = find(id);
  const old = JSON.parse(row.doc);
  const next = doc ? checkDoc({ ...doc, source: old.source }) : old;
  getDb().prepare('UPDATE stories SET title = ?, doc = ?, updated_at = ? WHERE id = ?').run(text(title) || row.title, JSON.stringify(next), new Date().toISOString(), row.id);
  return get(row.id);
}

/** Choose photos again, e.g. for another length or after the analysis. Look and music are kept. */
function rebuild(id, { length } = {}) {
  const row = find(id);
  const old = JSON.parse(row.doc);
  const d = draft(old.source, { title: row.title, length: length || old.options.length, options: old.options });
  getDb().prepare('UPDATE stories SET doc = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(d.doc), new Date().toISOString(), row.id);
  return get(row.id);
}

const remove = (id) => { find(id); getDb().prepare('DELETE FROM stories WHERE id = ?').run(Number(id)); };

/** Photos that could stand in for one of the story: taken around the same time and not used yet. */
function alternatives(id, photoId) {
  const doc = JSON.parse(find(id).doc);
  const used = new Set(doc.scenes.map((s) => s.photo));
  const rows = curation.read(doc.source.includes(photoId) ? doc.source : [...doc.source, photoId]);
  const at = rows.findIndex((p) => p.id === photoId);
  if (at < 0) return [];
  return rows.map((p, i) => ({ p, far: Math.abs(i - at) })).filter(({ p }) => !used.has(p.id) && p.choice !== 'skip')
    .sort((a, b) => a.far - b.far).slice(0, 24).sort((a, b) => curation.importance(b.p) + curation.quality(b.p) - curation.importance(a.p) - curation.quality(a.p)).map(({ p }) => p.id);
}

/* ------------------------------------ to video ----------------------------------- */

/** Plain data for the render worker, which never sees the database. */
function plan(id, trackLinks) {
  const row = find(id);
  const doc = JSON.parse(row.doc);
  const o = doc.options;
  const ids = [...new Set(doc.scenes.map((s) => s.photo).filter(Boolean))];
  const rows = getDb().prepare('SELECT * FROM photos WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids));
  const at = new Map(rows.map((r, i) => [r.id, i]));
  const photos = rows.map((r) => ({ path: r.file_path, format: String(r.format || path.extname(r.file_path).slice(1)).toLowerCase(), lat: null, lon: null, country: null, date: null }));
  const known = curation.read(doc.source).filter((p) => p.t !== null);
  const found = doc.scenes.some((s) => s.type === 'map') ? routeOf(known) : null;
  const skipped = [];
  const scenes = [];
  let prev = null;
  for (const s of doc.scenes) {
    if (s.type === 'map' && !found) continue;
    if (s.type === 'photo' && (!at.has(s.photo) || rows[at.get(s.photo)].status !== 'active')) { skipped.push({ id: s.photo, fileName: at.has(s.photo) ? rows[at.get(s.photo)].file_name : null, reason: 'missing' }); continue; }
    const out = { type: s.type, frames: Math.max(6, Math.round(s.seconds * FPS)), photo: s.photo && at.has(s.photo) ? at.get(s.photo) : null, heading: s.heading, sub: s.sub, sceneId: s.id, photoId: s.photo };
    // Black between parts, whatever joins the photos: it reads as turning a page.
    out.enter = o.transition === 'cut' ? 'cut' : o.transition === 'dip' || s.type === 'chapter' || (prev && prev.type === 'chapter') || s.type === 'closing' ? 'dip' : 'crossfade';
    if (s.type === 'photo') {
      // One entry per scene, as the same photo may have other words elsewhere.
      const c = lineCaption(rows[out.photo]);
      const words = s.note ? { country: s.note, date: '' } : s.caption && o.captions ? { country: c.place, date: c.date } : { country: null, date: null };
      photos.push({ ...photos[out.photo], ...words });
      out.photo = photos.length - 1;
    }
    scenes.push(out);
    prev = s;
  }
  const names = [];
  const points = found ? found.points.map((p) => ({ id: p.id, lat: p.latitude, lon: p.longitude, date_taken: p.date_taken, city: p.city })) : [];
  const seen = new Set();
  const count = new Map();
  for (const p of known) if (p.city) count.set(p.city, (count.get(p.city) || 0) + 1);
  points.forEach((p, i) => { if (p.city && !seen.has(p.city)) { seen.add(p.city); names.push({ name: p.city, at: i, n: count.get(p.city) }); } });
  const dates = known.map(localDate);
  return {
    opts: { ...normalizeOptions({ aspect: o.aspect, quality: o.quality, motion: o.motion, background: o.background }), title: false },
    scenes, photos, links: [], skipped,
    route: found && { points, links: trackLinks(points), labels: names.sort((a, b) => b.n - a.n).slice(0, 8), countriesFile: path.join(config.paths.dataDir, 'countries.json') },
    fileName: videoFileName(row.title, dates), musicPath: o.musicPath,
  };
}

/** Length, shape and rough size of the finished video. */
function estimate(id) {
  const doc = JSON.parse(find(id).doc);
  const { width, height } = layout(doc.options.aspect, doc.options.quality, false);
  const frames = doc.scenes.reduce((n, s) => n + Math.round(s.seconds * FPS), 0);
  return { photos: doc.scenes.filter((s) => s.type === 'photo').length, skipped: [], durationSeconds: frames / FPS, width, height, bytes: estimateBytes({ width, height, frames, motion: doc.options.motion, music: !!doc.options.musicPath }) };
}

const sourceOf = (id) => JSON.parse(find(id).doc).source;

module.exports = { sourceOf, LENGTHS, draft, create, get, list, update, rebuild, remove, alternatives, plan, estimate, titles, chapters, checkDoc, routeOf };
