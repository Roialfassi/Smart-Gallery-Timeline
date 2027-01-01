'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const express = require('express');
const { getDb, getMeta } = require('../db/database');
const runtimePaths = require('../runtime-paths');
const queries = require('./queries');
const tags = require('./tags');
const grouping = require('../services/grouping');
const search = require('../services/search');
const { library, matching } = require('../services/library');
const albums = require('../services/albums');
const events = require('../services/events');
const memories = require('../services/memories');
const { exportCopies, checkDestination } = require('../services/exportcopies');
const { buildJourneys } = require('../services/journeys');
const analysis = require('../services/analysis/engine');
const curation = require('../services/analysis/curation');
const evaluation = require('../services/analysis/evaluation');
const trials = require('../services/analysis/trials');
const discovery = require('../services/discovery/engine');
const model = require('../services/discovery/model');
const backups = require('../db/backups');
const worldmap = require('../services/worldmap');
const places = require('../services/places');
const corrections = require('../services/corrections');
const mapgroups = require('../services/mapgroups');

/**
 * Routes behind search, the photo grid, selections, albums, events and Home. All of
 * them need an open project; server.js mounts them after that check.
 */

const MAX_IDS = 200000;
const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });

/** The photo ids of a request, or an error a person can read. */
function idList(value, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || value.length > MAX_IDS || !value.every((v) => Number.isSafeInteger(v) && v > 0)) {
    throw fail('VALIDATION_ERROR', 'The selection could not be read.');
  }
  if (!value.length && !allowEmpty) throw fail('VALIDATION_ERROR', 'Select some photos first.');
  return value;
}

/**
 * Changes whenever a stored picture may differ from the last time it was asked for.
 * The folder is part of it because a copied project keeps its id.
 */
function imageVersion() {
  const active = runtimePaths.getActive();
  const place = crypto.createHash('sha1').update(active.sgDir).digest('hex').slice(0, 8);
  return `${getMeta(getDb(), 'image_revision') || 0}-${place}`;
}

/* ------------------------------------ copies ------------------------------------ */

const copyBus = new EventEmitter();
copyBus.setMaxListeners(50);
let copyState = { running: false, lastEvent: null, terminal: null };
let copyController = null;
let copyDone = Promise.resolve();

function startCopies(photoIds, destination) {
  if (copyState.running) throw fail('BUSY', 'Photos are already being copied.', 409);
  checkDestination(destination);
  copyController = new AbortController();
  copyState = { running: true, lastEvent: null, terminal: null };
  const finish = (terminal) => { copyState = { running: false, lastEvent: null, terminal }; copyBus.emit('progress', terminal); };
  copyDone = exportCopies({
    photoIds, destination, signal: copyController.signal,
    onProgress: (evt) => { copyState.lastEvent = evt; copyBus.emit('progress', evt); },
  }).then((r) => finish({ phase: r.cancelled ? 'cancelled' : 'complete', ...r }),
    (e) => finish({ phase: 'fatal', message: e.message, errorCode: e.errorCode }));
}

const copies = {
  running: () => copyState.running,
  stop: () => { if (copyController) copyController.abort(); return copyDone; },
};

/* ------------------------------------ routes ------------------------------------ */

function libraryRoutes() {
  const r = express.Router();

  // --- Photo grid ---
  r.get('/layout', (req, res) => {
    const { mode, step, order, group, ...filters } = req.query;
    let found = grouping.layout(filters, { mode, step, order, group });
    if (group && !found.total) {
      // The event was named after its first photo, which may have changed since.
      const now = grouping.groupAround(Number(String(group).slice(1)), { mode, step });
      if (now) found = grouping.layout(filters, { mode, step, order, group: now.id });
    }
    res.json(found);
  });

  // Details for photos already known by id, in the order asked for.
  r.post('/photos/batch', (req, res) => {
    const ids = idList(req.body && req.body.ids, { allowEmpty: true });
    if (ids.length > 5000) throw fail('VALIDATION_ERROR', 'Ask for fewer photos at once.');
    const rows = getDb().prepare(
      `SELECT id, file_name, folder_name, date_taken, date_local, latitude, longitude, country_code, city, width, height, favorite
       FROM photos WHERE status = 'active' AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
    const byId = new Map(rows.map((p) => [p.id, p]));
    res.json({ photos: ids.map((id) => byId.get(id)).filter(Boolean) });
  });

  // --- Search ---
  r.get('/search', (req, res) => {
    const q = String(req.query.q || '');
    const { where, params } = queries.buildFilters({ q });
    const found = matching(where, params);
    const preview = []; // favorites first, then the newest
    if (req.query.suggest !== '0' && found.size) {
      const { rows } = library();
      const loved = new Set(getDb().prepare('SELECT id FROM photos WHERE favorite = 1').pluck().all());
      const rest = [];
      for (let i = rows.length - 1; i >= 0 && preview.length < 6; i--) {
        if (!found.has(rows[i].id)) continue;
        if (loved.has(rows[i].id)) preview.push(rows[i].id); else if (rest.length < 6) rest.push(rows[i].id);
      }
      preview.push(...rest.slice(0, 6 - preview.length));
    }
    const { words, filter } = search.describe(q);
    const visual = words && words.length > 2 ? { words, filter, state: !model.installed() ? 'missing' : discovery.usable() ? 'ok' : 'off' } : null;
    res.json({
      q, visual,
      tokens: search.parse(q).map(({ type, label, not, or, without, code }) => ({ type, label, not, or, without, code })),
      total: found.size,
      preview,
      suggestions: req.query.suggest === '0' ? [] : search.suggest(q),
    });
  });

  const plainWords = (w) => w.trim().toLowerCase().replace(/\s+/g, ' ');
  /*
   * Photos that look like the words of a search, apart from those that match it exactly.
   * `level`: 'strong' | 'possible' | 'none'. With 'none' the nearest few are included, for
   * someone who wants to see them anyway.
   */
  r.get('/search/visual', async (req, res) => {
    const q = String(req.query.q || '');
    const { words, filter } = search.describe(q);
    // The model learned English. In other scripts it finds things just as readily, and all wrong.
    const foreign = /[^\p{Script=Latin}\P{L}]/u.test(words);
    const state = !words ? 'exact' : foreign ? 'language' : !model.installed() ? 'missing' : !discovery.usable() ? 'off' : 'ok';
    if (state !== 'ok') { res.json({ state, words, filter }); return; }
    const started = performance.now();
    const among = filter ? (({ where, params }) => matching(where, params))(queries.buildFilters({ q: filter })) : null;
    if (among && !among.size) { res.json({ state, words, filter, level: 'none', strong: [], possible: [], nearest: [], compared: 0 }); return; }
    const found = await discovery.find(words, among);
    const { where, params } = queries.buildFilters({ q });
    const exact = matching(where, params);
    const no = new Set(getDb().prepare('SELECT p.id FROM visual_rejections v JOIN photos p ON p.content_hash = v.content_hash WHERE v.words = ?').pluck().all(plainWords(words)));
    const other = (list) => list.filter((id) => !exact.has(id) && !no.has(id));
    const [strong, possible, nearest] = [other(found.strong), other(found.possible), other(found.nearest)];
    const { total, described } = discovery.status();
    res.json({ state, words, filter, level: strong.length ? 'strong' : possible.length ? 'possible' : 'none', strong, possible, nearest: strong.length || possible.length ? [] : nearest, exact: exact.size, compared: found.compared, rejected: no.size, described, total, ms: Math.round(performance.now() - started) });
  });

  // "This doesn't show it": holds for these words only. Without `ids`, all marks for the words are taken back.
  r.post('/search/visual/irrelevant', (req, res) => {
    const { words } = search.describe(String(req.body.q || ''));
    if (!words) throw fail('VALIDATION_ERROR', 'Search for something first.');
    const db = getDb();
    const key = plainWords(words);
    let changed;
    if (req.body.undo) {
      changed = req.body.ids ? db.prepare('DELETE FROM visual_rejections WHERE words = ? AND content_hash IN (SELECT content_hash FROM photos WHERE id IN (SELECT value FROM json_each(?)))').run(key, JSON.stringify(idList(req.body.ids))).changes
        : db.prepare('DELETE FROM visual_rejections WHERE words = ?').run(key).changes;
    } else {
      changed = db.prepare('INSERT OR IGNORE INTO visual_rejections (words, content_hash, at) SELECT DISTINCT ?, content_hash, ? FROM photos WHERE content_hash IS NOT NULL AND id IN (SELECT value FROM json_each(?))')
        .run(key, new Date().toISOString(), JSON.stringify(idList(req.body.ids))).changes;
    }
    evaluation.irrelevant(changed, !!req.body.undo);
    res.json({ ok: true, changed });
  });

  // --- Searching by content: the optional download and what it worked out ---
  r.get('/discovery', (req, res) => res.json(discovery.status()));
  r.post('/discovery/download', (req, res) => {
    if (!req.body || req.body.agreed !== true) throw fail('VALIDATION_ERROR', 'The download needs your agreement.');
    model.download();
    const db = getDb();
    // It was asked for in this library, so this library is where it is put to use.
    model.finished().then(() => { if (model.installed() && runtimePaths.getActive() && getDb() === db) discovery.start(); }).catch(() => {});
    res.json(discovery.status());
  });
  r.post('/discovery/cancel', async (req, res) => { await model.cancel(); res.json(discovery.status()); });
  r.post('/discovery/start', (req, res) => res.json(discovery.start()));
  r.post('/discovery/pause', async (req, res) => res.json(await discovery.pause()));
  r.post('/discovery/warm', (req, res) => { discovery.warm(); res.json({ ok: true }); });
  r.delete('/discovery', async (req, res) => {
    await discovery.clear();
    if (req.query.model === '1') await model.remove();
    res.json(discovery.status());
  });

  // --- Copies of the catalog. Putting one back is in server.js, as the library is closed for it. ---
  r.get('/backups', (req, res) => res.json({ backups: backups.list(), folder: require('path').join(runtimePaths.getActive().sgDir, 'backups') }));
  r.post('/backups', async (req, res) => res.json({ ok: true, ...await backups.make('manual') }));

  // --- The user's own judgement of the recommendations; stays in the catalog ---
  r.get('/evaluation', (req, res) => res.json(evaluation.report()));
  r.post('/evaluation', (req, res) => { evaluation.setOn(!!(req.body && req.body.on)); res.json(evaluation.report()); });
  r.delete('/evaluation', (req, res) => { evaluation.clear(); res.json(evaluation.report()); });
  // The guided evaluation, on photos the user chose for it.
  r.post('/evaluation/compare', async (req, res) => res.json(await trials.compare(req.body.task, idList(req.body.ids), { best: req.body.best })));
  r.post('/evaluation/answer', (req, res) => { trials.answer(req.body.token, req.body.choice); res.json({ ok: true }); });
  r.post('/evaluation/note', (req, res) => { trials.note(req.body || {}); res.json({ ok: true }); });

  // --- Selections ---
  r.post('/photos/favorite', (req, res) => {
    const ids = idList(req.body && req.body.ids);
    const { changes } = getDb().prepare('UPDATE photos SET favorite = ? WHERE id IN (SELECT value FROM json_each(?)) AND favorite <> ?')
      .run(req.body.favorite ? 1 : 0, JSON.stringify(ids), req.body.favorite ? 1 : 0);
    res.json({ ok: true, changed: changes });
  });

  // Hidden photos stay on disk and in the catalog; they are only left out of browsing.
  r.post('/photos/hide', (req, res) => {
    const ids = idList(req.body && req.body.ids);
    const db = getDb();
    const { changes } = db.prepare('UPDATE photos SET hidden = ? WHERE id IN (SELECT value FROM json_each(?))')
      .run(req.body.hidden ? 1 : 0, JSON.stringify(ids));
    require('../services/rollups').rebuildAll();
    res.json({ ok: true, changed: changes });
  });
  r.get('/photos/hidden', (req, res) => {
    res.json({ ids: getDb().prepare("SELECT id FROM photos WHERE hidden = 1 AND status = 'active' ORDER BY date_taken DESC").pluck().all() });
  });

  r.post('/photos/tags', (req, res) => {
    const { ids, add, remove } = req.body || {};
    res.json({ ok: true, ...tags.bulkEdit(idList(ids), { add, remove }) });
  });
  r.post('/photos/tags/common', (req, res) => res.json({ tags: tags.tagsOf(idList(req.body && req.body.ids)) }));

  r.post('/copies', (req, res) => {
    startCopies(idList(req.body && req.body.ids), req.body.destination);
    res.json({ started: true });
  });
  r.post('/copies/cancel', (req, res) => { if (copyState.running) copies.stop(); res.json({ ok: true }); });
  r.get('/copies/status', (req, res) => res.json(copyState));
  r.get('/copies/stream', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    const send = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    send({ phase: 'connected', copyState });
    copyBus.on('progress', send);
    req.on('close', () => copyBus.off('progress', send));
  });

  // --- Albums ---
  r.get('/albums', (req, res) => res.json({ albums: albums.list() }));
  r.post('/albums', (req, res) => {
    const { name, ids = [] } = req.body || {};
    res.json({ ok: true, album: albums.create(name, idList(ids, { allowEmpty: true })) });
  });
  r.get('/albums/:id', (req, res) => res.json(albums.layout(req.params.id)));
  r.patch('/albums/:id', (req, res) => { albums.update(req.params.id, req.body || {}); res.json({ ok: true }); });
  r.delete('/albums/:id', (req, res) => { albums.remove(req.params.id); res.json({ ok: true }); });
  r.post('/albums/:id/photos', (req, res) => res.json({ ok: true, added: albums.add(req.params.id, idList(req.body && req.body.ids)) }));
  r.post('/albums/:id/remove', (req, res) => res.json({ ok: true, removed: albums.removePhotos(req.params.id, idList(req.body && req.body.ids)) }));
  r.post('/albums/:id/order', (req, res) => { albums.reorder(req.params.id, idList(req.body && req.body.ids)); res.json({ ok: true }); });

  // --- Events ---
  const zoom = ({ mode, step }) => ({ mode, step });
  r.post('/events/update', (req, res) => {
    const { photoId, title, coverPhotoId } = req.body || {};
    res.json({ ok: true, ...events.update(photoId, { title, coverPhotoId, ...zoom(req.body) }) });
  });
  r.post('/events/split', (req, res) => res.json({ ok: true, ...events.split(Number(req.body.photoId), zoom(req.body)) }));
  r.post('/events/merge', (req, res) => res.json({ ok: true, ...events.merge(Number(req.body.photoId), req.body.direction, zoom(req.body)) }));
  r.post('/events/reset', (req, res) => res.json({ ok: true, ...events.reset(Number(req.body.photoId), zoom(req.body)) }));

  // --- Photo analysis and recommendations. Nothing here changes, hides or deletes a photo. ---
  r.get('/analysis', (req, res) => res.json(analysis.status()));
  r.post('/analysis/start', (req, res) => res.json(analysis.start({ only: req.body && req.body.ids ? idList(req.body.ids) : null })));
  r.post('/analysis/stop', async (req, res) => { await analysis.stop(); res.json(analysis.status()); });
  r.post('/analysis/mode', async (req, res) => res.json(await analysis.setMode(req.body && req.body.mode)));
  r.delete('/analysis', async (req, res) => res.json(await analysis.clear()));
  r.get('/suggestions', async (req, res) => res.json(await curation.suggestions()));
  r.post('/suggestions/dismiss', (req, res) => { curation.dismiss(req.body.kind, idList(req.body.ids), !!req.body.restore); evaluation.dismissed(1, !!req.body.restore); res.json({ ok: true }); });
  r.post('/suggestions/pick', (req, res) => {
    const ids = idList(req.body.ids);
    if (!ids.includes(req.body.best)) throw fail('VALIDATION_ERROR', 'Choose a photo of the group.');
    curation.pick(req.body.best, ids);
    evaluation.bestChosen(req.body.suggested, req.body.best, ids);
    res.json({ ok: true });
  });
  r.post('/suggestions/unpick', (req, res) => { curation.unpick(Number(req.body.id)); evaluation.bestUndone(Number(req.body.id)); res.json({ ok: true }); });
  // These photos don't belong together; with `out`, only that one doesn't.
  r.post('/suggestions/apart', (req, res) => {
    const ids = idList(req.body.ids);
    if (ids.length > 500) throw fail('VALIDATION_ERROR', 'Choose fewer photos.');
    const out = req.body.out === undefined || req.body.out === null ? null : Number(req.body.out);
    curation.setApart(ids, { out, undo: !!req.body.undo });
    if (req.body.undo) evaluation.groupUndone(ids); else evaluation.groupWrong(ids, out === null);
    res.json({ ok: true });
  });
  r.post('/suggestions/mode', (req, res) => { curation.setMatchingMode(req.body && req.body.mode); res.json({ ok: true, mode: curation.matchingMode() }); });
  r.delete('/suggestions/taste', (req, res) => { curation.forget(); res.json({ ok: true }); });
  r.post('/photos/choice', (req, res) => { curation.choose(idList(req.body.ids), { choice: req.body.choice, protect: req.body.protect, intended: req.body.intended }); res.json({ ok: true }); });
  r.get('/photos/:id/quality', (req, res) => res.json(curation.about(Number(req.params.id)) || {}));
  r.post('/best', (req, res) => {
    const ids = idList(req.body && req.body.ids);
    res.json(curation.best(ids, Math.min(500, Math.max(1, Math.round(Number(req.body.count)) || curation.usual(ids.length)))));
  });

  // --- Home ---
  r.get('/home', (req, res) => {
    // The page sends its own date, so that "today" is the user's day.
    const day = /^(\d{4})-(\d\d)-(\d\d)$/.exec(String(req.query.today || ''));
    res.json(memories.home(day ? { now: new Date(+day[1], +day[2] - 1, +day[3], 12) } : {}));
  });
  r.get('/memories/hidden', (req, res) => res.json({ hidden: memories.hides().list }));
  r.post('/memories/hide', (req, res) => { memories.hide(req.body.kind, req.body.key); res.json({ ok: true }); });
  r.post('/memories/unhide', (req, res) => { memories.unhide(req.body.kind, req.body.key); res.json({ ok: true }); });

  // The ids of a search ({ q }) or of a selection ({ ids }), oldest first.
  r.post('/photos/ids', (req, res) => {
    const { q, ids } = req.body || {};
    const { where, params } = queries.buildFilters(ids ? { ids: idList(ids, { allowEmpty: true }) } : { q });
    res.json({ ids: getDb().prepare(`SELECT id FROM photos WHERE ${where} ORDER BY date_taken, id`).pluck().all(params) });
  });

  // Routes between photos, without the points that would fall on top of each other.
  r.post('/routes', (req, res) => {
    const { q, ids } = req.body || {};
    const { tracks, stats } = buildJourneys(ids ? { ids: idList(ids, { allowEmpty: true }) } : { q });
    res.json({
      stats,
      tracks: tracks.map(({ points, ...t }) => {
        const line = [];
        let last = null;
        points.forEach((p, i) => {
          if (last && i < points.length - 1 && Math.abs(p.lat - last.lat) < 0.002 && Math.abs(p.lon - last.lon) < 0.002) return;
          line.push([Math.round(p.lat * 1e4) / 1e4, Math.round(p.lon * 1e4) / 1e4]);
          last = p;
        });
        return { ...t, line };
      }),
    });
  });

  // --- Map: just enough to place every photo ---
  // --- Where and when photos were taken, as the user says ---
  r.get('/places/find', (req, res) => res.json({ places: places.find(req.query.q) }));
  r.get('/places/near', (req, res) => res.json(places.near(Number(req.query.lat), Number(req.query.lon), Math.min(400, Math.max(5, Number(req.query.reach) || 60)))));
  r.post('/places/suggest', (req, res) => res.json(places.suggest(idList(req.body && req.body.ids))));
  // Only ever called because the user said so. Photo files are not written to.
  const said = (fn) => (req, res) => { const b = req.body || {}; res.json({ ok: true, ...fn(idList(b.ids), b) }); };
  r.post('/places/set', said((ids, b) => corrections.setPlace(ids, b.place, { replace: b.replace === true })));
  r.post('/places/remove', said(corrections.removePlace));
  r.post('/places/recorded', said(corrections.recordedPlace));
  r.post('/dates/set', said((ids, b) => (b.shift === undefined ? corrections.setDate(ids, b) : corrections.shiftDate(ids, Number(b.shift)))));
  r.post('/dates/remove', said(corrections.removeDate));
  r.post('/dates/recorded', said(corrections.recordedDate));
  r.post('/corrections/undo', (req, res) => res.json({ ok: true, ...corrections.undo(String(req.body && req.body.token)) }));
  r.post('/map/groups', (req, res) => {
    const { q, ids, by, apart, need } = req.body || {};
    res.json(mapgroups.groups(ids ? { ids: idList(ids, { allowEmpty: true }) } : { q }, { by, apart: !!apart, need }));
  });

  r.get('/outlines', (req, res) => { res.set('Cache-Control', 'private, max-age=86400').type('json').send(worldmap.outlines()); });

  r.all('/geo/index', (req, res) => {
    const { q, ids } = req.method === 'POST' ? req.body || {} : req.query;
    const { where, params } = queries.buildFilters(ids ? { ids: idList(ids, { allowEmpty: true }) } : { q });
    const rows = getDb().prepare(`SELECT id, latitude, longitude FROM photos WHERE ${where} AND latitude IS NOT NULL ORDER BY date_taken, id`).raw().all(params);
    res.json({
      ids: rows.map((p) => p[0]), lats: rows.map((p) => Math.round(p[1] * 1e5) / 1e5), lons: rows.map((p) => Math.round(p[2] * 1e5) / 1e5),
    });
  });

  return r;
}

module.exports = { libraryRoutes, copies, imageVersion };
