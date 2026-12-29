'use strict';

const path = require('path');
const { Worker } = require('worker_threads');
const { getDb } = require('../../db/database');
const runtimePaths = require('../../runtime-paths');
const { photosSignature } = require('../signature');
const { haversine } = require('../spatial');
const { differences } = require('./features');
const engine = require('./engine');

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
const KINDS = ['duplicate', 'burst', 'similar'];
const ISSUES = ['blurry', 'dark', 'bright', 'small'];

// Weights and thresholds were fitted on half of the INRIA Holidays photos and checked on
// the other half; see Docs/improvement/PHASE3.md.
const alike = (a, b) => { const d = differences(a, b); return 5 - 6.5 * d.hash - 2.2 * d.layout - 2.3 * d.shapes - 6.2 * d.colours; };
const SIMILAR = 1.8;
const IN_BURST = 1.0; // seconds apart, less proof is needed
const BLURRY = 0.3; // 1% of ordinary photos score lower; 95% of those blurred by two pixels do

/* ----------------------------------- one photo ---------------------------------- */

const clamp = (v) => Math.max(0, Math.min(1, v));

/** Technical quality 0..1. Unknown measurements count as average. */
function quality(p) {
  const sharp = p.sharpness === null || p.sharpness === undefined ? 0.6 : clamp((p.sharpness - 0.25) / 0.45);
  let light = 0.7;
  if (p.look) {
    light = 1 - clamp((p.white - 0.03) * 2.2) * 0.6 - clamp((p.black - 0.15) * 1.6) * 0.4 - clamp((45 - p.median) / 45) * 0.35 - clamp((p.median - 190) / 50) * 0.35;
    light -= clamp((90 - (p.high - p.low)) / 90) * 0.3; // flat and grey
  }
  const mp = ((p.width || 0) * (p.height || 0)) / 1e6;
  const size = mp ? clamp(Math.log2(mp * 2) / 4) : 0.5;
  return 0.55 * sharp + 0.3 * clamp(light) + 0.15 * size;
}

/** What the user has shown to care about. Never guessed from the picture. */
const importance = (p) => (p.choice === 'pick' ? 3 : 0) + (p.favorite ? 1.5 : 0) + (p.protected ? 0.3 : 0) + (p.cover ? 0.6 : 0) + (p.inAlbum ? 0.5 : 0);

function issuesOf(p) {
  const out = [];
  if (p.sharpness !== null && p.sharpness < BLURRY) out.push('blurry');
  if (p.look && p.high < 45 && p.median < 12) out.push('dark');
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

const COLUMNS = `p.id, p.date_taken, p.date_local, p.latitude, p.longitude, p.city, p.country_code, p.width, p.height, p.favorite, p.content_hash, p.file_name,
  a.sharpness, a.white, a.black, a.low, a.median, a.high, a.look, c.choice, COALESCE(c.protected, 0) AS protected,
  EXISTS (SELECT 1 FROM event_meta m WHERE m.cover_photo_id = p.id) AS cover,
  EXISTS (SELECT 1 FROM album_photos ap WHERE ap.photo_id = p.id) AS inAlbum`;

function read(ids = null, db = getDb()) {
  const rows = db.prepare(`SELECT ${COLUMNS} FROM photos p
    LEFT JOIN photo_analysis a ON a.photo_id = p.id AND a.content_hash IS p.content_hash
    LEFT JOIN photo_choices c ON c.photo_id = p.id
    WHERE p.status = 'active' AND p.hidden = 0 ${ids ? 'AND p.id IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY p.date_taken, p.id`).all(...(ids ? [JSON.stringify(ids)] : []));
  for (const p of rows) p.t = p.date_taken ? Date.parse(p.date_taken) : null;
  return rows;
}

/* ------------------------------------ groups ------------------------------------ */

/** Photos to choose between: { kind, exact, photos }. `rows` in time order. */
function group(rows) {
  const parent = new Map(rows.map((p) => [p.id, p.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const join = (a, b) => { const x = find(a); const y = find(b); if (x !== y) parent.set(y, x); };

  // The same file twice, then the same picture saved at another size or quality.
  const byHash = new Map();
  for (const p of rows) {
    if (!p.content_hash) continue;
    if (byHash.has(p.content_hash)) join(byHash.get(p.content_hash).id, p.id); else byHash.set(p.content_hash, p);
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
        if (find(p.id) === find(q.id)) continue;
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
      const recent = g.slice(-3).map((q) => ({ z: alike(p.look, q.look), gap: p.t - q.t }));
      const near = recent.some(({ z, gap }) => z > (gap <= 3000 ? IN_BURST : SIMILAR));
      return near && alike(p.look, g[0].look) > IN_BURST ? { g, z: Math.max(...recent.map((r) => r.z)) } : null;
    }).filter(Boolean).sort((a, b) => b.z - a.z)[0];
    if (fits) fits.g.push(p); else { const g = [p]; open.push(g); groups.push(g); }
  }
  for (const photos of groups) {
    if (photos.length < 2) continue;
    const quick = photos.length > 2 && photos.every((p, i) => !i || p.t - photos[i - 1].t <= 3000);
    out.push({ kind: quick ? 'burst' : 'similar', exact: false, photos });
  }
  return out;
}

/* ---------------------------------- suggestions --------------------------------- */

const INLINE = 5000; // above this many photos the work moves to its own thread
let cache = { key: null };

/** Every suggestion of the library, newest first, with what the user dismissed marked. */
async function suggestions() {
  const db = getDb();
  const active = runtimePaths.getActive();
  // total_changes notices favorites, albums and choices made through this connection.
  const key = `${active ? active.sgDir : db.name}|${photosSignature(db)}|${engine.revision()}|${db.prepare('SELECT total_changes()').pluck().get()}`;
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
  const groups = group(rows).map((g) => {
    const best = [...g.photos].sort((a, b) => rank(b) - rank(a))[0];
    return {
      kind: g.kind, exact: g.exact, ids: g.photos.map((p) => p.id), best: best.id, why: reasons(best, g.photos.filter((p) => p !== best)),
      kept: g.photos.filter((p) => p !== best && (p.protected || p.favorite)).map((p) => p.id),
      at: g.photos[0].date_local, dismissed: gone('group', g.photos),
    };
  }).sort((a, b) => (a.at < b.at ? 1 : -1));
  const issues = Object.fromEntries(ISSUES.map((k) => [k, { ids: [], dismissed: [] }]));
  for (const p of rows) {
    if (p.protected || p.favorite || p.choice === 'pick') continue; // the user already said it matters
    for (const k of issuesOf(p)) issues[k][gone(k, [p]) ? 'dismissed' : 'ids'].push(p.id);
  }
  return { groups, issues };
}

function dismiss(kind, ids, restore) {
  if (kind !== 'group' && !ISSUES.includes(kind)) throw Object.assign(new Error('Unknown suggestion.'), { errorCode: 'VALIDATION_ERROR', status: 400 });
  getDb().prepare(restore
    ? 'DELETE FROM suggestion_dismissals WHERE kind = ? AND photo_id IN (SELECT value FROM json_each(?))'
    : 'INSERT OR IGNORE INTO suggestion_dismissals (kind, photo_id) SELECT ?, id FROM photos WHERE id IN (SELECT value FROM json_each(?))').run(kind, JSON.stringify(ids));
}

/** Record a decision: choice is 'pick', 'skip' or null; protect is a yes or no. */
function choose(ids, { choice, protect }) {
  const db = getDb();
  const list = JSON.stringify(ids);
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO photo_choices (photo_id) SELECT id FROM photos WHERE id IN (SELECT value FROM json_each(?))').run(list);
    if (choice !== undefined) db.prepare('UPDATE photo_choices SET choice = ? WHERE photo_id IN (SELECT value FROM json_each(?))').run(['pick', 'skip'].includes(choice) ? choice : null, list);
    if (protect !== undefined) db.prepare('UPDATE photo_choices SET protected = ? WHERE photo_id IN (SELECT value FROM json_each(?))').run(protect ? 1 : 0, list);
    db.prepare('DELETE FROM photo_choices WHERE choice IS NULL AND protected = 0').run();
  })();
}

/** Make `best` the one to keep of its group, taking back an earlier choice there. */
function pick(best, ids) {
  getDb().transaction(() => { choose(ids.filter((id) => id !== best), { choice: null }); choose([best], { choice: 'pick' }); })();
}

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

/**
 * The best `count` of the given photos: spread over days and places, one of each group of
 * similar shots, and what the user cares about first. Works without any analysis, from
 * dates and places alone; then shots within seconds of each other count as similar.
 * @returns {{ids:number[], of:number, distinct:number, analysed:number, moments:number}} ids in time order
 */
function best(ids, count) {
  const rows = read(ids);
  const spare = new Set();
  for (const g of group(rows)) {
    const order = [...g.photos].sort((a, b) => rank(b) - rank(a));
    for (const p of order.slice(1)) if (importance(p) < 1.5) spare.add(p.id);
  }
  let prev = null;
  const pool = rows.filter((p) => {
    if (p.choice === 'skip' || spare.has(p.id)) return false;
    if (!p.look && prev && !prev.look && p.t !== null && p.t - prev.t < 4000 && importance(p) < 1.5) return false;
    prev = p;
    return true;
  });
  // Days first, so that a day with a thousand photos doesn't crowd out a quiet one.
  const days = new Map();
  for (const m of moments(pool)) { const k = (m[0].date_local || '').slice(0, 10); if (days.has(k)) days.get(k).push(m); else days.set(k, [m]); }
  const faulty = (p) => issuesOf(p).some((x) => x !== 'small');
  const worth = (list) => ({ weight: Math.sqrt(list.reduce((n, p) => n + (faulty(p) ? 0.05 : 1), 0)) + list.reduce((n, p) => n + Math.min(3, importance(p)), 0), room: list.length });
  const dayList = [...days.values()];
  const perDay = share(dayList.map((d) => worth(d.flat())), Math.min(count, pool.length));
  const chosen = [];
  dayList.forEach((parts, i) => {
    const slots = share(parts.map(worth), perDay[i]);
    parts.forEach((list, k) => {
      const left = [...list];
      for (let n = 0; n < slots[k]; n++) {
        let top = null;
        let value = -Infinity;
        const near = chosen.slice(-12);
        for (const p of left) {
          let same = 0;
          for (const q of near) {
            if (p.look && q.look) same = Math.max(same, clamp((alike(p.look, q.look) + 1) / 4));
            else if (p.t !== null && q.t !== null) same = Math.max(same, clamp(1 - Math.abs(p.t - q.t) / (5 * MINUTE)));
          }
          const v = quality(p) + importance(p) - 0.7 * same - (faulty(p) ? 0.4 : 0);
          if (v > value) { value = v; top = p; }
        }
        left.splice(left.indexOf(top), 1);
        chosen.push(top);
      }
    });
  });
  chosen.sort((a, b) => (a.t || 0) - (b.t || 0) || a.id - b.id);
  return { ids: chosen.map((p) => p.id), of: rows.length, distinct: pool.length, analysed: rows.filter((p) => p.look).length, moments: dayList.reduce((n, d) => n + d.length, 0) };
}

/** How many photos make a good selection out of `n`: 12 of 40, 30 of 300, 60 of 2,000. */
const usual = (n) => Math.max(1, Math.min(n, Math.round(n <= 12 ? n * 0.6 : 2.6 * Math.pow(n, 0.42))));

/** What is known about one photo, for the viewer. */
function about(id) {
  const [p] = read([id]);
  if (!p) return null;
  return { analysed: !!p.look, quality: p.look ? Math.round(quality(p) * 100) : null, issues: issuesOf(p), protected: !!p.protected, choice: p.choice || null };
}

module.exports = { KINDS, ISSUES, suggestions, compute, _inThread: inThread, dismiss, choose, pick, best, usual, about, group, read, quality, importance, issuesOf, reasons, moments, share, alike };
