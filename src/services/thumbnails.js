'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const runtimePaths = require('../runtime-paths');
const { getDb, statement, getMeta, setMeta } = require('../db/database');
const { renderJpeg, readGeometry } = require('./imagedecode');
const { hashBuffer } = require('./hashing');

/**
 * Thumbnail generation pipeline (plan/features.md Section 6).
 *
 *   GRID    - fits 400x400, made during the scan, never evicted
 *   PREVIEW - fits 1600x1600, made the first time it is asked for
 *   LARGE   - fits 2048x2048, the full view of formats a browser can't show
 *
 * Files are named by content hash and orientation, so a moved photo keeps its
 * thumbnails and a rotated one gets new ones. PREVIEW and LARGE share a size cap,
 * least recently used first; their sizes are recorded, so enforcing it needs no
 * file access.
 */

const { scanning } = config;
const tier = (px, quality) => ({ width: px, height: px, quality });
const TIERS = {
  GRID: tier(scanning.THUMBNAIL_GRID_PX, scanning.THUMBNAIL_GRID_QUALITY),
  PREVIEW: tier(scanning.THUMBNAIL_PREVIEW_PX, scanning.THUMBNAIL_PREVIEW_QUALITY),
  LARGE: tier(scanning.THUMBNAIL_LARGE_PX, scanning.THUMBNAIL_LARGE_QUALITY),
};
const TMP_DIR = 'tmp';
const EVICTION_DELAY_MS = 2000;

/** 'MICRO' is the former name of GRID; anything unknown falls back to GRID too. */
const tierName = (sizeType) => (Object.hasOwn(TIERS, sizeType) ? sizeType : 'GRID');

const thumbDir = () => runtimePaths.paths().thumbnailDir;

function thumbName(hash, sizeType, orientation) {
  return `${(hash || 'nohash').slice(0, 64)}_o${orientation || 1}_${tierName(sizeType)}.jpg`;
}

function thumbFile(hash, sizeType, orientation = 1) {
  return path.join(thumbDir(), thumbName(hash, sizeType, orientation));
}

/** Out of space is about the disk, not the photo, so it must not be shrugged off. */
const isDiskFull = (err) => !!err && ['ENOSPC', 'EDQUOT', 'SQLITE_FULL'].includes(err.code);

/** Size of a finished JPEG, or 0 if it is missing or was cut short. */
async function completeSize(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const { size } = await handle.stat();
    if (size < 4) return 0;
    const end = Buffer.alloc(2);
    await handle.read(end, 0, 2, size - 2);
    return end[0] === 0xff && end[1] === 0xd9 ? size : 0;
  } catch (_) {
    return 0;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

let tmpCounter = 0;

/*
 * Encode to a buffer and write it with Node's fs rather than handing the path to
 * sharp's .toFile(). libvips opens paths through the plain Win32 API and so fails
 * once the destination exceeds MAX_PATH (260 chars), which a project nested a few
 * folders deep reaches easily. Written under a temporary name first, so a crash
 * or a concurrent reader never sees half a file.
 */
async function writeAtomic(out, buf) {
  const dir = path.join(path.dirname(out), TMP_DIR);
  const tmp = path.join(dir, `${process.pid}-${++tmpCounter}`);
  try {
    try {
      await fsp.writeFile(tmp, buf);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, buf);
    }
    await fsp.rename(tmp, out);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

/* A failed thumbnail is reported by the caller; set SGT_DEBUG=1 for the details. */
function debug(file, e) {
  if (process.env.SGT_DEBUG) console.warn(`[thumbnails] ${path.basename(file)} failed: ${e.message}`);
}

const inFlight = new Map(); // output path -> promise of its size in bytes

/** Return the size of `out`, rendering it first unless it is already complete or on its way. */
function ensure(out, render) {
  if (!inFlight.has(out)) {
    inFlight.set(out, (async () => {
      const ready = await completeSize(out);
      if (ready) return ready;
      const buf = await render();
      await writeAtomic(out, buf);
      return buf.length;
    })().finally(() => inFlight.delete(out)));
  }
  return inFlight.get(out);
}

/**
 * Make the GRID thumbnail during a scan. Touches no database row, so it can run
 * in parallel; pass the result to recordThumbnail() when committing.
 * @param {string|Buffer} input source path or already-read bytes
 * @returns {Promise<{name:string, bytes:number}>}
 */
async function renderGrid(input, hash, format, orientation) {
  const out = thumbFile(hash, 'GRID', orientation);
  try {
    const bytes = await ensure(out, () => renderJpeg(input, format, TIERS.GRID));
    return { name: path.basename(out), bytes };
  } catch (e) {
    debug(out, e);
    throw e;
  }
}

/** The GRID entry of a photo that can't be rendered: zero bytes, so scans don't retry it until it changes. */
const failedGrid = (hash, orientation) => ({ name: thumbName(hash, 'GRID', orientation), bytes: 0 });

/** Upsert the thumbnail_cache row for a finished file. */
function recordThumbnail(db, photoId, sizeType, { name, bytes }) {
  const now = new Date().toISOString();
  statement(db, `
    INSERT INTO thumbnail_cache (photo_id, size_type, file_path, created_at, last_accessed_at, bytes)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(photo_id, size_type) DO UPDATE SET
      file_path = excluded.file_path, bytes = excluded.bytes, last_accessed_at = excluded.last_accessed_at
  `).run(photoId, tierName(sizeType), name, now, now, bytes);
}

/**
 * Forget a photo's thumbnails after its content or orientation changed. Returns
 * their file names, for deleteUnused() once the change is committed.
 */
function forgetThumbnails(db, photoId) {
  const names = statement(db, 'SELECT file_path FROM thumbnail_cache WHERE photo_id = ?').pluck().all(photoId);
  statement(db, 'DELETE FROM thumbnail_cache WHERE photo_id = ?').run(photoId);
  return names;
}

/** Delete the named thumbnail files, except those another photo still uses. */
async function deleteUnused(db, names) {
  const dir = thumbDir();
  const used = statement(db, 'SELECT 1 FROM thumbnail_cache WHERE file_path = ? LIMIT 1');
  for (const name of new Set(names)) {
    if (!used.get(name)) await fsp.unlink(path.join(dir, path.basename(name))).catch(() => {});
  }
}

/* ------------------------------- On-demand renders ------------------------------ */

const PRIORITY = ['GRID', 'PREVIEW', 'LARGE'];
const pending = Object.fromEntries(PRIORITY.map((t) => [t, []]));
let rendering = 0;

function pump() {
  while (rendering < scanning.THUMBNAIL_ON_DEMAND_CONCURRENCY) {
    const queue = PRIORITY.map((t) => pending[t]).find((q) => q.length);
    if (!queue) return;
    const { task, resolve, reject } = queue.shift();
    rendering++;
    task().then(resolve, reject).finally(() => { rendering--; pump(); });
  }
}

/** Run `task` when a slot is free, what the grid is waiting for first. */
function enqueue(sizeType, task) {
  const queued = PRIORITY.reduce((n, t) => n + pending[t].length, 0);
  if (queued >= scanning.THUMBNAIL_ON_DEMAND_MAX_QUEUE) {
    const e = new Error('Too many thumbnails are being prepared. Try again in a moment.');
    e.errorCode = 'BUSY';
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    pending[sizeType].push({ task, resolve, reject });
    pump();
  });
}

/** Thumbnail from before orientation was part of the name, for when the photo is out of reach. */
async function legacyFile(dir, hash, sizeType) {
  for (const old of sizeType === 'GRID' ? ['PREVIEW', 'MICRO'] : ['LARGE', 'PREVIEW']) {
    const file = path.join(dir, `${(hash || 'nohash').slice(0, 64)}_${old}.jpg`);
    if (await completeSize(file)) return file;
  }
  return null;
}

/**
 * Render the requested tier from the photo on disk. If the file changed since it
 * was indexed, the result is stored under what the file contains now, so the old
 * content's thumbnail is never overwritten with a different picture.
 */
async function renderFromDisk(photo, dir, sizeType) {
  const st = await fsp.stat(photo.file_path);
  const named = (hash, orientation) => path.join(dir, thumbName(hash, sizeType, orientation));
  if (st.size === photo.file_size && Math.floor(st.mtimeMs) === photo.mtime) {
    const out = named(photo.content_hash, photo.orientation);
    return { file: out, bytes: await ensure(out, () => renderJpeg(photo.file_path, photo.format, TIERS[sizeType])) };
  }
  const { hash, buffer } = await hashBuffer(photo.file_path, photo.format, await fsp.readFile(photo.file_path));
  const { orientation } = await readGeometry(buffer, photo.format);
  const out = named(hash, orientation);
  const bytes = await ensure(out, () => renderJpeg(buffer, photo.format, TIERS[sizeType]));
  const current = hash === photo.content_hash && orientation === (photo.orientation || 1);
  return { file: out, bytes: current ? bytes : 0 };
}

/**
 * Resolve a thumbnail path for the UI, making it if it is missing or damaged.
 * Returns null when the photo is unknown or can't be rendered.
 */
async function resolveThumbnail(photoId, sizeType) {
  const size = tierName(sizeType);
  const db = getDb();
  const dir = thumbDir();
  const photo = statement(
    db,
    'SELECT content_hash, orientation, file_path, file_size, mtime, format FROM photos WHERE id = ?'
  ).get(photoId);
  if (!photo) return null;

  let file = path.join(dir, thumbName(photo.content_hash, size, photo.orientation));
  let bytes = await completeSize(file);
  if (!bytes) {
    try {
      ({ file, bytes } = await enqueue(size, () => renderFromDisk(photo, dir, size)));
    } catch (e) {
      if (e.errorCode === 'BUSY') throw e;
      debug(file, e);
      return legacyFile(dir, photo.content_hash, size);
    }
  }
  if (bytes) noteUse(db, photoId, size, path.basename(file), bytes);
  return file;
}

/**
 * Bookkeeping off the response path. GRID is never evicted, so its use isn't
 * tracked beyond the first time. `db` is the catalog the request started with:
 * if another project was opened meanwhile, the id means a different photo.
 */
function noteUse(db, photoId, sizeType, name, bytes) {
  setImmediate(() => {
    try {
      if (!db.open || getDb() !== db) return;
      const row = statement(db, 'SELECT file_path, bytes FROM thumbnail_cache WHERE photo_id = ? AND size_type = ?')
        .get(photoId, sizeType);
      if (row && row.file_path === name && row.bytes && sizeType === 'GRID') return;
      recordThumbnail(db, photoId, sizeType, { name, bytes });
      if (sizeType !== 'GRID') scheduleEviction();
    } catch (_) { /* only orders eviction */ }
  });
}

/* ----------------------------------- Clean-up ---------------------------------- */

let evictionTimer = null;

function scheduleEviction() {
  if (evictionTimer) return;
  evictionTimer = setTimeout(() => {
    evictionTimer = null;
    try { enforceLruEviction(); } catch (_) { /* project closed meanwhile */ }
  }, EVICTION_DELAY_MS);
  evictionTimer.unref();
}

/** Remove the least recently used PREVIEW and LARGE files while they exceed the cap. */
function enforceLruEviction() {
  const db = getDb();
  const cap = config.cache.THUMBNAIL_MAX_BYTES;
  // Duplicate photos share a file, so count and evict by file rather than by row.
  const files = `SELECT file_path, MAX(bytes) bytes, MAX(last_accessed_at) used
                 FROM thumbnail_cache WHERE size_type <> 'GRID' GROUP BY file_path`;
  let total = db.prepare(`SELECT COALESCE(SUM(bytes), 0) FROM (${files})`).pluck().get();
  if (total <= cap) return { evicted: 0, total };

  const victims = [];
  for (const f of db.prepare(`${files} ORDER BY used, file_path`).iterate()) {
    if (total <= cap) break;
    victims.push(f.file_path);
    total -= f.bytes;
  }
  const forget = db.prepare('DELETE FROM thumbnail_cache WHERE file_path = ?');
  const dir = thumbDir();
  db.transaction(() => {
    for (const name of victims) {
      try {
        fs.unlinkSync(path.join(dir, path.basename(name)));
      } catch (err) {
        if (err.code !== 'ENOENT') continue; // in use: stay accountable for it
      }
      forget.run(name);
    }
  })();
  return { evicted: victims.length, total };
}

/**
 * Remove leftovers: temporary files from a crash, and thumbnails in the naming
 * scheme of older builds once their replacement exists. An old one is kept while
 * it is the only picture of a photo whose file may be offline.
 */
async function cleanStaleFiles({ minAgeMs = 60 * 60 * 1000 } = {}) {
  const db = getDb();
  const dir = thumbDir();
  let removed = 0;
  const tmp = path.join(dir, TMP_DIR);
  for (const name of await fsp.readdir(tmp).catch(() => [])) {
    const file = path.join(tmp, name);
    try {
      if (Date.now() - (await fsp.stat(file)).mtimeMs < minAgeMs) continue; // another window may be writing it
      await fsp.unlink(file);
      removed++;
    } catch (_) { /* already gone */ }
  }

  if (!getMeta(db, 'legacy_thumbnails')) return removed;
  const waitingFor = db.prepare(`
    SELECT 1 FROM photos p WHERE p.content_hash = ? AND NOT EXISTS
      (SELECT 1 FROM thumbnail_cache t WHERE t.photo_id = p.id AND t.size_type = 'GRID' AND t.bytes > 0) LIMIT 1`);
  let left = 0;
  for (const name of await fsp.readdir(dir).catch(() => [])) {
    const m = /^([0-9a-f]{64}|nohash)_(MICRO|PREVIEW|LARGE)\.jpg$/.exec(name);
    if (!m) continue;
    if (waitingFor.get(m[1])) { left++; continue; }
    try { await fsp.unlink(path.join(dir, name)); removed++; } catch (_) { left++; }
  }
  if (!left && db.open) setMeta(db, 'legacy_thumbnails', null);
  return removed;
}

module.exports = {
  resolveThumbnail, renderGrid, failedGrid, recordThumbnail, forgetThumbnails, deleteUnused,
  enforceLruEviction, cleanStaleFiles, thumbFile, isDiskFull,
};
