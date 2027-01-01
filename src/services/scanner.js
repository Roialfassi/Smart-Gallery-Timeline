'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const runtimePaths = require('../runtime-paths');
const { getDb, statement, getMeta, setMeta } = require('../db/database');
const { DATE_LOCAL_SQL } = require('../db/migrations');
const { foldPath, samePath, below } = require('../db/paths');
const { computeContentHash, hashBuffer, streamSha256 } = require('./hashing');
const { extractMetadata, fallbackDate } = require('./metadata');
const { readGeometry } = require('./imagedecode');
const { cityForCoord } = require('./cities');
const thumbnails = require('./thumbnails');
const rollups = require('./rollups');
const keywords = require('./keywords');

/**
 * Ingestion & incremental scan engine (plan/architecture.md Section 4).
 *
 *   1. Discover the image files on disk, noting every place that couldn't be read
 *   2. Match them to catalog rows by path; files of unchanged size and mtime are done
 *   3. Process the rest in batches: read, hash, extract and render in parallel, then
 *      commit the batch in one transaction. A photo whose content is known but whose
 *      old path no longer holds it is a move, and keeps its row, tags and edits
 *   4. Mark rows whose file is certainly gone as 'missing'. Rows are never deleted
 *   5. Refresh rollups and folder tags, if anything they depend on changed
 *
 * Stopping at any point (cancel, crash, power loss) keeps all committed batches,
 * and the next scan picks up from there.
 */

const { scanning } = config;
const IGNORE_EXT = new Set(scanning.IGNORE_EXTENSIONS);
const IMAGE_EXT = new Set(config.formats.ALL_IMAGES);
const WRITABLE_EXT = new Set(config.formats.WRITABLE);
const CONCURRENCY = Math.max(1, scanning.SCAN_CONCURRENCY || 4);
const STAT_CONCURRENCY = 16;
const MAX_ISSUES = 200;
const PROGRESS_MS = 150;

/** Name of a copy in progress (see importer.js). Specific enough never to match a user's file. */
const PARTIAL_COPY = /\.sgt-[0-9a-f]{8}\.part$/;
const PARTIAL_MIN_AGE_MS = 10 * 60 * 1000;
const SYSTEM_FILES = new Set(['desktop.ini', 'thumbs.db']);

const isAbsent = (err) => !!err && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
const normExt = (file) => path.extname(file).toLowerCase();

/** Allows `limit` units of work at once; a task may weigh more than one unit. */
function createLimiter(limit) {
  let used = 0;
  let waiting = [];
  let head = 0; // a plain shift() gets slow with 100,000 files waiting
  return async function run(task, weight = 1) {
    const cost = Math.min(weight, limit); // anything bigger simply runs alone
    if (waiting.length > head || used + cost > limit) {
      await new Promise((resolve) => waiting.push({ cost, resolve }));
    } else used += cost;
    try {
      return await task();
    } finally {
      used -= cost;
      while (waiting.length > head && used + waiting[head].cost <= limit) {
        const next = waiting[head];
        waiting[head++] = undefined;
        used += next.cost;
        next.resolve();
      }
      if (head === waiting.length) { waiting = []; head = 0; }
    }
  };
}

/** Emit at most every PROGRESS_MS, unless forced. */
function throttled(emit) {
  let last = 0;
  return (evt, force) => {
    const now = Date.now();
    if (!force && now - last < PROGRESS_MS) return;
    last = now;
    emit(evt);
  };
}

/* ---------------------------------- Discovery --------------------------------- */

/**
 * Find the image files below `root`. Besides `files` ({path, size, mtime}, sorted
 * by path) the result lists what could NOT be examined, so that a scan never
 * mistakes "couldn't look" for "isn't there":
 *   unreachable  folders and files that failed to read
 *   links        linked folders, which are not followed
 *   nested       subfolders that are projects of their own (a hard boundary)
 *   emptyDirs    folders without any entries
 */
async function discoverTree(root, { signal, onFound } = {}) {
  const found = {
    files: [], unreachable: [], errors: [], links: [], nested: [], emptyDirs: [], partials: [], ignored: {},
  };
  const limit = createLimiter(STAT_CONCURRENCY);
  const fail = (p, stage, err) => {
    found.unreachable.push(p);
    found.errors.push({ path: p, stage, reason: err.message });
  };

  async function examine(full) {
    if (signal && signal.aborted) return;
    try {
      const st = await limit(() => fsp.stat(full));
      found.files.push({ path: full, size: st.size, mtime: Math.floor(st.mtimeMs) });
      if (onFound) onFound(found.files.length);
    } catch (err) { fail(full, 'stat', err); }
  }

  async function walk(dir) {
    if (signal && signal.aborted) return;
    let entries;
    try {
      entries = await limit(() => fsp.readdir(dir, { withFileTypes: true }));
    } catch (err) { fail(dir, 'folder', err); return; }
    if (dir !== root && entries.some((e) => e.name.toLowerCase() === '.smartgallery')) {
      found.nested.push(dir);
      return;
    }
    if (!entries.length) found.emptyDirs.push(dir);

    const folders = [];
    const images = [];
    for (const ent of entries) {
      const { name } = ent;
      const full = path.join(dir, name);
      if (ent.isDirectory()) {
        if (name !== 'node_modules' && !name.startsWith('.')) folders.push(full);
      } else if (ent.isSymbolicLink()) {
        found.links.push(full);
      } else if (ent.isFile() && !name.startsWith('._')) { // macOS writes "._x.jpg" next to x.jpg
        const ext = normExt(name);
        if (PARTIAL_COPY.test(name)) found.partials.push(full);
        else if (IMAGE_EXT.has(ext)) images.push(full);
        else if (!IGNORE_EXT.has(ext) && !name.startsWith('.') && !SYSTEM_FILES.has(name.toLowerCase())) {
          const key = ext || '(none)';
          found.ignored[key] = (found.ignored[key] || 0) + 1;
        }
      }
    }
    await Promise.all(images.map(examine));
    await Promise.all(folders.map(walk));
  }

  await walk(root);
  found.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return found;
}

/** Image files below `root` as [{path, size, mtime}]. */
async function discover(root, opts) {
  return (await discoverTree(root, opts)).files;
}

/** Remove copies that an interrupted import left behind. */
async function removePartialCopies(partials) {
  for (const file of partials) {
    try {
      const st = await fsp.stat(file);
      if (Date.now() - Math.max(st.ctimeMs, st.birthtimeMs) < PARTIAL_MIN_AGE_MS) continue;
      await fsp.unlink(file);
    } catch (_) { /* in use or already gone */ }
  }
}

/**
 * The directories row for a folder. Spelling follows the open project and earlier
 * scans, so that "c:\photos" and "C:\Photos" are never indexed as two folders.
 */
function getOrCreateDirectory(dirPath) {
  const db = getDb();
  let abs = path.resolve(dirPath);
  const active = runtimePaths.getActive();
  const rel = active && below(active.baseDir)(abs);
  if (rel) abs = rel.length ? path.join(active.baseDir, ...rel) : active.baseDir;
  const known = db.prepare('SELECT * FROM directories').all();
  const existing = known.find((d) => d.path === abs) || known.find((d) => samePath(d.path, abs));
  if (existing) return existing;
  const info = db.prepare('INSERT INTO directories (path, status) VALUES (?, ?)').run(abs, 'idle');
  return db.prepare('SELECT * FROM directories WHERE id = ?').get(info.lastInsertRowid);
}

/* ------------------------------------ Run ------------------------------------- */

/** State shared by one scan or import: summary, issue list, progress and database. */
function createRun(directory, { onProgress, signal } = {}) {
  const emit = (evt) => { if (onProgress) onProgress(evt); };
  const progress = throttled(emit);
  const issueProgress = throttled(emit);
  let issues = 0;
  const run = {
    db: getDb(),
    directory,
    signal,
    emit,
    progress,
    limitBytes: createLimiter(scanning.SCAN_MAX_BYTES_IN_FLIGHT),
    fatal: null, // an error that ends the run once the current batch is committed
    lostRoot: false,
    // Photos whose folder tags need a refresh; null means all of them (left over from an
    // interrupted run, or too many to be worth listing).
    retag: getMeta(getDb(), 'folder_tags_dirty') ? null : [],
    unmatched: new Set(), // rows whose path discovery did not find
    changed: new Set(), // rows whose file differs from the catalog and is still queued
    displaced: new Set(), // rows whose path was taken over by another photo
    summary: {
      added: 0, updated: 0, moved: 0, missing: 0, skipped: 0, failed: 0, thumbnailFailed: 0,
      repaired: 0, heldBack: 0, cancelled: false, unreachable: [], ignored: {}, issues: [],
    },
    cancelled: () => !!(signal && signal.aborted),
    issue(file, stage, reason) {
      issues++;
      if (run.summary.issues.length < MAX_ISSUES) run.summary.issues.push({ path: file, stage, reason });
      issueProgress({ phase: 'issue', issues }, issues === 1);
    },
  };
  run.applyPhoto = run.db.transaction(applyPhoto);
  return run;
}

function diskFullError(err) {
  const e = new Error('The disk is full. Everything processed so far has been kept.');
  e.errorCode = 'DISK_FULL';
  e.cause = err;
  return e;
}

/* ----------------------------------- Compute ---------------------------------- */

/** Read and hash a file that is already in the library. */
async function readFromDisk(file) {
  if (file.size > scanning.SCAN_MAX_BUFFERED_FILE_BYTES) {
    return { file, buffer: null, hash: await streamSha256(file.path) };
  }
  const format = normExt(file.path).slice(1);
  return { file, ...(await hashBuffer(file.path, format, await fsp.readFile(file.path))) };
}

async function buildPhotoRecord(directoryId, { file, buffer, hash }) {
  const ext = normExt(file.path);
  const format = ext.slice(1);
  const meta = await extractMetadata(file.path, buffer, { mtimeMs: file.mtime });
  const geometry = await readGeometry(buffer || file.path, format)
    .catch(() => ({ width: null, height: null, orientation: 1 }));
  return {
    directory_id: directoryId,
    file_path: file.path,
    file_name: path.basename(file.path),
    folder_name: path.basename(path.dirname(file.path)),
    file_size: file.size,
    mtime: file.mtime,
    content_hash: hash,
    format,
    writable: WRITABLE_EXT.has(ext) ? 1 : 0,
    date_taken: meta.date_taken,
    tz_offset: meta.tz_offset,
    date_source: meta.date_source,
    date_local: meta.date_local ?? null,
    tz_source: meta.tz_source ?? null,
    country_code: meta.country_code,
    city: cityForCoord(meta.latitude, meta.longitude, meta.country_code),
    latitude: meta.latitude,
    longitude: meta.longitude,
    altitude: meta.altitude,
    camera_make: meta.camera_make,
    camera_model: meta.camera_model,
    orientation: geometry.orientation,
    width: geometry.width,
    height: geometry.height,
    status: 'active',
  };
}

/**
 * Everything about one file that needs no database write. `prepare` supplies the
 * bytes and hash; returning null means there is nothing to index. The bytes are
 * released when this returns: only the record goes on to the commit.
 */
async function compute(run, item, prepare) {
  let source;
  try {
    source = await prepare(item);
  } catch (err) {
    if (thumbnails.isDiskFull(err)) run.fatal = run.fatal || diskFullError(err);
    return { item, error: err, stage: err.stage || 'read' };
  }
  if (!source) return null;
  try {
    const rec = await buildPhotoRecord(run.directory.id, source);
    let grid;
    try {
      grid = await thumbnails.renderGrid(source.buffer || source.file.path, rec.content_hash, rec.format, rec.orientation);
    } catch (err) {
      if (thumbnails.isDiskFull(err)) {
        run.fatal = run.fatal || diskFullError(err);
        return { item, error: err, stage: 'thumbnail' };
      }
      run.summary.thumbnailFailed++;
      run.issue(source.file.path, 'thumbnail', err.message);
      grid = thumbnails.failedGrid(rec.content_hash, rec.orientation);
    }
    return { item, rec, grid };
  } catch (err) {
    return { item, error: err, stage: 'decode' };
  }
}

/* ------------------------------------ Commit ---------------------------------- */

// What a file tells us about its photo. User data (favourite, hidden, tags, albums,
// event edits) and added_at are deliberately not in this list.
const FILE_FIELDS = [
  'directory_id', 'file_path', 'file_name', 'folder_name', 'file_size', 'mtime', 'content_hash',
  'format', 'writable', 'date_taken', 'tz_offset', 'date_source', 'date_local', 'tz_source',
  'country_code', 'city', 'latitude', 'longitude', 'altitude', 'camera_make', 'camera_model',
  'orientation', 'width', 'height', 'status',
];
const INSERT_PHOTO =
  `INSERT INTO photos (${FILE_FIELDS.join(', ')}, added_at) VALUES (${FILE_FIELDS.map((f) => '@' + f).join(', ')}, @added_at)`;
// Where the user said where or when a photo was taken (corrections.js), that stays, and what the
// file says is kept beside it.
const SAID = { country_code: 'placed', city: 'placed', latitude: 'placed', longitude: 'placed',
  date_taken: 'dated', tz_offset: 'dated', date_source: 'dated', date_local: 'dated', tz_source: 'dated' };
const UPDATE_PHOTO = `UPDATE photos SET ${FILE_FIELDS.map((f) => (SAID[f] ? `${f} = CASE WHEN ${SAID[f]} = 1 THEN ${f} ELSE @${f} END` : `${f} = @${f}`)).join(', ')} WHERE id = @id`;
const UPDATE_RECORDED = `UPDATE photo_recorded SET ${Object.keys(SAID).map((f) => `${f} = @${f}`).join(', ')} WHERE photo_id = @id`;

/**
 * Find a row for this exact content whose own path no longer holds it: the photo
 * was moved here. Rows are taken in a fixed order (same file name first, then
 * oldest), so the outcome doesn't depend on where batches happen to split.
 */
function findMoved(run, rec, exceptId) {
  const rows = statement(
    run.db, `SELECT id, file_path, status, folder_name, content_hash, orientation FROM photos
     WHERE content_hash = ? AND id <> ? ORDER BY (file_name = ?) DESC, id`
  ).all(rec.content_hash, exceptId || 0, rec.file_name);
  return rows.find((row) => {
    if (row.status === 'missing') return true;
    if (run.unmatched.has(row.id)) {
      try { fs.statSync(row.file_path); return false; } catch (err) { return isAbsent(err); }
    }
    if (!run.changed.has(row.id)) return false; // a duplicate, still in its place
    // Its file changed too (names were swapped or shifted). It has moved unless
    // its own path still holds the same content.
    try {
      if (fs.statSync(row.file_path).size > scanning.SCAN_MAX_BUFFERED_FILE_BYTES) return false;
      return computeContentHash(row.file_path, normExt(row.file_path).slice(1)) !== row.content_hash;
    } catch (_) { return false; }
  });
}

/** Write one computed photo. Returns what happened and which thumbnails it left behind. */
function applyPhoto(run, { item, rec, grid }) {
  const { db } = run;
  const atPath = statement(
    db, 'SELECT id, status, folder_name, content_hash, orientation FROM photos WHERE file_path = ?'
  ).get(rec.file_path);
  const sameContent = atPath && atPath.content_hash === rec.content_hash;
  const moved = sameContent ? null : findMoved(run, rec, atPath && atPath.id);

  const target = moved || atPath;
  let outcome;
  let retag;
  let obsolete = [];
  let photoId;
  if (target) {
    if (moved && atPath) {
      // Another photo now sits at this path. Its row keeps its tags and waits to be
      // claimed by content, here or in a later scan.
      statement(db, "UPDATE photos SET file_path = ?, status = 'missing' WHERE id = ?")
        .run(`${rec.file_path} (replaced ${atPath.id})`, atPath.id);
      run.displaced.add(atPath.id);
      run.changed.delete(atPath.id);
    }
    photoId = target.id;
    statement(db, UPDATE_PHOTO).run({ ...rec, id: photoId });
    statement(db, UPDATE_RECORDED).run({ ...rec, id: photoId });
    if (target.content_hash !== rec.content_hash || (target.orientation || 1) !== rec.orientation) {
      obsolete = thumbnails.forgetThumbnails(db, photoId);
      // Part of every image address, so browsers stop showing the old picture.
      setMeta(db, 'image_revision', Number(getMeta(db, 'image_revision') || 0) + 1);
    }
    retag = target.folder_name !== rec.folder_name || target.status !== 'active';
    outcome = moved ? 'moved' : item.repair && sameContent ? 'repaired' : 'updated';
  } else {
    photoId = statement(db, INSERT_PHOTO).run({ ...rec, added_at: new Date().toISOString() }).lastInsertRowid;
    retag = true;
    outcome = 'added';
  }
  if (retag) setMeta(db, 'folder_tags_dirty', '1');
  thumbnails.recordThumbnail(db, photoId, 'GRID', grid);
  return { outcome, obsolete, photoId, retag };
}

const MAX_RETAG = 5000;

function addRetag(run, photoId) {
  if (!run.retag) return;
  run.retag.push(Number(photoId));
  if (run.retag.length > MAX_RETAG) run.retag = null;
}

/** Commit one batch in a single transaction, in input order. */
async function commitBatch(run, results) {
  const { db, summary } = run;
  const applied = [];
  const failures = [];
  try {
    db.transaction(() => {
      for (const result of results) {
        if (!result) continue;
        if (result.error) { failures.push(result); continue; }
        try {
          applied.push(run.applyPhoto(run, result)); // nested, so a savepoint per photo
        } catch (err) {
          if (!db.open || !db.inTransaction || thumbnails.isDiskFull(err)) throw err;
          failures.push({ item: result.item, error: err, stage: 'db' });
        }
      }
      if (applied.length) setMeta(db, 'rollups_dirty', '1');
    }).immediate();
  } catch (err) {
    throw thumbnails.isDiskFull(err) ? diskFullError(err) : err;
  }

  // Only now is any of it true.
  for (const { outcome, photoId, retag } of applied) {
    summary[outcome]++;
    if (retag) addRetag(run, photoId);
    run.unmatched.delete(photoId);
    run.changed.delete(photoId);
    run.displaced.delete(photoId);
  }
  for (const { item, error, stage } of failures) {
    if (run.fatal && thumbnails.isDiskFull(error)) continue; // reported once, as the reason for stopping
    if (stage !== 'copy') summary.failed++;
    run.issue(item.path, stage, error.message);
  }
  await thumbnails.deleteUnused(db, applied.flatMap((a) => a.obsolete));
  if (applied.length) run.emit({ phase: 'batch', added: summary.added, updated: summary.updated });
}

/**
 * Compute and commit `items` in order, batch by batch. A batch ends after a number
 * of files or a stretch of time, whichever comes first, and always covers an
 * unbroken range of the input.
 */
async function processItems(run, items, prepare, onItem) {
  let next = 0;
  let processed = 0;
  while (next < items.length && !run.cancelled() && !run.fatal) {
    const start = next;
    const startedAt = Date.now();
    const results = [];
    const lane = async () => {
      while (next < items.length && next - start < scanning.SCAN_BATCH_FILES &&
             !run.cancelled() && !run.fatal &&
             (next === start || Date.now() - startedAt < scanning.SCAN_BATCH_MS)) {
        const i = next++;
        results[i - start] = await run.limitBytes(() => compute(run, items[i], prepare), items[i].size);
        processed++;
        if (onItem) onItem(processed, processed === items.length);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, lane));
    await commitBatch(run, results);
    if (run.afterCommit) run.afterCommit();

    // Every single file failing usually means the drive went away.
    if (results.length && results.every((r) => r && r.error && r.stage === 'read')) {
      try { await fsp.readdir(run.directory.path); } catch (err) {
        run.lostRoot = true;
        run.issue(run.directory.path, 'folder', err.message);
        return;
      }
    }
    await new Promise((resolve) => setImmediate(resolve)); // let requests in between batches
  }
}

/* -------------------------------- Missing photos ------------------------------ */

const holdReasons = {
  empty: 'The folder looks empty or is not connected. Nothing was removed from the library.',
  mass: 'Most of the library could not be found. Check that the drive is connected. Nothing was removed.',
  emptyFolder: 'This folder is now empty. Its photos were kept in case a drive is not connected.',
};

const within = (dirs) => {
  const tests = dirs.map((d) => below(d));
  return (p) => tests.some((t) => t(p) !== null);
};

/** Rows below a place discovery couldn't look into are not "unmatched": nothing is known about them. */
function excludeUnseen(run, places) {
  if (!places.length) return;
  const isUnseen = within(places);
  const pathOf = run.db.prepare('SELECT file_path FROM photos WHERE id = ?').pluck();
  for (const id of run.unmatched) if (isUnseen(pathOf.get(id))) run.unmatched.delete(id);
}

/**
 * Mark rows whose file is certainly gone. Each one is looked up directly, and if
 * implausibly many are absent, nothing is marked at all unless the user confirmed it.
 */
async function markMissing(run, found, activeBefore, confirmMissing) {
  const { db, summary } = run;
  const root = run.directory.path;
  if (!run.unmatched.size) return;
  const hold = (where, reason, count) => {
    summary.heldBack += count;
    summary.unreachable.push(where);
    run.issue(where, 'missing', reason);
  };
  if (!found.files.length && !confirmMissing) { hold(root, holdReasons.empty, run.unmatched.size); return; }

  const isNested = within(found.nested);
  const pathOf = db.prepare("SELECT file_path FROM photos WHERE id = ? AND status = 'active'").pluck();
  const limit = createLimiter(STAT_CONCURRENCY);
  let gone = [];
  await Promise.all([...run.unmatched].map((id) => limit(async () => {
    const file = pathOf.get(id);
    if (!file) return;
    try {
      await fsp.stat(file);
      if (isNested(file)) gone.push({ id, file }); // now belongs to that project
    } catch (err) {
      if (isAbsent(err)) gone.push({ id, file });
      else { summary.unreachable.push(file); run.issue(file, 'stat', err.message); }
    }
  })));

  if (!confirmMissing) {
    for (const dir of found.emptyDirs) {
      const inside = below(dir);
      const kept = gone.filter((g) => inside(g.file));
      if (kept.length < scanning.EMPTY_FOLDER_MIN_PHOTOS) continue;
      gone = gone.filter((g) => !inside(g.file));
      hold(dir, holdReasons.emptyFolder, kept.length);
    }
    if (gone.length >= scanning.MASS_MISSING_MIN_PHOTOS && gone.length > activeBefore * scanning.MASS_MISSING_RATIO) {
      hold(root, holdReasons.mass, gone.length);
      return;
    }
  }
  if (!gone.length) return;

  // A drive that disconnected during the checks makes every file look absent, so
  // make sure files seen earlier are still there before believing any of it.
  const witnesses = found.files.slice(0, 5);
  const seen = await Promise.all(witnesses.map((f) => fsp.stat(f.path).then(() => true, () => false)));
  const rootOk = await fsp.readdir(root).then(() => true, () => false);
  if (!rootOk || (witnesses.length && !seen.includes(true))) { hold(root, holdReasons.empty, gone.length); return; }

  const mark = db.prepare("UPDATE photos SET status = 'missing' WHERE id = ?");
  db.transaction(() => {
    for (const { id } of gone) mark.run(id);
    setMeta(db, 'rollups_dirty', '1');
  }).immediate();
  summary.missing += gone.length;
}

/* ------------------------------------- Scan ----------------------------------- */

/**
 * Match catalog rows to the files on disk. Fills run.unmatched and run.changed,
 * settles unchanged photos, and returns the files that need work.
 */
function matchCatalog(run, files) {
  const { db, directory, summary } = run;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const inScope = below(directory.path);
  const settled = new Set();
  const repairs = [];
  const revived = [];
  const unmatchedRows = [];
  let active = 0;

  const page = db.prepare(`
    SELECT p.id, p.directory_id, p.file_path, p.file_size, p.mtime, p.status,
      EXISTS (SELECT 1 FROM thumbnail_cache t WHERE t.photo_id = p.id AND t.size_type = 'GRID') AS has_grid
    FROM photos p WHERE p.id > ? ORDER BY p.id LIMIT 5000`);
  const settle = (row, file) => {
    if (row.file_size !== file.size || row.mtime !== file.mtime) { run.changed.add(row.id); return; }
    settled.add(file);
    summary.skipped++;
    if (row.status === 'missing') revived.push(row.id);
    if (!row.has_grid) repairs.push({ ...file, repair: true });
  };
  for (let after = 0; ;) {
    const rows = page.all(after);
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (const row of rows) {
      if (row.directory_id !== directory.id && !inScope(row.file_path)) continue;
      if (row.status === 'active') active++;
      const file = byPath.get(row.file_path);
      if (!file) { unmatchedRows.push(row); continue; }
      byPath.delete(row.file_path);
      settle(row, file);
    }
  }

  // A file or folder renamed only in upper/lower case is still the same file.
  const recased = [];
  if (unmatchedRows.length && byPath.size) {
    const byFold = new Map([...byPath.values()].map((f) => [foldPath(f.path), f]));
    for (const row of unmatchedRows) {
      const key = foldPath(row.file_path);
      const file = byFold.get(key);
      if (!file) { if (row.status === 'active') run.unmatched.add(row.id); continue; }
      byFold.delete(key);
      recased.push({ id: row.id, file });
      settle(row, file);
    }
  } else {
    for (const row of unmatchedRows) if (row.status === 'active') run.unmatched.add(row.id);
  }

  if (revived.length || recased.length) {
    const revive = db.prepare("UPDATE photos SET status = 'active' WHERE id = ?");
    const recase = db.prepare('UPDATE photos SET file_path = ?, file_name = ?, folder_name = ? WHERE id = ?');
    db.transaction(() => {
      for (const id of revived) revive.run(id);
      for (const { id, file } of recased) {
        recase.run(file.path, path.basename(file.path), path.basename(path.dirname(file.path)), id);
      }
      setMeta(db, 'rollups_dirty', '1');
      setMeta(db, 'folder_tags_dirty', '1');
    }).immediate();
    for (const id of [...revived, ...recased.map((x) => x.id)]) addRetag(run, id);
  }
  // Repairs last: new photos are what the user is waiting for.
  return { items: [...files.filter((f) => !settled.has(f)), ...repairs], active };
}

/** Shared ending: derived data, cache size, status and the summary. */
async function finishRun(run, status) {
  const { db, summary, directory } = run;
  summary.cancelled = run.cancelled();
  summary.missing += run.displaced.size;
  summary.unreachable = [...new Set(summary.unreachable)];
  if (getMeta(db, 'rollups_dirty') || getMeta(db, 'folder_tags_dirty')) {
    run.emit({ phase: 'rollups', message: 'Updating timeline summaries...' });
    rebuildDerivedIfNeeded(run.retag);
  }
  thumbnails.enforceLruEviction();
  await thumbnails.cleanStaleFiles();
  if (status === 'complete' && !summary.cancelled) {
    db.prepare("UPDATE directories SET status = 'idle', last_scanned_at = ? WHERE id = ?")
      .run(new Date().toISOString(), directory.id);
  } else {
    db.prepare("UPDATE directories SET status = 'idle' WHERE id = ?").run(directory.id);
  }
}

/** Run `body`, always leaving the directory status and derived data in order. */
async function withRun(dirPath, opts, body) {
  const run = createRun(getOrCreateDirectory(dirPath), opts);
  run.db.prepare("UPDATE directories SET status = 'scanning' WHERE id = ?").run(run.directory.id);
  try {
    await body(run);
    await finishRun(run, run.fatal || run.lostRoot ? 'stopped' : 'complete');
    if (run.fatal) throw run.fatal;
  } catch (cause) {
    const err = run.fatal || (thumbnails.isDiskFull(cause) ? diskFullError(cause) : cause);
    err.summary = run.summary; // what was committed before it stopped
    // Best effort: if the connection itself is the problem this fails too, and
    // must not hide the original error.
    try { run.db.prepare("UPDATE directories SET status = 'error' WHERE id = ?").run(run.directory.id); } catch (_) { /* ignore */ }
    throw err;
  }
  return run.summary;
}

/**
 * Bring the catalog in line with a folder. Resolves with the summary described in
 * Docs/improvement/CONTRACT.md, plus:
 *   heldBack  photos that were not found but kept, because too much was absent at once
 *   repaired  unchanged photos whose missing grid thumbnail was made
 * An aborted `signal` resolves with cancelled: true. `confirmMissing` accepts that
 * the held-back photos really were deleted.
 */
function scanDirectory(dirPath, { onProgress, signal, confirmMissing = false } = {}) {
  let total = 0;
  let directoryId = null;
  return withRun(dirPath, { onProgress, signal }, async (run) => {
    const { summary, progress } = run;
    directoryId = run.directory.id;
    const discovering = (found) => ({ phase: 'discovery', found, message: 'Looking for photos...' });
    progress(discovering(0), true);
    const found = await discoverTree(run.directory.path, {
      signal, onFound: (n) => progress(discovering(n)),
    });
    if (run.cancelled()) return; // an incomplete listing says nothing about what is gone
    total = found.files.length;
    progress(discovering(total), true);
    summary.ignored = found.ignored;
    summary.unreachable.push(...found.unreachable);
    for (const e of found.errors) run.issue(e.path, e.stage, e.reason);
    await removePartialCopies(found.partials);

    const { items, active } = matchCatalog(run, found.files);
    excludeUnseen(run, [...found.unreachable, ...found.links]);
    const unchanged = summary.skipped;
    const report = (processed, last) => progress(
      { phase: 'ingest', processed, total: items.length, unchanged, added: summary.added }, last);
    if (items.length) report(0, true);
    await processItems(run, items, readFromDisk, report);
    if (run.lostRoot) summary.unreachable.push(run.directory.path);
    if (!run.cancelled() && !run.fatal && !run.lostRoot) await markMissing(run, found, active, confirmMissing);
  }).then((summary) => ({ ...summary, directoryId, total }));
}

/**
 * Index files the caller already knows about (an import), without walking the
 * library or judging what is missing. `prepare(item)` puts the file in place and
 * returns { file, buffer, hash }, or null to skip it.
 */
function ingestFiles(dirPath, items, { onProgress, signal, prepare = readFromDisk, setup, onItem } = {}) {
  return withRun(dirPath, { onProgress, signal }, async (run) => {
    if (setup) setup(run);
    await processItems(run, items, prepare, onItem);
  });
}

/* ------------------------------- Project open hooks ---------------------------- */

/**
 * A directory left 'scanning' by a crashed or killed process. Called on project
 * open, when no scan of this catalog can be running (the server refuses to
 * switch projects mid-job), so any 'scanning' row is stale.
 */
function resetStaleScanStatus(db = getDb()) {
  return db.prepare("UPDATE directories SET status = 'idle' WHERE status = 'scanning'").run().changes;
}

/**
 * Give undated photos indexed by older builds (which dropped them from every
 * view) a fallback date from their file name or stored mtime, and fill in local
 * dates an older build left out. No file access, so it runs on every open.
 * Returns how many rows were dated.
 */
function backfillMissingDates(db = getDb()) {
  // An unset camera clock (0000:00:00) used to be stored as 1899. The local date
  // decides, so a scan dated 1 January 1900 stays even where UTC was still in 1899.
  db.prepare(
    `UPDATE photos SET date_taken = NULL, date_local = NULL
     WHERE date_taken < '1900' AND COALESCE(date_local, date_taken) < '1900' AND dated = 0`
  ).run();
  const local = db.prepare(
    `UPDATE photos SET date_local = ${DATE_LOCAL_SQL} WHERE date_local IS NULL AND date_taken IS NOT NULL`
  ).run().changes;
  const rows = db.prepare(
    "SELECT id, file_name, mtime FROM photos WHERE date_taken IS NULL AND status = 'active'"
  ).all();
  const update = db.prepare(
    `UPDATE photos SET date_taken = @date_taken, tz_offset = @tz_offset, date_source = @date_source,
       date_local = @date_local, tz_source = @tz_source WHERE id = @id`
  );
  let dated = 0;
  db.transaction(() => {
    for (const r of rows) {
      const date = fallbackDate(r.file_name, r.mtime);
      if (date) { update.run({ date_local: null, tz_source: null, ...date, id: r.id }); dated++; }
    }
    if (dated || local) setMeta(db, 'rollups_dirty', '1');
  })();
  return dated;
}

/**
 * Rebuild timeline rollups and folder tags if a committed change made them stale.
 * The flags live in the catalog, so work cut short by a crash is caught up on the
 * next open. A failure here leaves the flag set and never blocks the caller.
 * @param {number[]|null} [photoIds] the only photos whose folder tags can be stale, if known
 */
function rebuildDerivedIfNeeded(photoIds = null) {
  const db = getDb();
  const steps = [['folder_tags_dirty', () => keywords.regenerateFolderTags(photoIds ? { photoIds } : {})], ['rollups_dirty', rollups.rebuildAll]];
  for (const [flag, rebuild] of steps) {
    if (!getMeta(db, flag)) continue;
    try {
      rebuild();
      setMeta(db, flag, null);
    } catch (err) {
      console.warn(`[scanner] ${flag}: ${err.message}`);
    }
  }
}

module.exports = {
  scanDirectory, ingestFiles, discover, discoverTree, getOrCreateDirectory,
  backfillMissingDates, resetStaleScanStatus, rebuildDerivedIfNeeded, createLimiter,
};
