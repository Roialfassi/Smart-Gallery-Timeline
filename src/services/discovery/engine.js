'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { getDb, statement, getMeta, setMeta, refusal } = require('../../db/database');
const thumbnails = require('../thumbnails');
const analysis = require('../analysis/engine');
const { lane } = require('../lane');
const model = require('./model');

/**
 * Describes photos for searching by content, in the background. Works from the small previews
 * in the library, so the drive with the photos needn't be connected. Results are saved every two
 * seconds and belong to the content of a photo, so stopping loses nothing and a moved or
 * copied photo isn't looked at twice.
 *
 * Per library: 'on' keeps up with new photos, 'paused' waits until the user continues, 'off'
 * (until the user turns it on) does nothing.
 */
const LANES = Math.max(1, Math.min(3, Math.floor(os.cpus().length / 4)));
const SAVE_EVERY_MS = 2000;
const QUIET_MS = 350;
const MAX_WAIT_MS = 2500;
const LOOK = ['jpg', 'jpeg', 'png', 'webp']; // originals that can be read when a preview is missing

let run = null;
let last = null;
let lastRequest = 0;
let blocked = () => null;
let worker = path.join(__dirname, 'worker.js');
let counted = null;

const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });
const mode = () => { const m = getMeta(getDb(), 'discovery_mode'); return ['on', 'paused'].includes(m) ? m : 'off'; };
const MISSING = `p.status = 'active' AND p.content_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM photo_vectors v WHERE v.content_hash = p.content_hash AND v.model = '${model.KEY}')`;

function counts() {
  const db = getDb();
  const changes = statement(db, 'SELECT total_changes()').pluck().get();
  const version = db.pragma('data_version', { simple: true });
  if (counted && counted.db === db && counted.changes === changes && counted.version === version) return counted.value;
  const total = statement(db, "SELECT COUNT(*) FROM photos WHERE status = 'active' AND content_hash IS NOT NULL").pluck().get();
  const rows = statement(db, 'SELECT COUNT(*) FROM photo_vectors').pluck().get();
  const value = { total, described: rows ? total - statement(db, `SELECT COUNT(*) FROM photos p WHERE ${MISSING}`).pluck().get() : 0, dataBytes: rows * 620 };
  counted = { db, changes, version, value };
  return value;
}

const status = () => ({ model: model.status(), mode: mode(), ...counts(), running: !!run, job: run && { done: run.done, total: run.total, failed: run.failed, waiting: run.waiting }, last });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function takeTurn(job) {
  for (;;) {
    if (job.stopped) return;
    job.waiting = blocked() || (analysis.running() ? 'analysis' : null);
    if (!job.waiting) break;
    await sleep(400);
  }
  const since = Date.now();
  while (!job.stopped && Date.now() - lastRequest < QUIET_MS && Date.now() - since < MAX_WAIT_MS) await sleep(50);
}

function flush(job) {
  const list = job.unsaved.splice(0);
  job.savedAt = Date.now();
  if (!list.length) return;
  const put = statement(job.db, 'INSERT OR REPLACE INTO photo_vectors (content_hash, model, vector, common) VALUES (?, ?, ?, ?)');
  job.db.transaction(() => { for (const [hash, r] of list) put.run(hash, model.KEY, r.vector ? Buffer.from(r.vector) : null, r.common === undefined ? null : r.common); })();
}

/** Describe what is missing. Returns at once. */
function start() {
  if (!model.installed()) throw fail('MODEL_MISSING', 'Searching by content needs its download first.', 409);
  if (mode() !== 'on') setMeta(getDb(), 'discovery_mode', 'on');
  if (run) return status();
  const db = getDb();
  const ids = db.prepare(`SELECT MIN(p.id) FROM photos p WHERE ${MISSING} GROUP BY p.content_hash ORDER BY MAX(p.date_taken) DESC`).pluck().all();
  if (!ids.length) return status();
  const job = run = { db, done: 0, total: ids.length, failed: 0, waiting: null, stopped: false, unsaved: [], savedAt: Date.now(), lanes: Array.from({ length: LANES }, () => lane(worker, [model.dir()])) };
  last = null;
  job.promise = (async () => {
    let at = 0;
    let broken = 0; // answers in a row that say the process itself doesn't work
    try {
      if (!(await model.verify())) throw new Error('The download is damaged. Download it again in Settings.');
      const one = db.prepare('SELECT id, file_path, format, content_hash, orientation FROM photos WHERE id = ?');
      await Promise.all(job.lanes.map(async (l) => {
        while (!job.stopped && at < ids.length) {
          const p = one.get(ids[at++]);
          if (!p) { job.done++; continue; }
          await takeTurn(job);
          if (job.stopped) return;
          const files = [thumbnails.thumbFile(p.content_hash, 'GRID', p.orientation), ...(LOOK.includes(p.format) ? [p.file_path] : [])].filter((f) => fs.existsSync(f));
          const r = files.length ? await l.ask({ files }) : { error: 'out of reach' };
          if (job.stopped && r.error) return;
          if (r.vector) broken = 0;
          else if (files.length && !r.unreadable && !r.gone && ++broken > 5) throw new Error(`Photos can’t be described: ${r.error}`);
          if (r.error) job.failed++;
          if (r.vector || r.unreadable || r.gone) job.unsaved.push([p.content_hash, r]); // a photo that stops the process is not tried again
          job.done++;
          if (Date.now() - job.savedAt > SAVE_EVERY_MS) flush(job);
        }
      }));
      flush(job);
      if (!job.stopped) db.prepare('DELETE FROM photo_vectors WHERE model <> ?').run(model.KEY); // of an earlier version
      last = { ended: job.stopped ? 'stopped' : 'complete', done: job.done, failed: job.failed };
    } catch (e) {
      job.stopped = true;
      last = { ended: 'failed', message: (refusal(e) || e).message, done: job.done };
    } finally {
      for (const l of job.lanes) l.stop();
      if (run === job) run = null;
    }
  })();
  return status();
}

/** Stop; what is done stays. Resolves when nothing touches the catalog any more. */
async function stop() {
  const job = run;
  if (!job) return;
  job.stopped = true;
  for (const l of job.lanes) l.stop();
  await job.promise;
  if (job.db.open) flush(job);
}

async function pause() { setMeta(getDb(), 'discovery_mode', 'paused'); await stop(); return status(); }

/** Delete the descriptions in this library; it stays off until turned on again. */
async function clear() {
  await stop();
  await closeSearch();
  setMeta(getDb(), 'discovery_mode', 'off');
  getDb().prepare('DELETE FROM photo_vectors').run();
  last = null;
  return status();
}

/** After a scan or when a library is opened: keep up, if the user wants that. */
function resume() { if (mode() === 'on' && model.installed()) start(); }

/* ----------------------------------- searching ----------------------------------- */

const IDLE_MS = 4 * 60000; // the process holds some 250 MB, so it goes when nobody is searching
let searcher = null;
let idle = 0;
let turn = Promise.resolve();

async function closeSearch() { clearTimeout(idle); if (searcher) searcher.stop(); searcher = null; }

/** Changes whenever the set of described photos may have. While photos are being described, new ones join every 15 s. */
function libraryKey(db) {
  const version = statement(db, 'SELECT total_changes()').pluck().get();
  return run ? `run${Math.floor(Date.now() / 15000)}` : `${version}|${db.pragma('data_version', { simple: true })}`;
}

/** Can photos be found by content right now? */
const usable = () => model.installed() && mode() !== 'off' && counts().described > 0;

/** Get the process going before it is needed, e.g. when the search box is opened. */
function warm() { if (usable()) ask({ warm: true }).catch(() => {}); }

function ask(message) {
  clearTimeout(idle);
  idle = setTimeout(closeSearch, IDLE_MS);
  idle.unref();
  const answer = turn.then(async () => {
    if (!(await model.verify())) throw fail('MODEL_MISSING', 'The download for searching by content is damaged. Download it again in Settings.', 409);
    if (!searcher) searcher = lane(worker, [model.dir()], { timeout: 30000 });
    const r = await searcher.ask(message);
    if (r.error) throw fail('SEARCH_FAILED', 'Searching by content didn’t work this time.', 503);
    return r;
  });
  turn = answer.catch(() => {});
  return answer;
}

/**
 * Photos that look like `words`, best first, in two levels of confidence; with neither, the
 * nearest few. `among`: ids to choose from, or null for all.
 */
function find(words, among = null) {
  const db = getDb();
  return ask({ words, among: among && Uint32Array.from(among), file: db.name, key: libraryKey(db), model: model.KEY });
}

module.exports = {
  status, mode, start, stop, pause, clear, resume, usable, find, warm, closeSearch,
  touch: () => { lastRequest = Date.now(); },
  waitFor: (fn) => { blocked = fn; },
  idle: () => (run ? run.promise : Promise.resolve()),
  _useWorker: (file) => { worker = file || path.join(__dirname, 'worker.js'); },
};
