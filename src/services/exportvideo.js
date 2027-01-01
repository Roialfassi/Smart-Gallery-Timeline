'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Worker } = require('worker_threads');
const { getDb } = require('../db/database');
const { buildFilters } = require('../api/queries');
const { countryName, isValidCoord } = require('./geocode');
const { segmentTrack } = require('./journeys');
const runtimePaths = require('../runtime-paths');
const config = require('../config');
const { FPS, fail, normalizeOptions, timing, totalFrames, layout, estimateBytes } = require('./video/options');
const { localDate, formatDate, formatRange, defaultTitle, videoFileName } = require('./video/captions');
const ffmpeg = require('./video/ffmpeg');
const stories = require('./stories');

/**
 * MP4 video export.
 *
 * A worker thread (video/render-worker.js) composes frames; this module picks the
 * photos, pipes frames into ffmpeg, reports progress and looks after the output
 * file. Finished videos go to `<project>/.smartgallery/exports/`, one file each,
 * and appear there only once complete.
 */

const WORKER = path.join(__dirname, 'video', 'render-worker.js');
const PARTIAL = /^sgt-export-(\d+)-[0-9a-f]{16}\.partial\.mp4$/;
const PROBE_TIMEOUT_MS = 20000;
const WORKER_STOP_MS = 5000;

const cancelled = () => fail('CANCELLED', 'The video export was cancelled.');

/** Everything running right now, so app shutdown can stop it. */
const active = new Set();

// --- Choosing photos --------------------------------------------------------

/**
 * Photos for these options, in video order, plus the ones that cannot be used.
 * An explicit photoIds list is followed exactly, repeats included.
 */
function selectPhotos(opts) {
  const db = getDb();
  const exclude = new Set(opts.excludeIds);
  const skipped = [];
  let rows;
  if (opts.photoIds) {
    // One JSON parameter, so the length never meets SQLite's variable limit.
    const found = new Map(db.prepare('SELECT * FROM photos WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(opts.photoIds)).map((r) => [r.id, r]));
    rows = [];
    for (const id of opts.photoIds) {
      if (exclude.has(id)) continue;
      const row = found.get(id);
      if (!row) skipped.push({ id, fileName: null, reason: 'not-found' });
      else if (row.status !== 'active') skipped.push({ id, fileName: row.file_name, reason: 'missing' });
      else rows.push(row);
    }
  } else {
    const { where, params } = buildFilters(opts.filters);
    rows = db.prepare(`SELECT * FROM photos WHERE ${where} ORDER BY date_taken ASC, id ASC`).all(params)
      .filter((r) => !exclude.has(r.id));
  }
  return { rows, skipped };
}

function requirePhotos(opts, { rows, skipped }) {
  if (rows.length) return;
  throw fail('PATH_NOT_FOUND', opts.photoIds
    ? 'None of the chosen photos can be used for a video.'
    : 'No photos match the current filters to export.', { skipped });
}

/**
 * For each geotagged photo, whether the shared journey rules join it to the one
 * shown before it. Journeys run in time order but the video in the chosen order,
 * possibly with repeats, so both photos must be neighbours in the same segment.
 */
function trackLinks(points) {
  const place = new Map();
  segmentTrack([...new Map(points.map((p) => [p.id, p])).values()])
    .forEach((s, segment) => s.points.forEach((p, at) => place.set(p.id, { segment, at })));
  return points.map((p, i) => {
    const here = place.get(p.id);
    const before = i > 0 ? place.get(points[i - 1].id) : null;
    return !!here && !!before && here.segment === before.segment && Math.abs(here.at - before.at) <= 1;
  });
}

const hasGps = (r) => isValidCoord(r.latitude, r.longitude);

/** Plain data for the worker. It never touches the database. */
function makePlan(opts, rows) {
  const dates = rows.map(localDate);
  const countries = [...new Set(rows.map((r) => r.country_code).filter(Boolean))].map(countryName);
  const points = rows.filter(hasGps).map((r) => ({
    id: r.id, lat: r.latitude, lon: r.longitude, date_taken: r.date_taken, date_source: r.date_source,
  }));
  return {
    opts,
    title: opts.title || defaultTitle(countries, dates),
    range: formatRange(dates),
    fileName: videoFileName(opts.title || defaultTitle(countries, dates), dates),
    links: trackLinks(points),
    countriesFile: path.join(config.paths.dataDir, 'countries.json'),
    photos: rows.map((r, i) => ({
      path: r.file_path,
      format: String(r.format || path.extname(r.file_path).slice(1)).toLowerCase(),
      lat: hasGps(r) ? r.latitude : null,
      lon: hasGps(r) ? r.longitude : null,
      country: r.country_code ? countryName(r.country_code) : null,
      date: formatDate(dates[i]),
    })),
  };
}

/**
 * What an export with these options would give, without rendering anything.
 * @returns {{photos:number, skipped:Array, durationSeconds:number, bytes:number, width:number, height:number}}
 */
function estimateExport(options = {}) {
  const opts = normalizeOptions(options);
  const { rows, skipped } = selectPhotos(opts);
  const t = timing(opts);
  const frames = totalFrames(rows.length, t);
  const { width, height } = layout(opts.aspect, opts.quality, rows.some(hasGps));
  return {
    photos: rows.length, skipped, durationSeconds: frames / t.fps, width, height,
    bytes: estimateBytes({ width, height, frames, motion: opts.motion, music: !!opts.musicPath }),
  };
}

// --- Jobs -------------------------------------------------------------------

/** One running export or preview: everything needed to stop it from outside. */
class Job {
  constructor(signal) {
    this.flag = new Int32Array(new SharedArrayBuffer(4));
    this.stopped = false;
    this.children = new Set();
    this.worker = null;
    this.signal = signal;
    this.onAbort = () => this.stop();
    if (signal) signal.addEventListener('abort', this.onAbort, { once: true });
    this.finished = new Promise((r) => { this.finish = r; });
    active.add(this);
    if (signal && signal.aborted) this.stop();
  }

  /** Kills ffmpeg at once; the worker ends itself at its next check. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    Atomics.store(this.flag, 0, 1);
    for (const c of this.children) c.kill();
    if (this.worker) this.worker.postMessage({});
  }

  check() { if (this.stopped) throw cancelled(); }

  ffmpeg(args, options) {
    this.check();
    const child = ffmpeg.start(args, options);
    this.children.add(child);
    const gone = () => this.children.delete(child);
    child.done.then(gone, gone);
    return child;
  }

  startWorker(data) {
    this.check();
    this.worker = new Worker(WORKER, { workerData: { ...data, cancel: this.flag.buffer } });
    this.workerExit = new Promise((r) => this.worker.once('exit', r));
    return this.worker;
  }

  /** Waits until nothing of this job is left running. */
  async close() {
    for (const c of this.children) c.kill();
    await Promise.all([...this.children].map((c) => c.done.catch(() => {})));
    if (this.worker) {
      Atomics.store(this.flag, 0, 1);
      this.worker.postMessage({});
      // Ending by itself is safest while image decoding is in flight.
      const timer = setTimeout(() => this.worker.terminate(), WORKER_STOP_MS);
      await this.workerExit;
      clearTimeout(timer);
    }
    if (this.signal) this.signal.removeEventListener('abort', this.onAbort);
    active.delete(this);
    this.finish();
  }
}

/**
 * Stop every running export and preview. ffmpeg is killed before this returns;
 * the promise resolves when partial files are gone too.
 */
function killActive() {
  const jobs = [...active];
  for (const j of jobs) j.stop();
  return Promise.all(jobs.map((j) => j.finished)).then(() => jobs.length);
}

// --- Files ------------------------------------------------------------------

const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

const inUse = new Set();

/** Remove partial files left by a crash. Anything else in the folder is not ours. */
function sweepPartials(dir) {
  for (const name of fs.readdirSync(dir)) {
    const m = PARTIAL.exec(name);
    if (!m || inUse.has(name)) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && isRunning(pid)) continue; // another window's export
    try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* next time */ }
  }
}

function partialPath(dir) {
  const name = `sgt-export-${process.pid}-${crypto.randomBytes(8).toString('hex')}.partial.mp4`;
  inUse.add(name);
  return path.join(dir, name);
}

async function discard(file) {
  await fsp.rm(file, { force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  inUse.delete(path.basename(file));
}

/** Give the finished video its real name, never replacing an existing one. */
function publish(partial, dir, fileName) {
  const { name, ext } = path.parse(fileName);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? fileName : `${name} (${n})${ext}`;
    const target = path.join(dir, candidate);
    if (fs.existsSync(target)) continue;
    fs.renameSync(partial, target);
    return { path: target, fileName: candidate };
  }
}

// --- Music ------------------------------------------------------------------

/** Check that the file is real, playable sound. Returns its length if known. */
async function probeMusic(job, musicPath) {
  const bad = (message) => fail('VALIDATION_ERROR', message);
  if (!path.isAbsolute(musicPath)) throw bad('The music file needs a full path.');
  let stat;
  try { stat = await fsp.stat(musicPath); } catch (_) { throw bad('The music file could not be found.'); }
  if (!stat.isFile() || !stat.size) throw bad('The music file is empty or is not a file.');

  let decodedUs = 0;
  const child = job.ffmpeg(ffmpeg.probeArgs(musicPath), {
    capture: true, onProgress: (key, value) => { if (key === 'out_time_us') decodedUs = value; },
  });
  const timer = setTimeout(child.kill, PROBE_TIMEOUT_MS);
  let text;
  try { text = await child.done; } catch (_) {
    job.check();
    throw bad('The music file is not a sound file this app can play.');
  } finally { clearTimeout(timer); }
  if (!decodedUs) throw bad('The music file contains no sound.');
  return { duration: ffmpeg.parseDuration(text) };
}

// --- Export -----------------------------------------------------------------

/** Turns encoder output into steady, never-decreasing progress events. */
function progressReporter(onProgress, startedAt) {
  let percent = 0;
  let lastSent = 0;
  let lastPhase = null;
  return ({ phase, processed, total, done }) => {
    if (!onProgress) return;
    percent = Math.max(percent, Math.min(100, done * 100));
    const now = Date.now();
    if (phase === lastPhase && now - lastSent < 200) return;
    lastSent = now;
    lastPhase = phase;
    const elapsed = (now - startedAt) / 1000;
    const etaSeconds = percent >= 100 ? 0 : percent > 1 && elapsed > 1.5 ? Math.max(1, Math.round((elapsed * (100 - percent)) / percent)) : null;
    onProgress({ phase, processed, total, percent: Math.round(percent * 10) / 10, etaSeconds });
  };
}

/**
 * Pipe the worker's frames into ffmpeg. Each buffer goes back to the worker only
 * after ffmpeg has read it, which is what keeps memory flat.
 */
function pipeFrames(job, child, worker, { onPhoto, onSkipped }) {
  return new Promise((resolve, reject) => {
    let frames = 0;
    let finished = false;
    let writing = false;
    const queue = []; // at most the worker's pool of buffers
    const { stdin } = child.proc;
    // Strictly one write at a time: a still picture is written many times over,
    // and the next picture must not slip in between.
    const pump = () => {
      if (writing) return;
      if (!queue.length) {
        if (finished) stdin.end(() => resolve(frames));
        return;
      }
      writing = true;
      const item = queue[0];
      stdin.write(item.buf, (err) => {
        if (err) return; // child.done carries the real reason
        writing = false;
        frames++;
        if (--item.left === 0) {
          queue.shift();
          if (!finished) worker.postMessage({ free: item.buf.buffer }, [item.buf.buffer]);
        }
        pump();
      });
    };
    worker.on('message', (m) => {
      if (m.type === 'frame') { queue.push({ buf: Buffer.from(m.data), left: m.repeat }); pump(); }
      else if (m.type === 'photo') onPhoto();
      else if (m.type === 'skipped') onSkipped(m);
      else if (m.type === 'done') { finished = true; pump(); }
      else if (m.type === 'cancelled') reject(cancelled());
      else if (m.type === 'error') reject(fail('INTERNAL_ERROR', `The video could not be drawn: ${m.message}`));
    });
    worker.once('error', (e) => reject(fail('INTERNAL_ERROR', `The video could not be drawn: ${e.message}`)));
    worker.once('exit', () => { if (!finished) reject(fail('INTERNAL_ERROR', 'The video renderer stopped unexpectedly.')); });
    child.done.catch(reject);
  });
}

/**
 * Make a video of `photoIds` (exactly those, in that order) or of the photos
 * matching `filters`.
 *
 * @param {object} options see normalizeOptions in video/options.js
 * @param {AbortSignal} [options.signal]
 * @param {function} [options.onProgress] receives {phase, processed, total, percent, etaSeconds};
 *   phase is 'preparing' | 'encoding' | 'music' | 'saving', processed/total count photos
 * @returns {Promise<{path, fileName, frames, photos, durationSeconds, width, height, skipped}>}
 */
async function exportMp4({ signal, onProgress, ...options } = {}) {
  const opts = normalizeOptions(options);
  const selection = selectPhotos(opts);
  requirePhotos(opts, selection);
  ffmpeg.requireFfmpeg(); // before any work is done
  // Resolved now, against the project the export started in.
  const dir = path.join(runtimePaths.paths().cacheDir, 'exports');
  const { rows, skipped } = selection;
  const plan = makePlan(opts, rows);
  const t = timing(opts);
  const { width, height } = layout(opts.aspect, opts.quality, plan.photos.some((p) => p.lat != null));
  return produce({
    signal, onProgress, dir, plan, width, height, fps: t.fps, musicPath: opts.musicPath, skipped, photos: rows.length,
    describe: (index) => ({ id: rows[index].id, fileName: rows[index].file_name }),
    total: (missing) => totalFrames(rows.length - missing.length, t),
    at: (frame) => Math.floor((frame - t.cardFrames) / t.photoFrames),
  });
}

/** Make the video of a saved story. Takes the same time and gives the same result as exportMp4. */
async function exportStory({ signal, onProgress, storyId }) {
  const startedAt = Date.now();
  const plan = stories.plan(storyId, trackLinks);
  if (!plan.scenes.some((s) => s.type === 'photo')) throw fail('PATH_NOT_FOUND', 'None of the photos in this story can be used.', { skipped: plan.skipped });
  ffmpeg.requireFfmpeg();
  const { width, height } = layout(plan.opts.aspect, plan.opts.quality, false);
  const ends = [];
  let frames = 0;
  for (const s of plan.scenes) { frames += s.frames; if (s.type === 'photo') ends.push(frames); }
  const made = await produce({
    signal, onProgress, dir: path.join(runtimePaths.paths().cacheDir, 'exports'), plan, width, height, fps: FPS, musicPath: plan.musicPath, skipped: plan.skipped, photos: ends.length,
    describe: (index) => ({ id: plan.scenes[index].photoId, fileName: path.basename(plan.photos[plan.scenes[index].photo].path) }),
    total: (missing) => plan.scenes.reduce((n, s, i) => n + (missing.includes(i) ? 0 : s.frames), 0),
    at: (frame) => ends.filter((e) => e <= frame).length,
  });
  stories.exported(storyId, { quality: plan.opts.quality, frames: made.frames, seconds: (Date.now() - startedAt) / 1000 });
  return made;
}

/** One scene of a story as a JPEG, drawn by the code that draws the video. */
async function renderStoryStill({ signal, storyId, sceneId, look }) {
  const plan = stories.plan(storyId, trackLinks, look);
  const index = plan.scenes.findIndex((s) => s.sceneId === sceneId);
  if (index < 0) throw fail('PATH_NOT_FOUND', 'That scene cannot be shown.');
  return still(plan, index, signal);
}

/**
 * Draw a plan into a finished video file. `total(missing)` is the number of frames without
 * the scenes that turned out to be unreadable, `at(frame)` the photos done by then.
 */
async function produce({ signal, onProgress, dir, plan, width, height, fps, musicPath, skipped, photos: wanted, describe, total, at }) {
  const job = new Job(signal);
  const partials = [];
  const newPartial = () => { const p = partialPath(dir); partials.push(p); return p; };
  const report = progressReporter(onProgress, Date.now());
  // Adding music is a quick copy, so it gets a small share of the bar.
  const videoShare = musicPath ? 0.95 : 0.99;

  try {
    job.check();
    report({ phase: 'preparing', processed: 0, total: wanted, done: 0 });
    fs.mkdirSync(dir, { recursive: true });
    sweepPartials(dir);
    const music = musicPath ? await probeMusic(job, musicPath) : null;

    const missing = [];
    let photos = 0;
    const threads = Math.max(2, Math.floor(os.cpus().length * 0.6));
    let file = newPartial();
    const encoder = job.ffmpeg(ffmpeg.encodeArgs({ width, height, fps, out: file, threads, crf: plan.crf }), {
      // Counted from what ffmpeg has encoded, not from what was handed to it.
      onProgress: (key, value) => {
        if (key !== 'frame') return;
        const usable = wanted - missing.length;
        report({ phase: 'encoding', processed: Math.max(0, Math.min(usable, at(value))), total: usable, done: (value / Math.max(total(missing), 1)) * videoShare });
      },
    });
    const worker = job.startWorker({ plan, mode: 'video' });
    const frames = await pipeFrames(job, encoder, worker, {
      onPhoto: () => { photos++; },
      onSkipped: ({ index, reason }) => {
        missing.push(index);
        skipped.push({ ...describe(index), reason });
      },
    });
    if (!photos) {
      throw fail('PATH_NOT_FOUND', 'None of the chosen photos could be opened, so no video was made.', { skipped });
    }
    await encoder.done;
    job.check();
    if (frames !== total(missing)) throw fail('INTERNAL_ERROR', `The video came out incomplete (${frames} of ${total(missing)} frames).`);

    const durationSeconds = frames / fps;
    if (music) {
      const out = newPartial();
      const loop = !(music.duration > durationSeconds);
      const mux = job.ffmpeg(ffmpeg.musicArgs({ video: file, music: musicPath, duration: durationSeconds, loop, out, ...plan.music }), {
        onProgress: (key, value) => {
          if (key === 'out_time_us') report({ phase: 'music', processed: photos, total: photos, done: videoShare + Math.min(1, value / 1e6 / durationSeconds) * (0.99 - videoShare) });
        },
      });
      await mux.done;
      job.check();
      file = out;
    }
    report({ phase: 'saving', processed: photos, total: photos, done: 1 });
    const saved = publish(file, dir, plan.fileName);
    return { ...saved, frames, photos, durationSeconds, width, height, skipped };
  } catch (e) {
    throw job.stopped ? cancelled() : e;
  } finally {
    await job.close();
    await Promise.all(partials.map(discard));
  }
}

/**
 * One frame as a JPEG, drawn by the same code as the video.
 * @param {number|'title'|'closing'} index position in the selection
 * @returns {Promise<Buffer>}
 */
async function renderPreviewFrame({ signal, onProgress, ...options } = {}, index = 0) { // eslint-disable-line no-unused-vars
  const opts = normalizeOptions(options);
  const selection = selectPhotos(opts);
  requirePhotos(opts, selection);
  const isCard = index === 'title' || index === 'closing';
  if (!isCard && !(Number.isInteger(index) && index >= 0 && index < selection.rows.length)) {
    throw fail('VALIDATION_ERROR', `There is no photo at position ${index}.`);
  }
  if (isCard && opts.title === false) throw fail('VALIDATION_ERROR', 'This video has no title cards.');
  return still(makePlan(opts, selection.rows), index, signal);
}

async function still(plan, index, signal) {
  const job = new Job(signal);
  try {
    const worker = job.startWorker({ plan, mode: 'still', index });
    return await new Promise((resolve, reject) => {
      worker.on('message', (m) => {
        if (m.type === 'done') resolve(Buffer.from(m.jpeg));
        else reject(m.reason
          ? fail('PATH_NOT_FOUND', 'This photo could not be opened.', { reason: m.reason })
          : fail('INTERNAL_ERROR', `The preview could not be drawn: ${m.message}`));
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(fail('INTERNAL_ERROR', 'The preview stopped unexpectedly.')));
    });
  } catch (e) {
    throw job.stopped ? cancelled() : e;
  } finally {
    await job.close();
  }
}

module.exports = {
  exportMp4, exportStory, renderStoryStill, estimateExport, renderPreviewFrame, killActive, resolveFfmpeg: ffmpeg.resolveFfmpeg,
  _internals: { selectPhotos, makePlan, sweepPartials, active },
};
