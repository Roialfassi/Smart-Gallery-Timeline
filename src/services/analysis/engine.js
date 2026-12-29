'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { getDb, statement, getMeta, setMeta } = require('../../db/database');
const thumbnails = require('../thumbnails');
const { VERSION } = require('./features');

/**
 * Runs the photo analysis in the background. Results are saved every two seconds, so
 * stopping, closing the app or a power cut loses next to nothing: the next run continues
 * with what is missing. New and changed photos, and those of an older VERSION, count as missing.
 *
 * Modes, kept per library:
 *   off   nothing is analysed. Everything else works, with dates and places alone
 *   ask   only when the user asks for it (the default)
 *   auto  whatever is missing, after each scan and when the library is opened
 */
const MODES = ['off', 'ask', 'auto'];
const LANES = Math.max(1, Math.min(3, Math.floor(os.cpus().length / 4)));
const QUIET_MS = 350; // after a request from the user, wait this long before the next photo
const MAX_WAIT_MS = 2500; // but never stop altogether because somebody is scrolling
const PHOTO_TIMEOUT_MS = 60000;
// Every write makes the timeline check whether its photos changed, so results are saved together.
const SAVE_EVERY_MS = 2000;

let run = null;
let last = null; // how the previous run ended
let revision = 0; // changes with every saved photo, for caches built on the analysis
let lastRequest = 0;
let blocked = () => null; // set by the server: names a job that should have the computer to itself

const mode = () => { const m = getMeta(getDb(), 'analysis_mode'); return MODES.includes(m) ? m : 'ask'; };
const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });

const MISSING = `p.status = 'active' AND (a.photo_id IS NULL OR a.version <> ${VERSION} OR a.content_hash IS NOT p.content_hash)`;

function counts() {
  const db = getDb();
  const total = statement(db, "SELECT COUNT(*) FROM photos WHERE status = 'active'").pluck().get();
  const missing = statement(db, `SELECT COUNT(*) FROM photos p LEFT JOIN photo_analysis a ON a.photo_id = p.id WHERE ${MISSING}`).pluck().get();
  return { total, analysed: total - missing };
}

function status() {
  const db = getDb();
  const bytes = statement(db, 'SELECT COALESCE(SUM(LENGTH(look)), 0) + COUNT(*) * 110 FROM photo_analysis').pluck().get();
  return {
    mode: mode(), ...counts(), bytes, running: !!run,
    job: run && { done: run.done, total: run.total, failed: run.failed, waiting: run.waiting },
    last,
  };
}

function flush(job) {
  const db = getDb();
  const list = job.unsaved.splice(0);
  job.savedAt = Date.now();
  if (list.length) db.transaction(() => { for (const [photo, r] of list) save(db, photo, r); })();
}

function save(db, photo, r) {
  const n = (v) => (v === null || v === undefined ? null : Math.round(v * 1e4) / 1e4);
  statement(db, `INSERT OR REPLACE INTO photo_analysis (photo_id, version, content_hash, source, sharpness, detail, mean, low, median, high, white, black, look)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(photo.id, VERSION, photo.content_hash, r.error ? 'failed' : r.source, n(r.sharpness), n(r.detail), n(r.mean), n(r.low), n(r.median), n(r.high), n(r.white), n(r.black),
      r.look ? Buffer.from(r.look, 'base64') : null);
  revision++;
}

/** One child process, one photo at a time. Replaced if it crashes or hangs on a file. */
function lane() {
  let child = null;
  let settle = null;
  const start = () => {
    child = fork(path.join(__dirname, 'worker.js'), [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    const own = child;
    const gone = () => { if (child === own) child = null; if (settle && settle.child === own) settle.done({ error: 'The analysis process stopped' }); };
    own.on('message', (m) => { if (settle && settle.child === own) settle.done(m); });
    own.on('exit', gone);
    own.on('error', gone);
  };
  return {
    analyse(job) {
      if (!child) start();
      return new Promise((resolve) => {
        const timer = setTimeout(() => { if (child) child.kill(); }, PHOTO_TIMEOUT_MS);
        settle = { child, done: (m) => { clearTimeout(timer); settle = null; resolve(m); } };
        child.send(job, (e) => { if (e && settle) settle.done({ error: e.message }); });
      });
    },
    stop() { if (child) child.kill(); },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Let the user, and jobs the user is waiting for, go first. */
async function takeTurn(job) {
  for (;;) {
    if (job.stopped) return;
    job.waiting = blocked();
    if (!job.waiting) break;
    await sleep(400);
  }
  const since = Date.now();
  while (!job.stopped && Date.now() - lastRequest < QUIET_MS && Date.now() - since < MAX_WAIT_MS) await sleep(50);
}

async function work(job, ids) {
  const db = getDb();
  const next = db.prepare(`SELECT p.id, p.file_path, p.format, p.content_hash, p.orientation FROM photos p LEFT JOIN photo_analysis a ON a.photo_id = p.id WHERE p.id = ? AND ${MISSING}`);
  let at = 0;
  const one = async (l) => {
    while (!job.stopped && at < ids.length) {
      const photo = next.get(ids[at++]);
      if (!photo) { job.done++; continue; }
      await takeTurn(job);
      if (job.stopped) return;
      const preview = thumbnails.thumbFile(photo.content_hash, 'GRID', photo.orientation);
      const files = [{ path: photo.file_path, source: 'file' }, { path: preview, source: 'preview' }].filter((f) => fs.existsSync(f.path));
      const r = files.length ? await l.analyse({ id: photo.id, files, format: photo.format }) : { error: 'out of reach', skip: true };
      if (job.stopped && r.error) return; // ended by us, not by the photo
      if (r.error) job.failed++;
      if (!r.skip) job.unsaved.push([photo, r]); // out of reach isn't the photo's fault: try again next time
      job.done++;
      if (Date.now() - job.savedAt > SAVE_EVERY_MS) flush(job);
    }
  };
  await Promise.all(job.lanes.map(one));
  flush(job);
}

/** Analyse what is missing among `only`, or in the whole library. Returns at once. */
function start({ only = null, quiet = false } = {}) {
  if (mode() === 'off') { if (quiet) return status(); throw fail('ANALYSIS_OFF', 'Photo analysis is turned off in Settings.', 409); }
  const db = getDb();
  const ids = db.prepare(`SELECT p.id FROM photos p LEFT JOIN photo_analysis a ON a.photo_id = p.id WHERE ${MISSING}
    ${only ? 'AND p.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY p.date_taken DESC`).pluck().all(...(only ? [JSON.stringify(only)] : []));
  if (run && only) { // what the user is waiting for goes before the rest
    run.queue.push(ids);
    run.total += ids.length;
    return status();
  }
  if (run || !ids.length) return status();
  const job = run = { done: 0, total: ids.length, failed: 0, waiting: null, stopped: false, queue: [], lanes: Array.from({ length: LANES }, lane), unsaved: [], savedAt: Date.now() };
  last = null;
  job.promise = (async () => {
    try {
      let rest = ids;
      while (rest && !job.stopped) {
        // In portions, so that a more urgent request waits for one portion at most.
        const urgent = job.queue.shift();
        if (urgent) { await work(job, urgent); continue; }
        await work(job, rest.slice(0, 48));
        rest = rest.length > 48 ? rest.slice(48) : null;
        if (!rest && job.queue.length) rest = [];
      }
      last = { ended: job.stopped ? 'stopped' : 'complete', done: job.done, failed: job.failed };
    } catch (e) {
      last = { ended: 'failed', message: e.message, done: job.done };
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
}

async function setMode(value) {
  if (!MODES.includes(value)) throw fail('VALIDATION_ERROR', 'Unknown analysis mode.');
  setMeta(getDb(), 'analysis_mode', value);
  if (value === 'off') await stop();
  if (value === 'auto') start();
  return status();
}

/** Delete everything the analysis worked out. What the user decided is kept. */
async function clear() {
  await stop();
  getDb().prepare('DELETE FROM photo_analysis').run();
  revision++;
  last = null;
  return status();
}

/** After a scan or when a library is opened: carry on if the user wants that. */
function resume() { if (mode() === 'auto') start({ quiet: true }); }

module.exports = {
  MODES, status, start, stop, setMode, clear, resume, mode,
  revision: () => revision,
  touch: () => { lastRequest = Date.now(); },
  waitFor: (fn) => { blocked = fn; },
  idle: () => (run ? run.promise : Promise.resolve()),
};
