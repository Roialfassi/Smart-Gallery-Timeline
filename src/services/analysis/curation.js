'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { getDb, getMeta, setMeta } = require('../../db/database');
const runtimePaths = require('../../runtime-paths');
const { photosSignature } = require('../signature');
const { haversine } = require('../spatial');
const { differences } = require('./features');
const { KEY: MODEL } = require('../discovery/model');
const engine = require('./engine');
const when = require('../when');

/**
 * Recommendations: which photos are alike, which of them came out best, and a varied
 * selection of the best from any set of photos.
 *
 * Two things are kept apart. Quality is what can be measured: sharpness, light, size.
 * Importance is what the user has shown: favorites, protected photos, albums, covers and
 * earlier choices. Importance always outranks quality, and nothing here changes, hides
 * or deletes a photo.
 */

const MINUTE = 60000;
const KINDS = ['duplicate', 'burst', 'similar', 'views'];
const ISSUES = ['blurry', 'dark', 'bright', 'small'];

// Weights and thresholds were fitted on half of the INRIA Holidays photos and checked on
// the other half; see Docs/improvement/PHASE3.md.
const alike = (a, b) => { const d = differences(a, b); return 5 - 6.5 * d.hash - 2.2 * d.layout - 2.3 * d.shapes - 6.2 * d.colours; };
const SIMILAR = 1.8;
const IN_BURST = 1.0; // seconds apart, less proof is needed
/**
 * How much proof the user wants before photos are put together. `meaning` weighs in what a
 * photo shows, once the photos were read for searching by content; its numbers were fitted on
 * one half of the INRIA Holidays photos and tested on the other. Precision and recall of
 * each are in Docs/improvement/PHASE4.md.
 */
const MODES_OF_MATCHING = {
  conservative: { similar: SIMILAR, burst: IN_BURST, meaning: null, views: 0 },
  balanced: { similar: 1.4, burst: 0.6, meaning: { base: -6.13, look: 0.616, content: 6.69 }, views: 0 },
  broad: { similar: 0.9, burst: 0.2, meaning: { base: -5.13, look: 0.616, content: 6.69 }, views: 0.85 },
};
const matchingMode = (db = getDb()) => { const m = getMeta(db, 'matching_mode'); return MODES_OF_MATCHING[m] ? m : 'balanced'; };
function setMatchingMode(name) {
  if (!MODES_OF_MATCHING[name]) throw Object.assign(new Error('Unknown matching mode.'), { errorCode: 'VALIDATION_ERROR', status: 400 });
  setMeta(getDb(), 'matching_mode', name);
}
const BLURRY = 0.3; // 1% of ordinary photos score lower; 95% of those blurred by two pixels do

/* ----------------------------------- one photo ---------------------------------- */

const clamp = (v) => Math.max(0, Math.min(1, v));

const meant = (p, what) => !!p.intended && p.intended.includes(what);

/** What quality consists of, each 0..1. Unknown measurements count as average, and what the user meant to be so is no fault. */
function measures(p) {
  const sharp = p.sharpness === null || p.sharpness === undefined || (meant(p, 'soft') && p.sharpness < 0.55) ? 0.6 : clamp((p.sharpness - 0.25) / 0.45);
  let light = 0.7;
  if (p.look && !meant(p, 'dark')) {
    light = 1 - clamp((p.white - 0.03) * 2.2) * 0.6 - clamp((p.black - 0.15) * 1.6) * 0.4 - clamp((45 - p.median) / 45) * 0.35 - clamp((p.median - 190) / 50) * 0.35;
    light -= clamp((90 - (p.high - p.low)) / 90) * 0.3; // flat and grey
  }
  const mp = ((p.width || 0) * (p.height || 0)) / 1e6;
  const size = mp ? clamp(Math.log2(mp * 2) / 4) : 0.5;
  return { sharp, light: clamp(light), size, bright: p.look ? p.median / 255 : 0.45 };
}

/** Technical quality 0..1, with the weights the user's own choices suggest where there are enough of them. */
function quality(p) {
  const m = measures(p);
  const t = p.taste;
  if (!t) return 0.55 * m.sharp + 0.3 * m.light + 0.15 * m.size;
  const w = { sharp: 0.55 * (1 + t.sharp), light: 0.3 * (1 + t.light), size: 0.15 * (1 + t.size) };
  return clamp((w.sharp * m.sharp + w.light * m.light + w.size * m.size) / (w.sharp + w.light + w.size) + 0.25 * t.bright * (m.bright - 0.45));
}

/** What the user has shown to care about. Never guessed from the picture. */
const importance = (p) => (p.choice === 'pick' ? 3 : 0) + (p.favorite ? 1.5 : 0) + (p.protected ? 0.3 : 0) + (p.cover ? 0.6 : 0) + (p.inAlbum ? 0.5 : 0);

function issuesOf(p) {
  const out = [];
  if (p.sharpness !== null && p.sharpness < BLURRY && !meant(p, 'soft')) out.push('blurry');
  if (p.look && !meant(p, 'dark') && p.high < 45 && p.median < 12) out.push('dark');
  if (p.look && p.white > 0.4 && p.median > 200) out.push('bright');
  if (p.width && Math.max(p.width, p.height) < 1000) out.push('small');
  return out;
}

/** Why `best` was recommended among `others`, in a few words the user can check. */
function reasons(best, others) {
  const out = [];
  if (best.choice === 'pick') out.push('Your choice');
  if (best.favorite) out.push('Your favorite');
  if (best.protected) out.push('Protected');
  if (best.cover) out.push('Cover photo');
  if (best.inAlbum) out.push('In an album');
  const area = (p) => (p.width || 0) * (p.height || 0);
  if (best.sharpness !== null && others.every((p) => p.sharpness !== null && best.sharpness > p.sharpness + 0.03)) out.push('Sharpest');
  if (others.every((p) => area(best) > area(p) * 1.05)) out.push('Largest');
  if (best.look && others.every((p) => p.look && best.white + best.black < p.white + p.black - 0.02)) out.push('Most detail in bright and dark areas');
  return out.length ? out : ['About as good as the others'];
}

const rank = (p) => importance(p) * 10 + quality(p);

/* ------------------------------------ reading ----------------------------------- */

const COLUMNS = `p.id, p.date_taken, p.date_local, p.date_source, p.latitude, p.longitude, p.city, p.country_code, p.width, p.height, p.favorite, p.content_hash, p.file_name,
  a.sharpness, a.white, a.black, a.low, a.median, a.high, a.look, c.choice, COALESCE(c.protected, 0) AS protected, c.intended, v.vector,
  EXISTS (SELECT 1 FROM event_meta m WHERE m.cover_photo_id = p.id) AS cover,
  EXISTS (SELECT 1 FROM album_photos ap WHERE ap.photo_id = p.id) AS inAlbum,
  EXISTS (SELECT 1 FROM event_meta m WHERE m.title <> '' AND p.date_taken BETWEEN m.start_at AND m.end_at) AS named`;

function read(ids = null, db = getDb()) {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM photos p
    LEFT JOIN photo_analysis a ON a.photo_id = p.id AND a.content_hash IS p.content_hash
    LEFT JOIN photo_choices c ON c.photo_id = p.id
    LEFT JOIN photo_vectors v ON v.content_hash = p.content_hash AND v.model = '${MODEL}'
    WHERE p.status = 'active' AND p.hidden = 0 ${ids ? 'AND p.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY p.date_taken, p.id`).all(...(ids ? [JSON.stringify(ids)] : []));
  const taste = learned(db);
  for (const p of rows) {
    p.t = p.date_taken ? Date.parse(p.date_taken) : null;
    p.taste = taste && taste.weights;
    if (p.vector) p.vector = new Int8Array(p.vector.buffer, p.vector.byteOffset, p.vector.length);
  }
  return rows;
}

/* ------------------------------------ groups ------------------------------------ */

/** How alike two directions are, -1..1; see discovery/encoder.js. */
function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Whether the time is of the picture, and not one that many others share. */
const timed = (p) => when.timed(p.date_source);

/**
 * How sure it is that two photos are tries at the same shot; above 0 means as sure as the
 * matching mode asks for. Without a description of the content only the outer likeness counts.
 */
function sameShot(p, q, gap, mode) {
  const z = alike(p.look, q.look);
  const need = gap <= 3000 && timed(p) && timed(q) ? mode.burst : mode.similar;
  if (!p.vector || !q.vector || !mode.meaning) return z - need;
  const w = mode.meaning;
  return Math.max(z - need, w.base + w.look * z + w.content * cosine(p.vector, q.vector));
}

/** What the user has said about pairs of photos: id -> ids it is not a try of the same shot with. */
function readApart(db) {
  const map = new Map();
  const add = (a, b) => { if (map.has(a)) map.get(a).add(b); else map.set(a, new Set([b])); };
  for (const [a, b] of db.prepare('SELECT a, b FROM photos_apart').raw().all()) { add(a, b); add(b, a); }
  return map;
}

/**
 * Photos to choose between: { kind, exact, photos }. `rows` in time order. Kinds:
 *   duplicate  one picture more than once
 *   burst      shots within seconds
 *   similar    several tries at one shot
 *   views      one place or subject seen differently. Shown only, as nothing is superfluous
 */
function group(rows, { mode = MODES_OF_MATCHING.conservative, apart = new Map() } = {}) {
  const separate = (a, b) => { const s = apart.get(a.id); return !!s && s.has(b.id); };
  const parent = new Map(rows.map((p) => [p.id, p.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const join = (a, b) => { const x = find(a); const y = find(b); if (x !== y) parent.set(y, x); };

  // The same file twice, then the same picture saved at another size or quality.
  const byHash = new Map();
  for (const p of rows) {
    if (!p.content_hash) continue;
    const first = byHash.get(p.content_hash);
    if (!first) byHash.set(p.content_hash, p); else if (!separate(first, p)) join(first.id, p.id);
  }
  // Hashes at most 3 bits apart share at least one of four 16-bit parts.
  const parts = [new Map(), new Map(), new Map(), new Map()];
  for (const p of byHash.values()) {
    if (!p.look) continue;
    parts.forEach((map, k) => {
      const key = p.look.readUInt16LE(k * 2);
      const list = map.get(key);
      if (!list) { map.set(key, [p]); return; }
      for (const q of list) {
        if (find(p.id) === find(q.id) || separate(p, q)) continue;
        const d = differences(p.look, q.look);
        const ratio = Math.abs(Math.log((p.width / p.height) / (q.width / q.height)));
        // Burst shots can be this close too. Only a different size makes it another version of one shot.
        const versions = p.t === q.t || p.t === null || q.t === null || Math.max(p.width, p.height) !== Math.max(q.width, q.height);
        if (d.hash <= 3 / 64 && d.layout < 0.025 && d.shapes < 0.05 && d.colours < 0.05 && versions && !(ratio > 0.03)) join(p.id, q.id);
      }
      if (list.length < 100) list.push(p); // blank pictures all share a part
    });
  }
  const sets = new Map();
  for (const p of rows) { const k = find(p.id); if (sets.has(k)) sets.get(k).push(p); else sets.set(k, [p]); }
  const out = [];
  const single = [];
  for (const list of sets.values()) {
    if (list.length > 1) out.push({ kind: 'duplicate', exact: list.every((p) => p.content_hash && p.content_hash === list[0].content_hash), photos: list });
    single.push([...list].sort((a, b) => rank(b) - rank(a))[0]);
  }

  // Shots of one moment. Each new photo must resemble a recent one and also the first,
  // so that a slow pan across a view doesn't become one long group.
  single.sort((a, b) => (a.t || 0) - (b.t || 0) || a.id - b.id);
  let open = [];
  const groups = [];
  for (const p of single) {
    if (p.t === null || !p.look) continue;
    open = open.filter((g) => p.t - g[g.length - 1].t < 10 * MINUTE).slice(-6);
    const fits = open.map((g) => {
      if (apart.size && g.some((q) => separate(p, q))) return null;
      const near = Math.max(...g.slice(-3).map((q) => sameShot(p, q, p.t - q.t, mode)));
      if (near <= 0) return null;
      const first = alike(p.look, g[0].look) > IN_BURST || (p.vector && g[0].vector && mode.meaning && sameShot(p, g[0], p.t - g[0].t, mode) > -0.5);
      return first ? { g, near } : null;
    }).filter(Boolean).sort((a, b) => b.near - a.near)[0];
    if (fits) fits.g.push(p); else { const g = [p]; open.push(g); groups.push(g); }
  }
  for (const photos of groups) {
    if (photos.length < 2) continue;
    const quick = photos.length > 2 && photos.every(timed) && photos.every((p, i) => !i || p.t - photos[i - 1].t <= 3000);
    out.push({ kind: quick ? 'burst' : 'similar', exact: false, photos });
  }
  if (mode.views) out.push(...views(groups, mode, separate));
  return out;
}

/** Shots of the same subject that differ in more than the moment, from what is left after grouping. */
function views(groups, mode, separate) {
  const out = [];
  let open = null;
  const close = () => { if (open && open.length > 1) out.push({ kind: 'views', exact: false, photos: open }); open = null; };
  for (const g of groups) { // one photo stands for each group
    const p = [...g].sort((a, b) => rank(b) - rank(a))[0];
    const q = open && open[open.length - 1];
    const here = q && timed(p) && timed(q) && p.t - q.t < 15 * MINUTE && !(p.latitude !== null && q.latitude !== null && haversine(p.latitude, p.longitude, q.latitude, q.longitude) > 300);
    if (here && p.vector && q.vector && open.length < 12 && !separate(p, q) && cosine(p.vector, q.vector) > mode.views && cosine(p.vector, open[0].vector) > mode.views - 0.04) open.push(p);
    else { close(); open = [p]; }
  }
  close();
  return out;
}

const span = (ms) => (ms < 1500 ? 'within a second' : ms < 90000 ? `within ${Math.round(ms / 1000)} seconds` : `within ${Math.round(ms / MINUTE)} minutes`);
/** Why photos were put together, in words the user can check by looking. */
function grounds({ kind, exact, photos }) {
  if (kind === 'duplicate') return exact ? 'The files are identical' : 'The same picture in different sizes or qualities';
  const times = photos.map((p) => p.t);
  const when = span(Math.max(...times) - Math.min(...times));
  if (kind === 'views') return `Taken ${when}, the same subject seen differently`;
  const z = Math.min(...photos.slice(1).map((p, i) => alike(p.look, photos[i].look)));
  const likeness = z > 3.2 ? 'almost the same picture' : z > SIMILAR ? 'framed much the same' : 'the same subject from nearly the same place';
  if (!photos.every(timed)) return `${likeness[0].toUpperCase()}${likeness.slice(1)}. When they were taken isn’t recorded`;
  return `Taken ${kind === 'burst' ? 'in a burst ' : ''}${when}, ${likeness}`;
}

/* ---------------------------------- suggestions --------------------------------- */

/** Changes when photos were read for searching by content, which another process does. */
const vectorsRevision = (db) => db.pragma('data_version', { simple: true });

const INLINE = 5000; // above this many photos the work moves to its own thread
let cache = { key: null };

/** Every suggestion of the library, newest first, with what the user dismissed marked. */
async function suggestions() {
  const db = getDb();
  const active = runtimePaths.getActive();
  // total_changes notices favorites, albums and choices made through this connection.
  const key = `${active ? active.sgDir : db.name}|${photosSignature(db)}|${engine.revision()}|${vectorsRevision(db)}|${db.prepare('SELECT total_changes()').pluck().get()}`;
  if (cache.key === key) return cache.value;
  const count = db.prepare('SELECT COUNT(*) FROM photo_analysis').pluck().get();
  const value = count <= INLINE ? compute(db) : inThread(db.name);
  cache = { key, value };
  try { return await value; } catch (e) { if (cache.value === value) cache = { key: null }; throw e; }
}

/** The same in a thread with its own read-only connection: 2 s and 300 MB for 100,000 photos. */
function inThread(file) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'suggestions-worker.js'), { workerData: { file } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`Suggestions stopped (${code})`))); // no effect after an answer
  });
}

function compute(db) {
  const rows = read(null, db);
  const dismissed = new Map();
  for (const d of db.prepare('SELECT kind, photo_id FROM suggestion_dismissals').all()) {
    if (!dismissed.has(d.kind)) dismissed.set(d.kind, new Set());
    dismissed.get(d.kind).add(d.photo_id);
  }
  const gone = (kind, photos) => { const s = dismissed.get(kind); return !!s && photos.every((p) => s.has(p.id)); };
  const groups = group(rows, { mode: MODES_OF_MATCHING[matchingMode(db)], apart: readApart(db) }).map((g) => {
    const best = g.kind === 'views' ? null : [...g.photos].sort((a, b) => rank(b) - rank(a))[0];
    if (!best) return { kind: g.kind, exact: false, ids: g.photos.map((p) => p.id), best: null, why: [], grounds: grounds(g), kept: [], at: g.photos[0].date_local, dismissed: gone('group', g.photos) };
    return {
      kind: g.kind, exact: g.exact, ids: g.photos.map((p) => p.id), best: best.id, why: reasons(best, g.photos.filter((p) => p !== best)),
      grounds: grounds(g), settled: best.choice === 'pick',
      kept: g.photos.filter((p) => p !== best && (p.protected || p.favorite)).map((p) => p.id),
      at: g.photos[0].date_local, dismissed: gone('group', g.photos),
    };
  }).sort((a, b) => (a.at < b.at ? 1 : -1));
  const issues = Object.fromEntries(ISSUES.map((k) => [k, { ids: [], dismissed: [] }]));
  for (const p of rows) {
    if (p.protected || p.favorite || p.choice === 'pick') continue; // the user already said it matters
    for (const k of issuesOf(p)) issues[k][gone(k, [p]) ? 'dismissed' : 'ids'].push(p.id);
  }
  return { groups, issues, mode: matchingMode(db), taste: learned(db) };
}

function dismiss(kind, ids, restore) {
  if (kind !== 'group' && !ISSUES.includes(kind)) throw Object.assign(new Error('Unknown suggestion.'), { errorCode: 'VALIDATION_ERROR', status: 400 });
  getDb().prepare(restore
    ? 'DELETE FROM suggestion_dismissals WHERE kind = ? AND photo_id IN (SELECT value FROM json_each(?))'
    : 'INSERT OR IGNORE INTO suggestion_dismissals (kind, photo_id) SELECT ?, id FROM photos WHERE id IN (SELECT value FROM json_each(?))').run(kind, JSON.stringify(ids));
}

/** Record a decision: choice is 'pick', 'skip' or null; protect is a yes or no; intended is 'dark', 'soft', 'dark,soft' or null. */
function choose(ids, { choice, protect, intended }) {
  const db = getDb();
  const list = JSON.stringify(ids);
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO photo_choices (photo_id) SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?))').run(list);
    if (choice !== undefined) db.prepare('UPDATE photo_choices SET choice = ? WHERE photo_id IN (SELECT value FROM json_each(?))').run(['pick', 'skip'].includes(choice) ? choice : null, list);
    if (protect !== undefined) db.prepare('UPDATE photo_choices SET protected = ? WHERE photo_id IN (SELECT value FROM json_each(?))').run(protect ? 1 : 0, list);
    if (intended !== undefined) {
      const words = ['dark', 'soft'].filter((w) => String(intended || '').split(',').includes(w));
      db.prepare('UPDATE photo_choices SET intended = ? WHERE photo_id IN (SELECT value FROM json_each(?))').run(words.join(',') || null, list);
    }
    db.prepare('DELETE FROM photo_choices WHERE choice IS NULL AND protected = 0 AND intended IS NULL').run();
  })();
}

/** Make `best` the one to keep of its group, taking back an earlier choice there. Remembered as a sign of taste. */
function pick(best, ids) {
  const db = getDb();
  const rows = read(ids, db);
  const chosen = rows.find((p) => p.id === best);
  const rest = rows.filter((p) => p.id !== best);
  db.transaction(() => {
    choose(ids.filter((id) => id !== best), { choice: null });
    choose([best], { choice: 'pick' });
    db.prepare('DELETE FROM taste WHERE photo_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids)); // changed their mind
    if (!chosen || !chosen.look || !rest.length || !rest.every((p) => p.look)) return;
    const [mine, others] = [measures(chosen), rest.map(measures)];
    const by = Object.fromEntries(TASTES.map((k) => [k, Math.round((mine[k] - others.reduce((n, m) => n + m[k], 0) / others.length) * 1000) / 1000]));
    db.prepare('INSERT INTO taste (at, photo_id, differences) VALUES (?, ?, ?)').run(new Date().toISOString(), best, JSON.stringify(by));
  })();
}

/** Take back a choice, and what was learned from it. */
function unpick(id) {
  choose([id], { choice: null });
  getDb().prepare('DELETE FROM taste WHERE photo_id = ?').run(id);
}

/** These photos are not tries at one shot. With `out`, only that photo doesn't belong to the others. */
function setApart(ids, { out = null, undo = false } = {}) {
  const db = getDb();
  const pairs = [];
  ids.forEach((a, i) => { for (const b of ids.slice(i + 1)) if (out === null || a === out || b === out) pairs.push([Math.min(a, b), Math.max(a, b)]); });
  const run = db.prepare(undo ? 'DELETE FROM photos_apart WHERE a = @a AND b = @b' : 'INSERT OR IGNORE INTO photos_apart (a, b) SELECT @a, @b WHERE (SELECT COUNT(*) FROM photos WHERE id IN (@a, @b)) = 2');
  db.transaction(() => { for (const [a, b] of pairs) run.run({ a, b }); })();
}

/* ------------------------------------- taste ------------------------------------ */

const TASTES = ['sharp', 'light', 'size', 'bright'];
const ENOUGH = 8; // choices before anything is concluded from them

/**
 * What the user's choices among similar shots have in common, or null while there are too
 * few. Only shifts the weights a little: at most by half, and never above favorites.
 * { choices, weights: {sharp, light, size, bright}, words: string[] }
 */
function learned(db = getDb()) {
  const rows = db.prepare('SELECT differences FROM taste ORDER BY id DESC LIMIT 200').pluck().all().map((d) => JSON.parse(d));
  if (rows.length < ENOUGH) return null;
  const weights = {};
  const words = [];
  const says = { sharp: ['sharper photos', 'softer photos'], light: ['evenly lit photos', 'photos with strong light and shadow'], size: ['larger photos', 'smaller photos'], bright: ['brighter photos', 'darker photos'] };
  for (const k of TASTES) {
    const list = rows.map((r) => r[k] || 0);
    const mean = list.reduce((a, b) => a + b, 0) / list.length;
    const spread = Math.sqrt(list.reduce((a, b) => a + (b - mean) ** 2, 0) / list.length);
    const sure = Math.abs(mean) / ((spread + 0.02) / Math.sqrt(list.length)); // how far from chance
    weights[k] = sure < 2 ? 0 : Math.round(Math.max(-0.5, Math.min(0.5, (mean / 0.2) * 0.5 * (list.length / (list.length + 10)))) * 100) / 100;
    if (weights[k]) words.push(says[k][weights[k] > 0 ? 0 : 1]);
  }
  return { choices: rows.length, weights, words };
}
const forget = () => { getDb().prepare('DELETE FROM taste').run(); };

/* -------------------------------- a varied best-of ------------------------------- */

/** Divide `n` places over groups by weight: one each while they last, then in proportion. */
function share(weights, n) {
  const out = weights.map(() => 0);
  for (let k = 0; k < n; k++) {
    let best = -1;
    let most = 0;
    weights.forEach((w, i) => { const v = w.weight / (out[i] + (out[i] ? 0.5 : 0.15)); if (out[i] < w.room && v > most) { most = v; best = i; } });
    if (best < 0) break;
    out[best]++;
  }
  return out;
}

/** Cut time-ordered photos where the day, the place or the activity changes. */
function moments(rows) {
  const out = [];
  let from = null;
  for (const p of rows) {
    const g = out[out.length - 1];
    const prev = g && g[g.length - 1];
    const placed = p.latitude !== null;
    const moved = placed && from && haversine(p.latitude, p.longitude, from.latitude, from.longitude) > 700;
    if (!prev || p.t === null || p.t - prev.t > 45 * MINUTE || moved || (p.date_local || '').slice(0, 10) !== (prev.date_local || '').slice(0, 10)) { out.push([p]); from = placed ? p : null; } else { g.push(p); if (!from && placed) from = p; }
  }
  return out;
}

/** How much a photo repeats one already chosen, 0..1, by what is known about both. */
function repeats(p, q) {
  let same = 0;
  if (p.look && q.look) same = clamp((alike(p.look, q.look) + 1) / 4);
  else if (p.t !== null && q.t !== null) same = clamp(1 - Math.abs(p.t - q.t) / (5 * MINUTE));
  if (p.vector && q.vector) same = Math.max(same, clamp((cosine(p.vector, q.vector) - 0.72) / 0.22));
  return same;
}

/**
 * Which days get a photo when there are more days than photos. Full days and those with
 * favorites or named events first, but each further one from the same place or the same
 * stretch of time counts for less, so that twelve years don't shrink to the last holiday.
 */
function pickDays(days, n) {
  const from = days[0].t;
  const length = Math.max(1, days[days.length - 1].t - from);
  const places = new Map();
  const times = new Map();
  const left = days.map((d) => ({ ...d, part: Math.min(n - 1, Math.floor(((d.t - from) / length) * n)) }));
  const out = new Set();
  while (out.size < n) {
    let top = null;
    let most = -1;
    for (const d of left) {
      if (out.has(d.i)) continue;
      const v = d.weight / ((1 + 0.9 * (places.get(d.place) || 0)) * (1 + 1.2 * (times.get(d.part) || 0)));
      if (v > most) { most = v; top = d; }
    }
    if (!top) break;
    out.add(top.i);
    places.set(top.place, (places.get(top.place) || 0) + 1);
    times.set(top.part, (times.get(top.part) || 0) + 1);
  }
  return out;
}

/**
 * The best `count` of the given photos: spread over the whole time, over days and places,
 * one of each group of similar shots, and what the user cares about first. Works without any
 * analysis, from dates and places alone; then shots within seconds of each other count as similar.
 * @param {number[]|object[]} from ids, or rows of read()
 * @param {{db, must:Set, avoid:Set}} [options] `must`: ids that are in whatever happens, `avoid`: only if nothing else fits
 * @returns {{ids:number[], of:number, distinct:number, analysed:number, moments:number}} ids in time order
 */
function best(from, count, { db = getDb(), must = new Set(), avoid = new Set() } = {}) {
  const rows = typeof from[0] === 'object' ? from : read(from, db);
  const spare = new Set();
  for (const g of group(rows, { mode: MODES_OF_MATCHING[matchingMode(db)], apart: readApart(db) })) {
    if (g.kind === 'views') continue; // different pictures; the choice below spaces them out
    const order = [...g.photos].sort((a, b) => rank(b) - rank(a));
    const kept = order.find((p) => !avoid.has(p.id)) || order[0];
    for (const p of order) if (p !== kept && importance(p) < 1.5) spare.add(p.id);
  }
  // The user's own choices are in; only when they alone would fill it does the best of them count.
  const locked = rows.filter((p) => must.has(p.id));
  const picks = rows.filter((p) => p.choice === 'pick' && !must.has(p.id)).sort((a, b) => rank(b) - rank(a));
  const chosen = [...locked, ...picks.slice(0, Math.max(0, Math.ceil(count * 0.7) - locked.length))];
  const has = new Set(chosen.map((p) => p.id));
  let prev = null;
  const pool = rows.filter((p) => {
    if (has.has(p.id)) return false;
    if (p.choice === 'skip' || spare.has(p.id)) return false;
    if (!p.look && prev && !prev.look && p.t !== null && p.t - prev.t < 4000 && importance(p) < 1.5) return false;
    prev = p;
    return true;
  });
  // Days first, so that a day with a thousand photos doesn't crowd out a quiet one.
  const dayOf = (p) => (p.date_local || '').slice(0, 10);
  const days = new Map();
  for (const m of moments(pool)) { const k = dayOf(m[0]); if (days.has(k)) days.get(k).push(m); else days.set(k, [m]); }
  const faulty = (p) => issuesOf(p).some((x) => x !== 'small');
  const covered = new Map();
  for (const p of chosen) covered.set(dayOf(p), (covered.get(dayOf(p)) || 0) + 1);
  const worth = (list) => ({
    weight: Math.sqrt(list.reduce((n, p) => n + (faulty(p) ? 0.05 : avoid.has(p.id) ? 0.3 : 1), 0)) + list.reduce((n, p) => n + Math.min(3, importance(p)), 0) + (list.some((p) => p.named) ? 2 : 0),
    room: list.length,
  });
  let dayList = [...days.values()];
  const total = dayList.reduce((n, d) => n + d.length, 0);
  const wanted = Math.min(Math.max(0, count - chosen.length), pool.length);
  let weights = dayList.map((d) => { const w = worth(d.flat()); return { ...w, weight: w.weight / (1 + (covered.get(dayOf(d[0][0])) || 0)) }; });
  if (wanted && dayList.length > wanted) {
    const keep = pickDays(dayList.map((d, i) => {
      const at = d.flat().find((p) => p.city || p.country_code);
      return { i, t: d[0][0].t || 0, weight: weights[i].weight, place: at ? `${at.city}|${at.country_code}` : '' };
    }), wanted);
    weights = weights.filter((_, i) => keep.has(i));
    dayList = dayList.filter((_, i) => keep.has(i));
  }
  const perDay = share(weights, wanted);
  dayList.forEach((parts, i) => {
    const slots = share(parts.map(worth), perDay[i]);
    parts.forEach((list, k) => {
      const left = [...list];
      for (let n = 0; n < slots[k]; n++) {
        let top = null;
        let value = -Infinity;
        const near = [...chosen.slice(0, locked.length).filter((q) => q.t !== null && list[0].t !== null && Math.abs(q.t - list[0].t) < 6 * 60 * MINUTE).slice(0, 8), ...chosen.slice(-12)];
        for (const p of left) {
          let same = 0;
          for (const q of near) same = Math.max(same, repeats(p, q));
          const v = quality(p) + importance(p) - 0.7 * same - (faulty(p) ? 0.4 : 0) - (avoid.has(p.id) && importance(p) < 1.5 ? 0.8 : 0);
          if (v > value) { value = v; top = p; }
        }
        left.splice(left.indexOf(top), 1);
        chosen.push(top);
      }
    });
  });
  chosen.sort((a, b) => (a.t || 0) - (b.t || 0) || a.id - b.id);
  return { ids: chosen.map((p) => p.id), of: rows.length, distinct: pool.length + has.size, analysed: rows.filter((p) => p.look).length, moments: total };
}

/** How many photos make a good selection out of `n`: 12 of 40, 30 of 300, 60 of 2,000. */
const usual = (n) => Math.max(1, Math.min(n, Math.round(n <= 12 ? n * 0.6 : 2.6 * Math.pow(n, 0.42))));

/** What is known about one photo, for the viewer. */
function about(id) {
  const [p] = read([id]);
  if (!p) return null;
  return { analysed: !!p.look, quality: p.look ? Math.round(quality(p) * 100) : null, issues: issuesOf(p), protected: !!p.protected, choice: p.choice || null, intended: p.intended || null };
}

module.exports = { MODES_OF_MATCHING, matchingMode, setMatchingMode, unpick, setApart, learned, forget, cosine, sameShot, KINDS, ISSUES, suggestions, compute, _inThread: inThread, dismiss, choose, pick, best, usual, about, group, grounds, read, quality, importance, issuesOf, reasons, moments, share, alike };
