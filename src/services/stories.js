'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { getDb, getMeta, setMeta } = require('../db/database');
const config = require('../config');
const { countryName, isValidCoord } = require('./geocode');
const { haversine } = require('./spatial');
const curation = require('./analysis/curation');
const evaluation = require('./analysis/evaluation');
const { ASPECTS, fail, normalizeOptions, cleanText, layout, estimateBytes, FPS } = require('./video/options');
const { THEMES, NAMES: THEME_NAMES, themeOf, PRESETS } = require('./video/themes');
const { localDate, formatDate, formatRange, joinNames, defaultTitle, videoFileName } = require('./video/captions');

/**
 * Stories: a set of photos turned into an ordered list of scenes that can be edited,
 * previewed and made into a video. The app proposes; everything it proposed can be changed.
 *
 * A story is one JSON document:
 *   options  length (seconds), theme, aspect, preset, quality, transition, motion, background, captions, musicPath, music
 *   scenes   { id, type: title | chapter | photo | map | closing, seconds, photo?, heading?, sub?, caption?, note?, enter?, locked? }
 *   edited   true once the user has changed something, so that the app stops rearranging it
 *
 * Beside it are kept the ids of every photo it was made from, however many, and a few facts
 * about them (titles, dates, route), so that editing never has to go through all of them again.
 * Choosing among more than INLINE photos happens in a thread of its own.
 */

const INLINE = 3000;
const MAX_DRAFTS = 12;
const ROUTE_POINTS = 400;
const MAX_SCENES = 1000;
const TYPES = ['title', 'chapter', 'photo', 'map', 'closing'];
const TRANSITIONS = ['crossfade', 'dip', 'cut', 'slide'];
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
  // A trip is named after its place even if only the phone noted it. Over months the places must
  // be of most photos: a few from one holiday don't make a whole library "United States".
  const placed = rows.filter((p) => p.city || p.country_code).length;
  const local = span <= 60 || placed >= rows.length / 2;
  const place = !local ? null : cities.length === 1 ? cities[0] : countries.length ? joinNames(countries) : null;
  const first = days.length && new Date(`${days[0]}T12:00:00Z`).getUTCDay();
  const time = span === 1 ? 'A day' : span <= 4 && (first === 5 || first === 6) ? 'A weekend' : span >= 6 && span <= 8 ? 'A week' : span <= 31 && span > 1 ? `${span} days` : null;
  return [...new Set([
    given && cleanText(given).slice(0, 80),
    place && time && `${time} in ${place}`,
    local && cities.length > 1 && cities.length <= 4 && joinNames(cities),
    place,
    defaultTitle([], dates),
  ].filter(Boolean))].slice(0, 4);
}

const YEAR = 365.25 * 86400000;
/** Several years: one chapter for each, or for a few together, named after where the user was. */
function yearChapters(rows, most) {
  const years = [...new Set(rows.map((p) => dayOf(p).slice(0, 4)))].sort();
  const n = Math.max(1, Math.min(most, years.length));
  const days = new Map(); // city -> days there; the one with most is home and says nothing
  for (const p of rows) if (p.city) { if (!days.has(p.city)) days.set(p.city, new Set()); days.get(p.city).add(dayOf(p)); }
  const home = days.size > 1 ? [...days].sort((a, b) => b[1].size - a[1].size)[0][0] : null;
  const part = new Map(years.map((y, i) => [y, Math.min(n - 1, Math.floor((i * n) / years.length))]));
  const list = Array.from({ length: n }, (_, i) => ({ years: years.filter((y) => part.get(y) === i), rows: [], places: new Map() }));
  for (const p of rows) {
    const c = list[part.get(dayOf(p).slice(0, 4))];
    c.rows.push(p);
    if (p.city && p.city !== home) c.places.set(p.city, (c.places.get(p.city) || 0) + 1);
  }
  return list.map((c) => ({ heading: c.years.length > 1 ? `${c.years[0]} – ${c.years[c.years.length - 1]}` : c.years[0], sub: joinNames([...c.places].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k)), rows: c.rows }));
}

/** Consecutive photos of one place, or of one day where nothing has a place. */
function chapters(rows, most) {
  if (most > 1 && rows[rows.length - 1].t - rows[0].t > 2 * YEAR) return yearChapters(rows, most);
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
  let points = [];
  for (let step = Math.max(150, far / 120); ; step *= 1.5) {
    points = [];
    for (const p of all) {
      const q = points[points.length - 1];
      if (!q || haversine(q.latitude, q.longitude, p.latitude, p.longitude) > step) points.push(p);
    }
    if (points.length <= ROUTE_POINTS) break;
  }
  return points.length > 1 && far > 3000 ? { points, far } : null;
}

/** What later work needs to know about all the photos, worked out once. */
function factsOf(rows, given) {
  const route = routeOf(rows);
  const dates = rows.map(localDate).filter(Boolean);
  const cities = new Map();
  if (route) for (const p of rows) if (p.city) cities.set(p.city, (cities.get(p.city) || 0) + 1);
  return {
    titles: titles(rows, given), of: rows.length, dates: dates.length ? [dates[0], dates[dates.length - 1]] : [],
    route: route && { points: route.points.map((p) => ({ id: p.id, lat: p.latitude, lon: p.longitude, date_taken: p.date_taken, city: p.city, n: cities.get(p.city) || 0 })) },
  };
}

/**
 * The photo to open with. What the user marked comes first; then it should fill the frame and be
 * lively, as a dull or dark picture behind a title is a poor welcome, however sharp it is.
 */
function opener(list, aspect = '16:9') {
  const wanted = aspect === '9:16' ? -1 : aspect === '1:1' ? 0 : 1;
  const score = (p) => {
    const shape = p.width && p.height ? Math.sign(Math.round((p.width / p.height - 1) * 10)) : 0;
    const range = p.look ? Math.max(0, Math.min(1, (p.high - p.low) / 200)) : 0.5;
    return curation.importance(p) * 10 + curation.quality(p) + (shape === wanted ? 0.35 : 0) + 0.5 * range - (p.look && p.median < 55 ? 0.35 : 0);
  };
  return [...list].sort((a, b) => score(b) - score(a))[0];
}

const PACE = { calm: 1.35, lively: 0.72 };

/**
 * How long each photo stays: the ones that matter and the first of a chapter a little longer,
 * a second look at the same thing shorter. On average `each`, so the length stays as asked.
 */
function rhythm(photos, each) {
  const weights = photos.map((p, i) => {
    const prev = photos[i - 1];
    const again = prev && p.t - prev.t < 90000;
    return 1 + (curation.importance(p) >= 1.5 ? 0.3 : 0) + (i === 0 ? 0.2 : 0) - (again ? 0.22 : 0);
  });
  const mean = weights.reduce((a, b) => a + b, 0) / Math.max(1, weights.length);
  return weights.map((w) => Math.round(Math.max(0.8, Math.min(6, (each * w) / mean)) * 10) / 10);
}

/**
 * Propose a story from any set of photos. Every one of them is considered.
 * @param {number[]} ids
 * @param {{title?:string, length?:number, options?:object, locked?:object[], avoid?:number[], pace?:string}} want
 *   length in seconds; `locked`: scenes that stay exactly as they are; `avoid`: photos to use only if nothing else fits
 */
function draft(ids, { title, length = LENGTHS.recap, options = {}, locked = [], avoid = [], pace: wish } = {}, db = getDb()) {
  if (!Array.isArray(ids) || !ids.length) throw invalid('Choose some photos first.');
  const seconds = Math.round(Math.max(8, Math.min(1800, Number(length) || LENGTHS.recap)));
  const must = new Map(locked.filter((s) => s.type === 'photo').map((s) => [s.photo, s]));
  const rows = curation.read([...new Set([...ids, ...must.keys()])], db).filter((p) => p.t !== null);
  if (!rows.length) throw invalid('None of these photos can be used.');
  const facts = factsOf(rows, title);
  const fixed = (type) => locked.find((s) => s.type === type);

  const map = seconds >= 45 && facts.route;
  const wantChapters = seconds >= 45 && rows.length >= 12;
  const parts = chapters(rows, wantChapters ? Math.max(2, Math.min(9, Math.floor(seconds / 14))) : 1);
  const long = (type, usual) => (fixed(type) ? fixed(type).seconds : usual);
  const cards = { title: long('title', 2.5), closing: long('closing', 2.5), map: map || fixed('map') ? long('map', Math.min(6, 3 + seconds / 60)) : 0, chapter: parts.length > 1 ? 2.4 : 0 };
  const lockedTime = [...must.values()].reduce((n, s) => n + s.seconds, 0);
  const forPhotos = Math.max(3, seconds - cards.title - cards.closing - cards.map - cards.chapter * parts.length);
  const pace = (seconds <= 40 ? 1.9 : seconds <= 90 ? 2.5 : 3.2) * (PACE[wish] || 1);
  const places = Math.max(1, must.size + Math.round(Math.max(0, forPhotos - lockedTime) / pace));

  // Every chapter gets its best; busier ones more, but not in proportion.
  const forced = parts.map((c) => c.rows.filter((p) => must.has(p.id)).length);
  const slots = curation.share(parts.map((c) => ({ weight: Math.sqrt(c.rows.length) + Math.min(12, c.rows.filter((p) => p.favorite || p.choice === 'pick').length), room: c.rows.length })), places);
  const choice = { db, must: new Set(must.keys()), avoid: new Set(avoid.filter((id) => !must.has(id))) };
  const picked = parts.map((c, i) => (slots[i] || forced[i] ? curation.best(c.rows, Math.max(slots[i], forced[i]), choice).ids : []));
  const byId = new Map(rows.map((p) => [p.id, p]));
  const free = picked.flat().filter((id) => !must.has(id)).length;
  // Few photos make a shorter story rather than a slow one.
  const each = Math.min(4.5 * Math.max(1, PACE[wish] || 1), Math.max(1, forPhotos - lockedTime) / Math.max(1, free));

  const names = facts.titles;
  const range = formatRange(rows.map(localDate));
  const favorite = (list) => opener(list.map((id) => byId.get(id)), options.aspect);
  // Over years, the days with photos and the distance between them add up to nothing.
  const years = rows[rows.length - 1].t - rows[0].t > YEAR;
  const all = picked.flat();
  const scenes = [fixed('title') || { id: newId(), type: 'title', seconds: cards.title, photo: favorite(all).id, heading: names[0], sub: range === names[0] || /^\d{4} – \d{4}$/.test(names[0]) ? '' : range }];
  if (cards.map) scenes.push(fixed('map') || { id: newId(), type: 'map', seconds: Math.round(cards.map * 10) / 10 });
  const lockedChapters = locked.filter((s) => s.type === 'chapter');
  let place = null;
  parts.forEach((c, i) => {
    if (!picked[i].length) return;
    const mine = lockedChapters.filter((s) => c.rows.some((p) => p.id === s.photo) || s.heading === c.heading);
    if (mine.length) { scenes.push(...mine); for (const s of mine) lockedChapters.splice(lockedChapters.indexOf(s), 1); } else if (cards.chapter) scenes.push({ id: newId(), type: 'chapter', seconds: cards.chapter, photo: favorite(picked[i]).id, heading: c.heading, sub: c.sub });
    const mineFree = picked[i].filter((id) => !must.has(id)).map((id) => byId.get(id));
    const times = new Map(rhythm(mineFree, each).map((v, k) => [mineFree[k].id, v]));
    for (const id of picked[i]) {
      const p = byId.get(id);
      // Said once, when it changes: words under every picture stop being read.
      const now = [placeOf(p), formatDate(localDate(p))].filter(Boolean).join('|');
      scenes.push(must.get(id) || { id: newId(), type: 'photo', seconds: times.get(id), photo: id, caption: now !== place && !(cards.chapter && scenes[scenes.length - 1].type === 'chapter') });
      place = now;
    }
  });
  scenes.push(...lockedChapters); // their place is gone; before the end, where they are seen
  const km = map ? tripKm(rows) : 0;
  const days = new Set(rows.map(dayOf)).size;
  scenes.push(fixed('closing') || { id: newId(), type: 'closing', seconds: cards.closing, photo: all[all.length - 1], heading: names[0],
    sub: years ? '' : [days > 1 && `${days} days`, km >= 5 && `about ${Math.round(km).toLocaleString('en-US')} km`].filter(Boolean).join(', ') });
  return {
    title: names[0],
    titles: names,
    doc: checkDoc({ options: { captions: true, ...options, length: seconds }, scenes, edited: false }),
    source: rows.map((p) => p.id),
    facts,
    analysed: rows.filter((p) => p.look).length,
    of: rows.length,
  };
}

/** draft(), away from the server's thread when there is much to go through. */
function propose(ids, want) {
  if (!Array.isArray(ids) || ids.length <= INLINE) return Promise.resolve().then(() => draft(ids, want));
  return inThread({ task: 'draft', ids: Uint32Array.from(ids), want });
}
function inThread(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'story-worker.js'), { workerData: { file: getDb().name, ...job } });
    worker.once('message', (m) => (m.error ? reject(Object.assign(new Error(m.error), m.code ? { errorCode: m.code, status: 400 } : {})) : resolve(m.result)));
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`The story stopped being made (${code})`))); // no effect after an answer
  });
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
  const theme = THEME_NAMES.includes(o.theme) ? o.theme : 'classic';
  const transition = TRANSITIONS.includes(o.transition) ? o.transition : themeOf(theme).join;
  const n = normalizeOptions({ ...o, transition: 'crossfade', photoIds: undefined, title: undefined, secondsPerPhoto: undefined, filters: undefined });
  const seen = new Set();
  // The size on screen decides; a preset that says something else is out of date.
  const preset = PRESETS[o.preset] && PRESETS[o.preset].quality === n.quality ? o.preset : n.quality === '1080p' ? 'high' : 'standard';
  const m = o.music || {};
  const within = (v, low, high, usual) => (Number.isFinite(Number(v)) && v !== null && v !== '' && v !== undefined ? Math.max(low, Math.min(high, Number(v))) : usual);
  return {
    options: {
      theme, preset, music: { volume: within(m.volume, 0, 150, 100), fadeIn: within(m.fadeIn, 0, 10, 0), fadeOut: within(m.fadeOut, 0, 10, 2) },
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
      if (TRANSITIONS.includes(s.enter)) out.enter = s.enter;
      if (s.locked) out.locked = true;
      return out;
    }),
    edited: !!doc.edited,
  };
}

const lengthOf = (doc) => Math.round(doc.scenes.reduce((n, s) => n + s.seconds, 0) * 10) / 10;

function find(id) {
  const row = getDb().prepare('SELECT * FROM stories WHERE id = ?').get(Number(id));
  if (!row) throw fail('PATH_NOT_FOUND', 'That story no longer exists.', { status: 404 });
  return row;
}

const lineCaption = (p) => ({ place: [...new Set([p.city, p.country_code && countryName(p.country_code)])].filter(Boolean).join(', '), date: formatDate(localDate(p)) });

const packIds = (ids) => Buffer.from(Uint32Array.from(ids).buffer);
const unpackIds = (blob) => Array.from(new Uint32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.length)));

/** The photos a story was made from. Before version 5 they were part of the document. */
const sourceIn = (row) => (row.source ? unpackIds(row.source) : JSON.parse(row.doc).source || []);

/** Facts of a story from before they were kept, or whose photos changed since. */
function factsIn(row) {
  if (row.facts) return JSON.parse(row.facts);
  const known = curation.read(sourceIn(row)).filter((p) => p.t !== null);
  const facts = known.length ? factsOf(known, row.title) : { titles: titles([{}], row.title), of: 0, dates: [], route: null };
  getDb().prepare('UPDATE stories SET source = ?, facts = ? WHERE id = ?').run(packIds(known.map((p) => p.id)), JSON.stringify(facts), row.id);
  return facts;
}

function photosOf(doc) {
  const photos = {};
  const ids = [...new Set(doc.scenes.map((s) => s.photo).filter(Boolean))];
  for (const p of getDb().prepare(`SELECT p.*, c.choice FROM photos p LEFT JOIN photo_choices c ON c.photo_id = p.id WHERE p.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids))) {
    photos[p.id] = { ...lineCaption(p), width: p.width, height: p.height, missing: p.status !== 'active', favorite: !!p.favorite };
  }
  return photos;
}

function get(id) {
  const row = find(id);
  const facts = factsIn(row);
  const { source, ...doc } = JSON.parse(row.doc); // eslint-disable-line no-unused-vars
  const rest = checkDoc(doc);
  const analysed = getDb().prepare(`SELECT COUNT(*) FROM photo_analysis WHERE look IS NOT NULL AND photo_id IN (SELECT value FROM json_each(?))`).pluck().get(JSON.stringify(sourceIn(find(id))));
  return {
    id: row.id, title: row.title, updated_at: row.updated_at, doc: rest, photos: photosOf(rest), seconds: lengthOf(rest), titles: [...new Set([row.title, ...facts.titles])].slice(0, 4),
    judged: evaluation.isOn(), of: facts.of, analysed, hasRoute: !!facts.route, theme: themeOf(rest.options.theme),
    drafts: getDb().prepare('SELECT COUNT(*) FROM story_drafts WHERE story_id = ?').pluck().get(row.id),
  };
}

function list() {
  return getDb().prepare('SELECT * FROM stories ORDER BY updated_at DESC, id DESC').all().map((r) => {
    const doc = JSON.parse(r.doc);
    const first = doc.scenes.find((s) => s.photo);
    return { id: r.id, title: r.title, updated_at: r.updated_at, seconds: lengthOf(doc), photos: doc.scenes.filter((s) => s.type === 'photo').length, coverPhotoId: first ? first.photo : null };
  });
}

function save(d) {
  const now = new Date().toISOString();
  const { lastInsertRowid } = getDb().prepare('INSERT INTO stories (title, created_at, updated_at, doc, source, facts) VALUES (?, ?, ?, ?, ?, ?)')
    .run(d.title, now, now, JSON.stringify(d.doc), packIds(d.source), JSON.stringify(d.facts));
  evaluation.storyMade(Number(lastInsertRowid), d.doc);
  return get(Number(lastInsertRowid));
}
const create = (ids, want) => save(draft(ids, want));
/** create() for any number of photos, without holding up anything else. */
async function make(ids, want) {
  const db = getDb();
  const d = await propose(ids, want);
  if (getDb() !== db) throw fail('CANCELLED', 'Another library was opened before the story was ready.', { status: 409 });
  return save(d);
}

/** Save what the user changed. The photos it was made from stay as they are. */
function update(id, { title, doc }) {
  const row = find(id);
  factsIn(row); // moves the photos out of a document from before version 5
  const before = JSON.parse(row.doc);
  const next = doc ? checkDoc(doc) : before;
  getDb().prepare('UPDATE stories SET title = ?, doc = ?, updated_at = ? WHERE id = ?').run(text(title) || row.title, JSON.stringify(next), new Date().toISOString(), row.id);
  if (doc) evaluation.storyEdited(row.id, before, next);
  return get(row.id);
}

/* ------------------------------------- drafts ------------------------------------ */

/** Keep a version of the story. The same one is not kept twice, and only the last few stay. */
function keepDraft(row, kind = 'kept', d = { title: row.title, doc: JSON.parse(row.doc) }) {
  const db = getDb();
  const doc = JSON.stringify(checkDoc(d.doc));
  const same = db.prepare('SELECT id FROM story_drafts WHERE story_id = ? AND doc = ?').pluck().get(row.id, doc);
  if (same) return same;
  const { lastInsertRowid } = db.prepare('INSERT INTO story_drafts (story_id, created_at, kind, title, doc) VALUES (?, ?, ?, ?, ?)').run(row.id, new Date().toISOString(), kind, d.title, doc);
  db.prepare('DELETE FROM story_drafts WHERE story_id = ? AND id NOT IN (SELECT id FROM story_drafts WHERE story_id = ? ORDER BY id DESC LIMIT ?)').run(row.id, row.id, MAX_DRAFTS);
  return Number(lastInsertRowid);
}
const photoList = (doc) => doc.scenes.filter((s) => s.type === 'photo').map((s) => s.photo);

/** Other versions of a story, newest first, with how much each has in common with it. */
function drafts(id) {
  const now = new Set(photoList(JSON.parse(find(id).doc)));
  return getDb().prepare('SELECT * FROM story_drafts WHERE story_id = ? ORDER BY id DESC').all(Number(id)).map((d) => {
    const doc = JSON.parse(d.doc);
    const photos = photoList(doc);
    return { id: d.id, kind: d.kind, created_at: d.created_at, title: d.title, seconds: lengthOf(doc), theme: doc.options.theme, photos, same: photos.filter((p) => now.has(p)).length, doc, pictures: photosOf(doc) };
  });
}

/** Make another version beside the current one: 'other' photos, or a 'calm' or 'lively' pace. */
async function another(id, kind) {
  if (!['other', 'calm', 'lively'].includes(kind)) throw invalid('Unknown kind of draft.');
  const row = find(id);
  factsIn(row);
  const old = JSON.parse(row.doc);
  const db = getDb();
  const d = await propose(sourceIn(find(id)), { title: row.title, length: old.options.length, options: old.options, locked: old.scenes.filter((s) => s.locked), avoid: kind === 'other' ? photoList(old) : [], pace: kind });
  if (getDb() !== db) throw fail('CANCELLED', 'Another library was opened before the draft was ready.', { status: 409 });
  evaluation.draftMade(row.id, kind);
  return { draft: keepDraft(row, kind, { title: row.title, doc: d.doc }) };
}

/** Put a draft in place of the current version, which is kept. */
function useDraft(id, draftId) {
  const row = find(id);
  const d = getDb().prepare('SELECT * FROM story_drafts WHERE id = ? AND story_id = ?').get(Number(draftId), row.id);
  if (!d) throw fail('PATH_NOT_FOUND', 'That draft no longer exists.', { status: 404 });
  getDb().transaction(() => {
    getDb().prepare('DELETE FROM story_drafts WHERE id = ?').run(d.id);
    keepDraft(row);
    getDb().prepare('UPDATE stories SET title = ?, doc = ?, updated_at = ? WHERE id = ?').run(d.title, d.doc, new Date().toISOString(), row.id);
  })();
  evaluation.draftPreferred(row.id, d.kind, JSON.parse(d.doc));
  return get(row.id);
}
function removeDraft(id, draftId) { getDb().prepare('DELETE FROM story_drafts WHERE id = ? AND story_id = ?').run(Number(draftId), find(id).id); }

/** Choose photos again, e.g. for another length or after the analysis. Locked scenes, look and music stay; what was there is kept as a draft. */
async function rebuild(id, { length, auto } = {}) {
  const row = find(id);
  factsIn(row);
  const db = getDb();
  const locks = (doc) => JSON.stringify(doc.scenes.filter((s) => s.locked));
  let old = JSON.parse(row.doc);
  let d;
  let now;
  for (;;) {
    d = await propose(sourceIn(find(id)), { title: row.title, length: length || old.options.length, options: old.options, locked: old.scenes.filter((s) => s.locked) });
    if (getDb() !== db) throw fail('CANCELLED', 'Another library was opened before the story was ready.', { status: 409 });
    now = find(id);
    const doc = JSON.parse(now.doc);
    if (locks(doc) === locks(old)) { d.doc.options = { ...doc.options, length: d.doc.options.length }; break; } // look and music may have changed meanwhile
    old = doc; // a scene was locked, or a locked one changed, while photos were being chosen
  }
  keepDraft(now);
  getDb().prepare('UPDATE stories SET doc = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(d.doc), new Date().toISOString(), row.id);
  evaluation.storyAgain(row.id, d.doc, auto ? 'analysis' : length && length !== old.options.length ? 'length' : 'asked');
  return get(row.id);
}

const remove = (id) => { find(id); getDb().prepare('DELETE FROM stories WHERE id = ?').run(Number(id)); evaluation.storyDeleted(Number(id)); };

/** Photos that could stand in for one of the story: taken around the same time and not used yet. */
function alternatives(id, photoId) {
  const row = find(id);
  factsIn(row);
  const doc = JSON.parse(row.doc);
  const used = new Set(doc.scenes.map((s) => s.photo));
  const near = getDb().prepare(`SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(@ids)) AND date_taken IS NOT NULL
    ORDER BY ABS(julianday(date_taken) - (SELECT julianday(date_taken) FROM photos WHERE id = @photo)) LIMIT @n`).pluck().all({ ids: JSON.stringify(sourceIn(find(id))), photo: photoId, n: used.size + 24 });
  const value = (p) => curation.importance(p) + curation.quality(p);
  const order = new Map(near.map((v, i) => [v, i]));
  return curation.read(near).filter((p) => !used.has(p.id) && p.choice !== 'skip').sort((a, b) => order.get(a.id) - order.get(b.id)).slice(0, 24).sort((a, b) => value(b) - value(a)).map((p) => p.id);
}

/* ------------------------------------ to video ----------------------------------- */

/**
 * How a scene comes in: what the user chose for it, or else the way of the whole story. Between
 * parts it is a dip, whatever joins the photos, as that reads as turning a page. The preview
 * in public/js/story.js follows the same rule.
 */
function entering(s, prev, transition) {
  if (s.enter) return s.enter;
  if (transition === 'cut') return 'cut';
  return transition === 'dip' || s.type === 'chapter' || (prev && prev.type === 'chapter') || s.type === 'closing' ? 'dip' : transition;
}

/** Plain data for the render worker, which never sees the database. */
/** `look`: { theme, aspect } to draw with instead of the saved ones, for a preview that is ahead of saving. */
function plan(id, trackLinks, look = {}) {
  const row = find(id);
  const doc = JSON.parse(row.doc);
  const o = { ...doc.options, ...(THEME_NAMES.includes(look.theme) ? { theme: look.theme } : {}), ...(ASPECTS.includes(look.aspect) ? { aspect: look.aspect } : {}) };
  const ids = [...new Set(doc.scenes.map((s) => s.photo).filter(Boolean))];
  const rows = getDb().prepare('SELECT * FROM photos WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids));
  const at = new Map(rows.map((r, i) => [r.id, i]));
  const photos = rows.map((r) => ({ path: r.file_path, format: String(r.format || path.extname(r.file_path).slice(1)).toLowerCase(), lat: null, lon: null, country: null, date: null }));
  const facts = factsIn(row);
  const theme = themeOf(o.theme);
  const found = doc.scenes.some((s) => s.type === 'map') ? facts.route : null;
  const skipped = [];
  const scenes = [];
  let prev = null;
  for (const s of doc.scenes) {
    if (s.type === 'map' && !found) continue;
    if (s.type === 'photo' && (!at.has(s.photo) || rows[at.get(s.photo)].status !== 'active')) { skipped.push({ id: s.photo, fileName: at.has(s.photo) ? rows[at.get(s.photo)].file_name : null, reason: 'missing' }); continue; }
    const out = { type: s.type, frames: Math.max(6, Math.round(s.seconds * FPS)), photo: s.photo && at.has(s.photo) ? at.get(s.photo) : null, heading: s.heading, sub: s.sub, sceneId: s.id, photoId: s.photo };
    out.enter = entering(s, prev, o.transition);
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
  const points = found ? found.points : [];
  const seen = new Set();
  points.forEach((p, i) => { if (p.city && !seen.has(p.city)) { seen.add(p.city); names.push({ name: p.city, at: i, n: p.n }); } });
  return {
    opts: { ...normalizeOptions({ aspect: o.aspect, quality: o.quality, motion: o.motion, background: o.background }), title: false },
    theme, crf: (PRESETS[o.preset] || PRESETS.standard).crf, music: o.music,
    scenes, photos, links: [], skipped,
    route: found && { points, links: trackLinks(points), labels: names.sort((a, b) => b.n - a.n).slice(0, 8), countriesFile: path.join(config.paths.dataDir, 'countries.json') },
    fileName: videoFileName(row.title, facts.dates), musicPath: o.musicPath,
  };
}

/** Length, shape and rough size of the finished video. */
function estimate(id) {
  const doc = JSON.parse(find(id).doc);
  const { width, height } = layout(doc.options.aspect, doc.options.quality, false);
  const frames = doc.scenes.reduce((n, s) => n + Math.round(s.seconds * FPS), 0);
  return { photos: doc.scenes.filter((s) => s.type === 'photo').length, skipped: [], durationSeconds: frames / FPS, width, height, bytes: Math.round(estimateBytes({ width, height, frames, motion: doc.options.motion, music: !!doc.options.musicPath }) * (PRESETS[doc.options.preset] || PRESETS.standard).bits),
    makingSeconds: Math.max(3, Math.round(frames / speedOf(doc.options.quality))), presets: Object.entries(PRESETS).map(([key, p]) => ({ key, name: p.name })) };
}

const USUAL_SPEED = { '720p': 55, '1080p': 24 }; // frames a second on a laptop of 2020
/** Frames drawn a second on this computer, from the videos it made before. */
const speedOf = (quality) => Number(getMeta(getDb(), `video_speed_${quality}`)) || USUAL_SPEED[quality];
function measuredSpeed(quality, frames, seconds) {
  if (frames < 150 || !(seconds > 0)) return;
  const before = Number(getMeta(getDb(), `video_speed_${quality}`));
  const now = frames / seconds;
  setMeta(getDb(), `video_speed_${quality}`, (before ? before * 0.5 + now * 0.5 : now).toFixed(1));
}

/** A video of the story is ready: remember how fast that went, and what was in it. */
function exported(id, { quality, frames, seconds }) {
  const row = getDb().prepare('SELECT * FROM stories WHERE id = ?').get(Number(id));
  if (!row) return; // deleted, or another library is open by now
  measuredSpeed(quality, frames, seconds);
  evaluation.storyExported(row.id, JSON.parse(row.doc));
}

const sourceOf = (id) => sourceIn(find(id));

module.exports = { opener, THEMES, make, propose, drafts, another, useDraft, removeDraft, entering, exported, yearChapters, sourceOf, LENGTHS, draft, create, get, list, update, rebuild, remove, alternatives, plan, estimate, titles, chapters, checkDoc, routeOf };
