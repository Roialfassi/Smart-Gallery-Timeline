'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const { EventEmitter } = require('events');
const config = require('../config');
const pkg = require('../../package.json');
const runtimePaths = require('../runtime-paths');
const { getDb, getMeta, refusal } = require('../db/database');
const security = require('./security');
const queries = require('./queries');
const thumbnails = require('../services/thumbnails');
const { scanDirectory } = require('../services/scanner');
const { buildJourneys } = require('../services/journeys');
const segments = require('../services/segments');
const grouping = require('../services/grouping');
const clustering = require('../services/clustering');
const { recommend } = require('../services/recommend');
const tags = require('./tags');
const { exportMp4, exportStory, renderStoryStill, estimateExport, renderPreviewFrame } = require('../services/exportvideo');
const project = require('../services/project');
const stories = require('../services/stories');
const memories = require('../services/memories');
const evaluation = require('../services/analysis/evaluation');
const search = require('../services/search');
const { findDuplicateGroups } = require('../db/duplicates');
const importer = require('../services/importer');
const fsbrowse = require('../services/fsbrowse');
const { isBrowserNative } = require('../services/imagedecode');
const { libraryRoutes, copies, imageVersion } = require('./library-routes');
const analysis = require('../services/analysis/engine');
const discovery = require('../services/discovery/engine');
const backups = require('../db/backups');

const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.heic': 'image/heic', '.heif': 'image/heif',
};

function err(res, code, status, message, details) {
  res.status(status).json({ errorCode: code, message, details: details || {} });
}

// Wrap async handlers so rejections become structured 500s.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * In-process scan/import coordinator: one job at a time, progress via SSE.
 * Scans and imports share this so the same progress bar + /api/scan/stream serve both.
 */
const scanBus = new EventEmitter();
scanBus.setMaxListeners(50);
let scanState = { running: false, lastSummary: null, lastEvent: null, path: null, terminal: null };

// Kept out of the state objects, which are sent to clients as JSON.
let scanJob = null;   // { controller, done } while running
let exportJob = null;

/** Track a job so it can be cancelled and awaited. `done` never rejects. */
function trackJob(promise, controller) {
  return { controller, done: promise.then(() => {}, () => {}) };
}

function runProgressJob(job, meta = {}) {
  if (scanState.running) return Promise.reject(new Error('A scan or import is already in progress'));
  const controller = new AbortController();
  const promise = progressJob(job, meta, controller.signal);
  scanJob = trackJob(promise, controller);
  return promise;
}

async function progressJob(job, meta, signal) {
  scanState = { running: true, lastSummary: null, lastEvent: null, terminal: null, ...meta };
  try {
    const summary = await job((evt) => {
      scanState.lastEvent = evt;
      scanBus.emit('progress', evt);
    }, signal);
    scanState.running = false;
    scanState.lastSummary = summary;
    // Remember the terminal event. A client that attaches to the SSE stream
    // *after* a fast job already finished (notably the one-click demo import,
    // which starts before the UI subscribes) reads this from the connect
    // snapshot and finalizes, instead of waiting on an event it already missed.
    scanState.terminal = { phase: 'complete', summary };
    scanBus.emit('progress', scanState.terminal);
    if (project.getActive()) resumeBackground();
    return summary;
  } catch (e) {
    scanState.running = false;
    scanState.terminal = {
      phase: 'fatal', message: e.message, errorCode: e.errorCode,
      summary: (e.details && e.details.summary) || undefined, // work kept before it stopped
    };
    scanBus.emit('progress', scanState.terminal);
    throw e;
  }
}

const runScan = (targetPath, { confirmMissing = false, quiet = false } = {}) =>
  runProgressJob((onProgress, signal) => scanDirectory(targetPath, { onProgress, signal, confirmMissing }), { path: targetPath, quiet });

/** The app looks for new photos by itself. That never holds up something the user asked for; what it found so far is kept. */
async function endQuietScan() {
  if (!scanState.running || !scanState.quiet || !scanJob) return;
  scanJob.controller.abort();
  await scanJob.done;
}

/** In-process MP4 export coordinator: one export at a time, progress via SSE. */
const exportBus = new EventEmitter();
exportBus.setMaxListeners(50);
let exportState = { running: false, lastResult: null, lastEvent: null, error: null, terminal: null };

function runExport(options) {
  if (exportState.running) return Promise.reject(new Error('An export is already in progress'));
  const controller = new AbortController();
  const promise = exportJobBody(options, controller.signal);
  exportJob = trackJob(promise, controller);
  return promise;
}

async function exportJobBody(options, signal) {
  exportState = { running: true, lastResult: null, lastEvent: null, error: null, terminal: null };
  try {
    const result = await (options.storyId ? exportStory : exportMp4)({
      ...options,
      signal,
      onProgress: (evt) => {
        exportState.lastEvent = evt;
        exportBus.emit('progress', evt);
      },
    });
    exportState.running = false;
    exportState.lastResult = result;
    // Same late-subscriber snapshot as scans: an export that fails (or
    // finishes) before the client's stream attaches is still observable.
    exportState.terminal = { phase: 'complete', ...result };
    exportBus.emit('progress', exportState.terminal);
    return result;
  } catch (e) {
    exportState.running = false;
    exportState.error = e.message;
    exportState.terminal = e.errorCode === 'CANCELLED'
      ? { phase: 'cancelled' }
      : { phase: 'fatal', message: e.message, errorCode: e.errorCode };
    exportBus.emit('progress', exportState.terminal);
    throw e;
  }
}

/** Export state for clients. A video made in one project is not shown in another. */
function exportSnapshot() {
  const { lastResult } = exportState;
  if (!lastResult) return exportState;
  const rel = path.relative(runtimePaths.paths().cacheDir, lastResult.path);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return exportState;
  return { running: false, lastResult: null, lastEvent: null, error: null, terminal: null };
}

/** The export options a client may set; the exporter validates their values. */
function exportOptions(body) {
  const out = {};
  for (const key of ['photoIds', 'filters', 'excludeIds', 'secondsPerPhoto', 'aspect', 'quality',
    'transition', 'motion', 'background', 'title', 'musicPath']) {
    if (body && body[key] !== undefined) out[key] = body[key];
  }
  return out;
}

/**
 * Background jobs read and write the *active* project's catalog. Re-pointing
 * the catalog mid-job would close the database under them and send their
 * remaining writes (thumbnails, rollups, tags, export.mp4) into the other
 * project — so project changes wait until no job is running.
 */
function busyJob() {
  if (scanState.running) return 'a scan or import';
  if (exportState.running) return 'a video export';
  if (copies.running()) return 'copying photos';
  return null;
}

// Analysis waits for these; it never holds up opening another library, see below.
analysis.waitFor(() => (scanState.running ? 'scan' : exportState.running ? 'video' : copies.running() ? 'copies' : null));

discovery.waitFor(() => (scanState.running ? 'scan' : exportState.running ? 'video' : copies.running() ? 'copies' : null));

// Another computer has the library now, so nothing here may write to it any more.
project.onLost(() => { shutdown().catch((e) => console.error(`[project] ${e.message}`)); });

/** What goes on by itself in an open library: each only if the user wants it. */
function resumeBackground() {
  analysis.resume();
  discovery.resume();
  backups.schedule();
}

/**
 * Stop background work and close the catalog, for a clean exit. Waits a bounded
 * time: a job stuck on a dead network drive must not keep the app from closing.
 */
async function shutdown({ timeoutMs = 5000 } = {}) {
  const jobs = [analysis.stop(), discovery.stop(), discovery.closeSearch(), require('../services/discovery/model').cancel()];
  if (scanState.running && scanJob) { scanJob.controller.abort(); jobs.push(scanJob.done); }
  if (exportState.running && exportJob) { exportJob.controller.abort(); jobs.push(exportJob.done); }
  if (copies.running()) jobs.push(copies.stop());
  let timer;
  const timeout = new Promise((r) => { timer = setTimeout(r, timeoutMs); });
  await Promise.race([Promise.all(jobs), timeout]);
  clearTimeout(timer);
  const { killActive } = require('../services/exportvideo');
  if (typeof killActive === 'function') { try { await killActive(); } catch (_) { /* already gone */ } }
  project.closeProject();
}

/*
 * Every catalog file we serve lives under the project's `.smartgallery/` folder,
 * and `res.sendFile` defaults to `dotfiles: 'ignore'` — which reports a existing
 * file as "Not Found" when any path segment starts with a dot. These paths are
 * built by us from database rows, never from user-supplied request paths, so
 * allowing dotfiles here doesn't widen what a caller can reach.
 */
const SEND_FILE_OPTS = { dotfiles: 'allow' };

/*
 * Photo ids start at 1 in every project and a photo's content can change, so an
 * image is never reused without asking. sendFile's ETag makes that a cheap 304.
 * The exception is an address naming the current image version (see imageVersion):
 * that one changes with the content, so scrolling back needs no request at all.
 */
const IMAGE_CACHE = 'private, no-cache';
const cacheFor = (req) => (req.query.v && req.query.v === imageVersion() ? 'private, max-age=604800, immutable' : IMAGE_CACHE);

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  // Before anything else, so a refused request never reaches a parser or route.
  app.use(security.guard({ allowRemote: process.env.SGT_ALLOW_REMOTE === '1' }));
  // Import endpoints POST arbitrarily long arrays of source paths; the 100kb
  // express default 413s a large multi-select, so widen the JSON body cap.
  app.use(express.json({ limit: '5mb' }));

  const pub = path.join(config.paths.root, 'public');
  app.use(express.static(pub));

  // --- Health ---
  app.get('/api/health', (req, res) => res.json({ ok: true, app: 'smart-gallery-timeline', version: pkg.version }));

  // --- Projects (no active project required) ---
  app.get('/api/projects/active', (req, res) => {
    const active = project.getActive();
    res.json({ project: active && { ...active, imageVersion: imageVersion() } });
  });

  // Can the photo folder be read, or is its drive unplugged?
  app.get('/api/projects/connection', wrap(async (req, res) => {
    if (!project.getActive() && project.closedBy()) return res.json({ connected: false, closed: project.closedBy() });
    return res.json({ connected: await project.isConnected() });
  }));
  app.get('/api/projects/recent', wrap(async (req, res) => {
    res.json({ projects: await project.listRecentChecked() });
  }));

  // Forgets the shortcut only; the folder and its photos are left alone.
  app.post('/api/projects/recent/remove', wrap((req, res) => {
    res.json({ ok: true, removed: project.removeRecent(req.body && req.body.baseDir) });
  }));

  // Every route that (re)activates a project must not run while a job is in flight.
  // Settled first, so that the refusal below is only for jobs the user started.
  app.use(['/api/projects/new', '/api/projects/open', '/api/projects/demo', '/api/projects/link', '/api/projects/reconnect', '/api/projects/restore', '/api/projects/start-again'], async (req, res, next) => {
    await endQuietScan();
    const busy = busyJob();
    if (!busy) {
      await Promise.all([analysis.stop(), discovery.stop()]); // they continue where they were when this library is opened again
      await discovery.closeSearch();
      res.on('finish', () => { if (project.getActive() && !busyJob()) resumeBackground(); });
      return next();
    }
    return err(res, 'WRITE_LOCK_FAILED', 409, `Wait for ${busy} to finish before switching libraries.`);
  });

  app.post('/api/projects/new', wrap((req, res) => {
    const { baseDir, name, confirmed } = req.body || {};
    if (!baseDir || !String(baseDir).trim()) {
      return err(res, 'INVALID_IMAGE_FORMAT', 400, 'Choose a folder for the library.');
    }
    if (project.isProject(baseDir)) {
      return err(res, 'WRITE_LOCK_FAILED', 409,
        'That folder is already a library. Choose Open a library instead.', { path: baseDir });
    }
    // A new project indexes its folder straight away, so check risky places first.
    const warnings = fsbrowse.locationWarnings(baseDir);
    if (warnings.length && confirmed !== true) {
      return err(res, 'NEEDS_CONFIRMATION', 409, warnings.map((w) => w.message).join(' '), { warnings });
    }
    try {
      const active = project.createProject({ baseDir, name });
      res.json({ ok: true, project: active });
    } catch (e) {
      return err(res, e.errorCode || 'INTERNAL_ERROR', 400, e.message, e.details);
    }
  }));

  // Browse a folder where it is. Nothing is written into it.
  app.post('/api/projects/link', wrap((req, res) => {
    const { baseDir, name, confirmed, separate } = req.body || {};
    if (!baseDir || !String(baseDir).trim()) return err(res, 'VALIDATION_ERROR', 400, 'Choose the folder that holds your photos.');
    // Choosing a folder that is already a library just opens it.
    if (project.isProject(baseDir) || project.findLinked(baseDir)) {
      return res.json({ ok: true, project: project.openProject(baseDir), existing: true });
    }
    const warnings = fsbrowse.locationWarnings(baseDir).filter((w) => w.code !== 'INSIDE_PROJECT');
    if (warnings.length && confirmed !== true) {
      return err(res, 'NEEDS_CONFIRMATION', 409, warnings.map((w) => w.message).join(' '), { warnings });
    }
    res.json({ ok: true, project: project.linkProject({ baseDir, name, separate: separate === true }), existing: false });
  }));

  app.post('/api/projects/reconnect', wrap((req, res) => {
    res.json({ ok: true, project: project.reconnect(req.body && req.body.baseDir) });
  }));

  // Copies of a catalog, also for a library that can't be opened any more.
  app.get('/api/projects/backups', wrap((req, res) => res.json({ backups: project.backupsOf(req.query.baseDir, req.query.from) })));
  app.post('/api/projects/restore', wrap((req, res) => {
    const { baseDir, name, file } = req.body || {};
    res.json({ ok: true, ...project.restore(baseDir, name, file) });
  }));
  // A new catalog for a library that lost its own. Never happens by itself.
  app.post('/api/projects/start-again', wrap((req, res) => {
    const { baseDir, confirmed } = req.body || {};
    if (confirmed !== true) return err(res, 'NEEDS_CONFIRMATION', 409, 'Albums, tags, favorites, names and stories start from nothing.');
    return res.json({ ok: true, project: project.startAgain(baseDir) });
  }));

  app.post('/api/projects/open', wrap((req, res) => {
    const { baseDir } = req.body || {};
    try {
      const active = project.openProject(baseDir);
      res.json({ ok: true, project: active });
    } catch (e) {
      return err(res, e.errorCode || 'INTERNAL_ERROR', e.errorCode === 'PATH_NOT_FOUND' ? 404 : 400, e.message, e.details);
    }
  }));

  // --- One-click demo: open/create a project and import the bundled library ---
  app.post('/api/projects/demo', wrap((req, res) => {
    const demoSrc = path.join(config.paths.root, 'demo-photos');
    if (!fs.existsSync(demoSrc)) {
      return err(res, 'PATH_NOT_FOUND', 404, 'Demo library not found on disk. Run "npm run seed" first.');
    }
    const baseDir = path.join(config.paths.cacheDir, 'Demo Library');
    let active;
    try {
      active = project.isProject(baseDir)
        ? project.openProject(baseDir)
        : project.createProject({ baseDir, name: 'Demo Library' });
    } catch (e) {
      return err(res, e.errorCode || 'INTERNAL_ERROR', 400, e.message, e.details);
    }
    const count = getDb().prepare("SELECT COUNT(*) n FROM photos WHERE status='active'").get().n;
    if (count === 0 || getMeta(getDb(), 'import_unfinished')) {
      if (scanState.running) return err(res, 'WRITE_LOCK_FAILED', 409, 'A scan or import is already running');
      const sources = fs.readdirSync(demoSrc)
        .map((d) => path.join(demoSrc, d))
        .filter((p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } });
      runProgressJob((onProgress, signal) => importer.importFolders({ sources, onProgress, signal })).catch(() => {});
      return res.json({ ok: true, project: active, importing: true });
    }
    res.json({ ok: true, project: active, importing: false });
  }));

  // --- Host folder browser (no active project required) — backs the in-app
  //     New/Open project folder picker so path entry is never a typed prompt. ---
  app.get('/api/fs/list', wrap((req, res) => {
    try {
      res.json(fsbrowse.list(req.query.path));
    } catch (e) {
      const status = e.fsCode === 'EACCES' ? 403 : 404;
      return err(res, 'PATH_NOT_FOUND', status, e.message || 'Cannot open that folder', { path: req.query.path || null });
    }
  }));

  app.get('/api/fs/count', wrap(async (req, res) => {
    if (!req.query.path) return err(res, 'VALIDATION_ERROR', 400, 'Choose a folder first.');
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    res.json(await fsbrowse.countImages(req.query.path, { signal: gone.signal }));
  }));

  app.post('/api/fs/mkdir', wrap((req, res) => {
    const { parent, name } = req.body || {};
    try {
      res.json({ ok: true, ...fsbrowse.makeDir(parent, name) });
    } catch (e) {
      return err(res, 'INVALID_IMAGE_FORMAT', 400, e.message || 'Could not create that folder');
    }
  }));

  // --- Stop a running job (always available) ---
  app.post('/api/scan/cancel', (req, res) => {
    if (scanState.running && scanJob) scanJob.controller.abort();
    res.json({ ok: true, cancelling: scanState.running });
  });

  app.post('/api/export/cancel', (req, res) => {
    if (exportState.running && exportJob) exportJob.controller.abort();
    res.json({ ok: true, cancelling: exportState.running });
  });

  // --- Guard: everything below requires an open project ---
  app.use('/api', (req, res, next) => {
    if (project.getActive()) return next();
    return err(res, 'NO_ACTIVE_PROJECT', 409, project.closedBy() || 'No library is open. Open one first.');
  });

  // Images carry the id of the project they belong to. A window left open on
  // another project must not be given this one's pictures.
  app.use(['/api/thumb', '/api/display', '/api/original'], (req, res, next) => {
    if (!req.query.p || req.query.p === project.getActive().id) return next();
    return err(res, 'PROJECT_CHANGED', 409, 'Another library is open now. Reload this window.');
  });

  // Asking how the analysis is doing is not a sign of somebody at work.
  app.use('/api', (req, res, next) => { if (!['/analysis', '/discovery'].includes(req.path)) { analysis.touch(); discovery.touch(); } next(); });
  app.use('/api', libraryRoutes());

  // --- Stats ---
  app.get('/api/stats', wrap((req, res) => { res.json(queries.stats()); search.warm(); }));

  // --- Timeline (keyset pagination) ---
  app.get('/api/timeline', wrap((req, res) => res.json(queries.timeline(req.query))));

  // --- Rollup summaries ---
  app.get('/api/rollups', wrap((req, res) => {
    const type = req.query.type || 'year';
    if (!['decade', 'year', 'month'].includes(type)) {
      return err(res, 'INVALID_IMAGE_FORMAT', 400, `Unknown rollup type: ${type}`);
    }
    res.json({ type, rollups: queries.rollups(type) });
  }));

  // --- Photo detail ---
  app.get('/api/photos/:id', wrap((req, res) => {
    const photo = queries.photoDetail(Number(req.params.id));
    if (!photo) return err(res, 'PATH_NOT_FOUND', 404, 'Photo not found');
    res.json(photo);
  }));

  // --- Thumbnails ---
  app.get('/api/thumb/:id', wrap(async (req, res) => {
    const size = (req.query.size || 'MICRO').toUpperCase();
    let file = await thumbnails.resolveThumbnail(Number(req.params.id), size);
    let caching = cacheFor(req);
    if (!file && size !== 'GRID') { // the original is out of reach: the grid picture will do for now
      file = await thumbnails.resolveThumbnail(Number(req.params.id), 'GRID');
      caching = IMAGE_CACHE;
    }
    if (!file || !fs.existsSync(file)) return err(res, 'PATH_NOT_FOUND', 404, 'Thumbnail unavailable');
    res.set('Cache-Control', caching);
    res.type('image/jpeg').sendFile(file, SEND_FILE_OPTS);
  }));

  // --- Original image bytes ---
  app.get('/api/original/:id', wrap((req, res) => {
    const db = getDb();
    const photo = db.prepare('SELECT file_path, format FROM photos WHERE id = ?').get(Number(req.params.id));
    if (!photo) return err(res, 'PATH_NOT_FOUND', 404, 'Photo not found');
    if (!fs.existsSync(photo.file_path)) {
      return err(res, 'PATH_NOT_FOUND', 404, 'Original file is missing on disk', { path: photo.file_path });
    }
    res.type(MIME['.' + photo.format] || 'application/octet-stream');
    res.set('Cache-Control', IMAGE_CACHE);
    res.sendFile(photo.file_path, SEND_FILE_OPTS);
  }));

  // --- Full-size view: the original when the browser can show it, otherwise
  // (HEIC/RAW) a 2048px JPEG rendered on first request and cached. ---
  app.get('/api/display/:id', wrap(async (req, res) => {
    const id = Number(req.params.id);
    const photo = getDb().prepare('SELECT file_path, format FROM photos WHERE id = ?').get(id);
    if (!photo) return err(res, 'PATH_NOT_FOUND', 404, 'Photo not found');
    if (isBrowserNative(photo.format)) {
      if (!fs.existsSync(photo.file_path)) {
        // An unplugged drive: the best saved preview is better than nothing.
        for (const size of ['LARGE', 'PREVIEW', 'GRID']) {
          const saved = await thumbnails.resolveThumbnail(id, size);
          if (saved) return res.set({ 'Cache-Control': IMAGE_CACHE, 'X-Saved-Preview': '1' }).type('image/jpeg').sendFile(saved, SEND_FILE_OPTS);
        }
        return err(res, 'PATH_NOT_FOUND', 404, 'Original file is missing on disk', { path: photo.file_path });
      }
      res.type(MIME['.' + photo.format] || 'application/octet-stream');
      res.set('Cache-Control', IMAGE_CACHE);
      return res.sendFile(photo.file_path, SEND_FILE_OPTS);
    }
    const file = await thumbnails.resolveThumbnail(id, 'LARGE');
    if (!file || !fs.existsSync(file)) return err(res, 'INVALID_IMAGE_FORMAT', 415, 'This photo could not be decoded');
    res.set('Cache-Control', IMAGE_CACHE);
    res.type('image/jpeg').sendFile(file, SEND_FILE_OPTS);
  }));

  // --- Tag recommendations (weighted spatial/temporal/folder) ---
  app.get('/api/photos/:id/recommendations', wrap((req, res) => {
    res.json({ recommendations: recommend(Number(req.params.id)) });
  }));

  // --- Tags. The catalog save and the optional file save are reported
  // separately: `writeError` means the tag is saved in the app but not the file. ---
  app.post('/api/photos/:id/tags', wrap((req, res) => {
    const id = Number(req.params.id);
    const { name, writeback, source } = req.body || {};
    const result = tags.addTags(id, String(name || ''), { writeback: writeback === true, source });
    res.json({ ok: true, ...result, photo: queries.photoDetail(id) });
  }));

  app.delete('/api/photos/:id/tags/:tagId', wrap((req, res) => {
    const id = Number(req.params.id);
    const result = tags.removeTag(id, Number(req.params.tagId), { writeback: req.query.writeback === '1' });
    res.json({ ok: true, ...result, photo: queries.photoDetail(id) });
  }));

  // --- Geotagged photos for the map (filter-aware) ---
  app.get('/api/geo', wrap((req, res) => {
    const db = getDb();
    const { buildFilters } = queries;
    const { where, params } = buildFilters(req.query);
    const rows = db.prepare(
      `SELECT id, file_name, date_taken, date_local, latitude, longitude, country_code, camera_model ` +
      `FROM photos WHERE ${where} AND latitude IS NOT NULL ORDER BY date_taken ASC, id ASC`
    ).all(params);
    res.json({ photos: rows });
  }));

  // --- Every photo in time order (filter-aware), GPS or not — the slideshow ---
  app.get('/api/sequence', wrap((req, res) => {
    const { where, params } = queries.buildFilters(req.query);
    const rows = getDb().prepare(
      `SELECT id, file_name, folder_name, date_taken, date_local, latitude, longitude, country_code ` +
      `FROM photos WHERE ${where} ORDER BY date_taken ASC, id ASC`
    ).all(params);
    res.json({ photos: rows });
  }));

  // --- Journey tracks ---
  app.get('/api/journeys', wrap((req, res) => res.json(buildJourneys(req.query))));

  // --- Moments timeline: trip/period segments + a single segment's photos ---
  // ?withPhotos=1 inlines each segment's photos for the continuous "whole" view.
  app.get('/api/segments', wrap((req, res) => {
    if (req.query.withPhotos) return res.json(segments.buildSegments(req.query));
    res.json(segments.listSegments(req.query));
  }));

  app.get('/api/segments/photos', wrap((req, res) => {
    const id = req.query.id;
    if (!id) return err(res, 'INVALID_IMAGE_FORMAT', 400, 'A segment id is required');
    const photos = segments.segmentPhotos(req.query, id);
    if (!photos) return err(res, 'PATH_NOT_FOUND', 404, 'Segment not found');
    res.json({ id, photos });
  }));

  // --- Unified spatiotemporal groups (the zoomable Timeline view) ---
  // mode = 'time' | 'spacetime'; step = granularity slider position. ?withPhotos=1
  // inlines each group's photos for the continuous "spine" view.
  app.get('/api/groups', wrap((req, res) => {
    const { mode, step, withPhotos, ...filters } = req.query;
    const opts = { mode, step };
    res.json(withPhotos ? grouping.buildGroups(filters, opts) : grouping.listGroups(filters, opts));
  }));

  app.get('/api/groups/photos', wrap((req, res) => {
    const { id, mode, step, ...filters } = req.query;
    if (!id) return err(res, 'INVALID_IMAGE_FORMAT', 400, 'A group id is required');
    const photos = grouping.groupPhotos(filters, id, { mode, step });
    if (!photos) return err(res, 'PATH_NOT_FOUND', 404, 'Group not found');
    res.json({ id, photos });
  }));

  // --- Spatial clusters (DBSCAN, stable IDs) ---
  // POST, not GET: computing clusters persists stable IDs (insert/update/delete in
  // clusters + photo_clusters), so this is a mutating, non-idempotent operation.
  app.post('/api/clusters', wrap((req, res) => {
    const body = req.body || {};
    const radius = body.radius || config.spatial.SPATIAL_CLUSTER_RADIUS_DEFAULT_METERS;
    res.json(clustering.computeSpatialClusters(radius, body));
  }));

  app.post('/api/clusters/:id/name', wrap((req, res) => {
    const db = getDb();
    const name = (req.body && req.body.name || '').trim();
    if (!name) return err(res, 'INVALID_IMAGE_FORMAT', 400, 'Name is required');
    const info = db.prepare('UPDATE clusters SET name = ?, custom_named = 1 WHERE id = ?')
      .run(name, Number(req.params.id));
    if (info.changes === 0) return err(res, 'PATH_NOT_FOUND', 404, 'Cluster not found');
    res.json({ ok: true, id: Number(req.params.id), name });
  }));

  // --- Keyword intersection itemsets (Apriori) ---
  app.get('/api/clusters/words', wrap((req, res) => res.json(clustering.wordItemsets(req.query))));

  // --- Exact duplicates (report only; nothing is ever deleted) ---
  app.get('/api/duplicates', wrap((req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    res.json(findDuplicateGroups({ limit, cursor: req.query.cursor }));
  }));

  // --- Directories ---
  app.get('/api/directories', wrap((req, res) => {
    const db = getDb();
    res.json(db.prepare('SELECT * FROM directories ORDER BY id').all());
  }));

  // --- Re-scan / refresh the active project's base folder (picks up external edits) ---
  app.post('/api/scan', wrap(async (req, res) => {
    const active = project.getActive();
    const target = active.baseDir;
    if (!fs.existsSync(target)) {
      return err(res, 'PATH_NOT_FOUND', 404, `The photo folder can’t be reached: ${target}. Connect its drive and try again.`, { path: target });
    }
    const quiet = !!(req.body && req.body.quiet === true);
    if (quiet && busyJob()) return res.json({ started: false });
    await endQuietScan();
    if (scanState.running) return err(res, 'WRITE_LOCK_FAILED', 409, 'A scan is already running');
    runScan(target, { quiet, confirmMissing: !quiet && !!(req.body && req.body.confirmMissing === true) }).catch(() => { /* surfaced via SSE */ });
    return res.json({ started: true, path: target });
  }));

  // --- Import: copy folders/files into the project, then scan (shared SSE) ---
  // A linked folder is browsed as it is; the app never puts files into it.
  app.use('/api/import', async (req, res, next) => {
    if (!project.getActive().linked) { await endQuietScan(); return next(); }
    return err(res, 'LINKED_LIBRARY', 409, 'This library shows a folder without changing it. Add photos to the folder yourself, then refresh.');
  });

  app.post('/api/import/folders', wrap((req, res) => {
    const sources = (req.body && req.body.sources) || [];
    if (!Array.isArray(sources) || sources.length === 0) {
      return err(res, 'INVALID_IMAGE_FORMAT', 400, 'Provide one or more source folders.');
    }
    if (scanState.running) return err(res, 'WRITE_LOCK_FAILED', 409, 'A scan or import is already running');
    runProgressJob((onProgress, signal) => importer.importFolders({ sources, onProgress, signal })).catch(() => {});
    res.json({ started: true, sources });
  }));

  app.post('/api/import/estimate', wrap(async (req, res) => {
    const { sources, files } = req.body || {};
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    res.json(await importer.estimate({ sources, files, signal: gone.signal }));
  }));

  app.post('/api/import/files', wrap((req, res) => {
    const files = (req.body && req.body.files) || [];
    const subdir = (req.body && req.body.subdir) || undefined;
    if (!Array.isArray(files) || files.length === 0) {
      return err(res, 'INVALID_IMAGE_FORMAT', 400, 'Provide one or more image files.');
    }
    if (scanState.running) return err(res, 'WRITE_LOCK_FAILED', 409, 'A scan or import is already running');
    runProgressJob((onProgress, signal) => importer.importFiles({ files, subdir, onProgress, signal })).catch(() => {});
    res.json({ started: true, count: files.length });
  }));

  // --- Calendar drill-down (Date tab) ---
  app.get('/api/calendar', wrap((req, res) => {
    res.json(queries.calendar({ year: req.query.year, month: req.query.month }));
  }));

  app.get('/api/scan/status', (req, res) => res.json(scanState));

  app.get('/api/scan/stream', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ phase: 'connected', scanState })}\n\n`);
    const onProgress = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    scanBus.on('progress', onProgress);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(keepAlive);
      scanBus.off('progress', onProgress);
    });
  });

  // --- MP4 export (Phase 4) ---
  app.post('/api/export/mp4', wrap((req, res) => {
    if (exportState.running) return err(res, 'BUSY', 409, 'A video is already being made.');
    const options = exportOptions(req.body);
    const estimate = estimateExport(options); // rejects bad options before starting
    runExport(options).catch(() => { /* surfaced via SSE */ });
    res.json({ started: true, estimate });
  }));

  // --- Stories ---
  app.get('/api/story-themes', (req, res) => res.json({ themes: stories.THEMES }));
  app.get('/api/stories', wrap((req, res) => res.json({ stories: stories.list() })));
  app.get('/api/stories/ideas', wrap((req, res) => res.json({ events: memories.storyIdeas() })));
  app.post('/api/stories', wrap(async (req, res) => {
    const { ids, title, length, options } = req.body || {};
    if (!Array.isArray(ids) || !ids.length || !ids.every((v) => Number.isSafeInteger(v) && v > 0)) return err(res, 'VALIDATION_ERROR', 400, 'Choose some photos first.');
    res.json(await stories.make(ids, { title, length, options }));
  }));
  app.get('/api/stories/:id', wrap((req, res) => res.json(stories.get(req.params.id))));
  app.put('/api/stories/:id', wrap((req, res) => res.json(stories.update(req.params.id, req.body || {}))));
  app.post('/api/stories/:id/rebuild', wrap(async (req, res) => res.json(await stories.rebuild(req.params.id, req.body || {}))));
  // What happened to a story in the page; kept only while the user counts how good suggestions are.
  app.post('/api/stories/:id/noted', wrap((req, res) => {
    const id = stories.get(req.params.id).id;
    const { watched, seconds, stars } = req.body || {};
    if (watched) evaluation.storyWatched(id);
    if (seconds) evaluation.storyActive(id, seconds);
    if (stars) evaluation.storyRated(id, stars);
    res.json({ ok: true });
  }));
  app.get('/api/stories/:id/drafts', wrap((req, res) => res.json({ drafts: stories.drafts(req.params.id) })));
  app.post('/api/stories/:id/drafts', wrap(async (req, res) => res.json(await stories.another(req.params.id, req.body && req.body.kind))));
  app.post('/api/stories/:id/drafts/:draft/use', wrap((req, res) => res.json(stories.useDraft(req.params.id, req.params.draft))));
  app.delete('/api/stories/:id/drafts/:draft', wrap((req, res) => { stories.removeDraft(req.params.id, req.params.draft); res.json({ ok: true }); }));
  app.delete('/api/stories/:id', wrap((req, res) => { stories.remove(req.params.id); res.json({ ok: true }); }));
  app.get('/api/stories/:id/alternatives', wrap((req, res) => res.json({ ids: stories.alternatives(req.params.id, Number(req.query.photo)) })));
  app.get('/api/stories/:id/estimate', wrap((req, res) => res.json(stories.estimate(req.params.id))));
  app.get('/api/stories/:id/still', wrap(async (req, res) => {
    const image = await renderStoryStill({ storyId: req.params.id, sceneId: String(req.query.scene), look: { theme: req.query.theme, aspect: req.query.aspect } });
    res.set('Cache-Control', 'no-store').type('image/jpeg').send(image);
  }));
  app.post('/api/stories/:id/analyse', wrap((req, res) => res.json(analysis.start({ only: stories.sourceOf(req.params.id) }))));
  // The user's own music, for the preview. Only sound files, whatever the story says.
  app.get('/api/stories/:id/music', wrap((req, res) => {
    const file = stories.get(req.params.id).doc.options.musicPath;
    if (!file || !/\.(mp3|m4a|aac|wav|flac|ogg|opus|wma)$/i.test(file) || !path.isAbsolute(file) || !fs.existsSync(file)) return err(res, 'PATH_NOT_FOUND', 404, 'The music file could not be found.');
    res.set('Cache-Control', 'no-store').sendFile(file, SEND_FILE_OPTS);
  }));
  app.post('/api/stories/:id/export', wrap((req, res) => {
    if (exportState.running) return err(res, 'BUSY', 409, 'A video is already being made.');
    const estimate = stories.estimate(req.params.id);
    runExport({ storyId: Number(req.params.id) }).catch(() => { /* surfaced via SSE */ });
    res.json({ started: true, estimate });
  }));

  // POST because a hand-picked selection can hold thousands of ids.
  app.post('/api/export/estimate', wrap((req, res) => res.json(estimateExport(exportOptions(req.body)))));

  app.post('/api/export/preview', wrap(async (req, res) => {
    const { frame = 0 } = req.body || {};
    const image = await renderPreviewFrame(exportOptions(req.body), frame);
    res.set('Cache-Control', 'no-store').type('image/jpeg').send(image);
  }));

  app.get('/api/export/status', (req, res) => res.json(exportSnapshot()));

  app.get('/api/export/stream', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ phase: 'connected', exportState: exportSnapshot() })}\n\n`);
    const onProgress = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    exportBus.on('progress', onProgress);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(keepAlive);
      exportBus.off('progress', onProgress);
    });
  });

  app.get('/api/export/download', (req, res) => {
    const { lastResult } = exportSnapshot();
    if (!lastResult || !fs.existsSync(lastResult.path)) {
      return err(res, 'PATH_NOT_FOUND', 404, 'There is no finished video to download.');
    }
    if (req.query.inline !== '1') res.attachment(lastResult.fileName); // encodes non-English names
    res.type('video/mp4').sendFile(lastResult.path, SEND_FILE_OPTS);
  });

  app.use('/api', (req, res) => err(res, 'NOT_FOUND', 404, 'Unknown request.', { path: req.path }));

  // SPA fallback. Written as plain middleware rather than a `'*'` route because
  // Express 5's path-to-regexp rejects a bare `*` wildcard.
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(pub, 'index.html'));
  });

  // Structured error handler
  app.use((e, req, res, next) => {
    if (res.headersSent) return next(e);
    if (e.type === 'entity.parse.failed') return err(res, 'VALIDATION_ERROR', 400, 'The request could not be read.');
    if (e.type === 'entity.too.large') return err(res, 'VALIDATION_ERROR', 413, 'Too many items in one request.');
    if (e.errorCode && e.status) return err(res, e.errorCode, e.status, e.message, e.details);
    if (['VALIDATION_ERROR', 'ALREADY_A_PROJECT', 'DIFFERENT_FOLDER'].includes(e.errorCode)) return err(res, e.errorCode, 400, e.message, e.details);
    if (e.errorCode === 'PATH_NOT_FOUND') return err(res, e.errorCode, 404, e.message, e.details);
    if (['CATALOG_MISSING', 'CATALOG_UNREADABLE', 'CATALOG_TOO_NEW', 'LIBRARY_MOVED', 'BUSY', 'PERMISSION_DENIED', 'DISK_FULL'].includes(e.errorCode)) return err(res, e.errorCode, 409, e.message, e.details);
    const plain = refusal(e);
    if (plain) return err(res, plain.errorCode, plain.status, plain.message);
    err(res, 'INTERNAL_ERROR', 500, e.message || 'Unexpected error');
  });

  return app;
}

module.exports = { createApp, runScan, runProgressJob, scanBus, runExport, exportBus, busyJob, shutdown };
