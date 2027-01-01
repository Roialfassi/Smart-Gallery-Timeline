'use strict';

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const Database = require('better-sqlite3');
const database = require('./database');
const runtimePaths = require('../runtime-paths');

/**
 * Copies of the catalog: albums, favorites, tags, names, choices and stories. Photos are
 * not part of them; those are never changed by the app.
 *
 *   gallery-v4-<time>.db       made before an upgrade from version 4
 *   gallery-manual-<time>.db   asked for by the user
 *   gallery-auto-<time>.db     made once a week while the library is in use
 *   gallery-before-<time>.db   what was there when another copy was put back
 */

const NAME = /^gallery-(v\d+|manual|auto|before)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z(?:-\d+)?\.db$/;
const WEEK = 7 * 86400000;
const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });
const folder = (dir) => path.join(dir, 'backups');

/** What a copy holds, in terms a person can compare. Null when it can't be read. */
function contents(file) {
  let conn;
  try {
    conn = new Database(file, { readonly: true, fileMustExist: true });
    const version = conn.pragma('user_version', { simple: true });
    const n = (sql) => { try { return conn.prepare(sql).pluck().get(); } catch (_) { return 0; } }; // not in that version yet
    const text = (key) => { try { return conn.prepare('SELECT value FROM meta WHERE key = ?').pluck().get(key) || null; } catch (_) { return null; } };
    return {
      version, library: text('project_name'), usable: version <= database.latestVersion(),
      photos: n("SELECT COUNT(*) FROM photos WHERE status = 'active'"), favorites: n('SELECT COUNT(*) FROM photos WHERE favorite = 1'),
      albums: n('SELECT COUNT(*) FROM albums'), tags: n("SELECT COUNT(*) FROM photo_tags WHERE source = 'manual'"), stories: n('SELECT COUNT(*) FROM stories'),
    };
  } catch (_) { return null; } finally { if (conn) conn.close(); }
}

/** Every copy of the catalog in `dir`, newest first. */
function list(dir = runtimePaths.getActive().sgDir) {
  let names = [];
  try { names = fs.readdirSync(folder(dir)); } catch (_) { return []; }
  return names.map((name) => {
    const m = NAME.exec(name);
    if (!m) return null;
    const file = path.join(folder(dir), name);
    return { name, kind: m[1].startsWith('v') ? 'upgrade' : m[1], at: `${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}.${m[8]}Z`, bytes: fs.statSync(file).size, ...(contents(file) || { usable: false, damaged: true }) };
  }).filter(Boolean).sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Whether a library was used here before, whatever is left of it. A folder without any of this never held one. */
function established(dir) {
  const some = (name) => { try { return fs.readdirSync(path.join(dir, name)).some((n) => n !== 'tmp'); } catch (_) { return false; } };
  const size = (name) => { try { return fs.statSync(path.join(dir, name)).size; } catch (_) { return 0; } };
  return size('gallery.db') > 0 || size('gallery.db.restoring') > 0 || size('project.json') > 0 || some('backups') || some('thumbnails');
}

/**
 * Catalogs in a folder of the user's choice: a copy of the backups folder, of a library or of its
 * `.smartgallery` folder. Each has `file`, its full path.
 */
function elsewhere(from) {
  const top = path.resolve(String(from || ''));
  if (!from || !fs.existsSync(top)) throw fail('PATH_NOT_FOUND', 'That folder is not available.', 404);
  const found = [];
  for (const dir of [top, path.join(top, '.smartgallery')]) {
    for (const b of list(dir)) found.push({ ...b, file: path.join(folder(dir), b.name) });
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { /* not one of these */ }
    for (const name of names) {
      const m = NAME.exec(name);
      if (!m && name !== 'gallery.db') continue;
      const file = path.join(dir, name);
      const { size, mtime } = fs.statSync(file);
      if (!size) continue;
      const at = m ? `${m[2]}-${m[3]}-${m[4]}T${m[5]}:${m[6]}:${m[7]}.${m[8]}Z` : mtime.toISOString();
      found.push({ name, kind: m ? (m[1].startsWith('v') ? 'upgrade' : m[1]) : 'copy', at, bytes: size, ...(contents(file) || { usable: false, damaged: true }), file });
    }
  }
  return found.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** Copy a catalog from elsewhere to the backups in `dir`. Returns its name there; the source is only read. */
function bring(dir, { file, at }) {
  fs.mkdirSync(folder(dir), { recursive: true });
  const stem = `gallery-manual-${at.replace(/[-:.]/g, '')}`;
  let name = `${stem}.db`;
  for (let n = 1; fs.existsSync(path.join(folder(dir), name)); n++) name = `${stem}-${n}.db`;
  const partial = path.join(folder(dir), `${name}.partial`);
  try {
    const conn = new Database(file, { readonly: true, fileMustExist: true });
    try { conn.prepare('VACUUM INTO ?').run(partial); } finally { conn.close(); } // with what is still in its log
    fs.renameSync(partial, path.join(folder(dir), name));
  } catch (err) {
    try { fs.unlinkSync(partial); } catch (_) { /* may not exist */ }
    throw full(err, 'There is not enough free disk space to bring that backup in. Nothing was changed.') || database.friendlyError(err, file);
  }
  return name;
}

/**
 * Make room for a new catalog in `dir`, for a library whose own is missing or damaged beyond use.
 * Whatever is there is kept with the backups. Refused for a catalog that still works.
 */
function setAside(dir) {
  const file = path.join(dir, 'gallery.db');
  let works = false;
  try {
    const conn = new Database(file, { readonly: true, fileMustExist: true });
    try {
      works = !!conn.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() && conn.pragma('quick_check(1)', { simple: true }) === 'ok';
    } finally { conn.close(); }
  } catch (err) {
    if (fs.existsSync(file) && !/^SQLITE_(CORRUPT|NOTADB)/.test(String(err.code))) throw database.friendlyError(err, file);
  }
  if (works) throw fail('ALREADY_A_PROJECT', 'This library still has a working catalog. Open it instead.', 409);
  const kept = path.join(folder(dir), `gallery-before-${new Date().toISOString().replace(/[-:.]/g, '')}.db`);
  for (const end of ['', '-wal', '-shm']) {
    if (!fs.existsSync(file + end)) continue;
    fs.mkdirSync(folder(dir), { recursive: true });
    if (fs.statSync(file + end).size) fs.renameSync(file + end, kept + end); else fs.unlinkSync(file + end);
  }
}

const full = (err, message) => (database.isDiskFull(err) ? fail('DISK_FULL', message, 507) : null);

/** Copy the open catalog in a thread of its own; a large one takes seconds. */
function make(kind = 'manual') {
  const { sgDir } = runtimePaths.getActive();
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'backup-worker.js'), { workerData: { file: path.join(sgDir, 'gallery.db'), kind } });
    worker.once('message', (m) => (m.error ? reject(full(m, 'There is not enough free disk space for a backup. Free some space and try again.') || database.friendlyError(Object.assign(new Error(m.error), { code: m.code }), sgDir)) : resolve({ name: path.basename(m.file) })));
    worker.once('error', reject);
    worker.once('exit', () => reject(fail('INTERNAL_ERROR', 'The backup stopped before it was finished.', 500))); // no effect after an answer
  });
}

let timer = 0;
/** One copy a week, a while after the library was opened. A failure only means trying again next time. */
function schedule(delay = 60000) {
  clearTimeout(timer);
  const active = runtimePaths.getActive();
  if (!active) return;
  timer = setTimeout(() => {
    if (runtimePaths.getActive() !== active) return;
    const recent = list().find((b) => ['auto', 'manual'].includes(b.kind) && !b.damaged);
    if (recent && Date.now() - Date.parse(recent.at) < WEEK) return;
    if (!database.getDb().prepare('SELECT 1 FROM photos LIMIT 1').get()) return;
    make('auto').catch((e) => console.warn(`[backup] ${e.message}`));
  }, delay);
  timer.unref();
}

/**
 * Put a copy back in place of the catalog in `dir`, which must not be open. The catalog
 * that was there is kept as a copy of its own, so that this can be undone.
 */
function restore(dir, name) {
  if (!NAME.test(String(name))) throw fail('VALIDATION_ERROR', 'Choose one of the backups in the list.');
  const from = path.join(folder(dir), name);
  if (!fs.existsSync(from)) throw fail('PATH_NOT_FOUND', 'That backup no longer exists.', 404);
  const has = contents(from);
  if (!has) throw fail('CATALOG_UNREADABLE', 'That backup can’t be read. Nothing was changed; try another one.', 409);
  if (!has.usable) throw fail('CATALOG_TOO_NEW', 'That backup was made by a newer version of the app. Nothing was changed.', 409);
  const file = path.join(dir, 'gallery.db');
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const kept = path.join(folder(dir), `gallery-before-${stamp}.db`);
  const fresh = `${file}.restoring`;
  try {
    fs.copyFileSync(from, fresh); // the slow part, before anything is touched
    database.syncFile(fresh); // from here on it may be the only catalog in place, see settle()
    if (fs.existsSync(file)) {
      // Fold the write-ahead log into the file first; a damaged catalog is kept as it is.
      try { const conn = new Database(file); try { conn.pragma('wal_checkpoint(TRUNCATE)'); } finally { conn.close(); } } catch (_) { /* keep what is there */ }
      fs.renameSync(file, kept);
    }
    // Also without the catalog they belong to: SQLite would apply them to the one put back.
    for (const end of ['-wal', '-shm']) if (fs.existsSync(file + end)) fs.renameSync(file + end, kept + end);
    fs.renameSync(fresh, file);
  } catch (err) {
    try { fs.unlinkSync(fresh); } catch (_) { /* may be in place already */ }
    if (!fs.existsSync(file) && fs.existsSync(kept)) {
      fs.renameSync(kept, file);
      for (const end of ['-wal', '-shm']) if (fs.existsSync(kept + end)) fs.renameSync(kept + end, file + end);
    }
    throw full(err, 'There is not enough free disk space to put that backup back. Nothing was changed.') || database.friendlyError(err, file);
  }
  return { restored: name, kept: path.basename(kept) };
}

/**
 * Before a library is opened: finish a restore that was cut short, e.g. by a power failure.
 * Between its two renames there is no catalog, and opening would start an empty one without a word.
 * A catalog that disappeared in another way is openCatalog()'s to notice.
 */
function settle(dir) {
  const file = path.join(dir, 'gallery.db');
  const fresh = `${file}.restoring`;
  try {
    // Half a copy, which can be as large as the catalog. One that is being written can't be deleted.
    for (const name of fs.readdirSync(folder(dir))) if (/^gallery-\w+-.*\.db\.partial(-journal)?$/.test(name)) fs.rmSync(path.join(folder(dir), name), { force: true });
  } catch (_) { /* tidy-up only */ }
  const size = () => { try { return fs.statSync(file).size; } catch (_) { return 0; } };
  if (fs.existsSync(fresh)) {
    if (!size() && contents(fresh)) { // written in full before the old catalog was moved away
      const kept = list(dir).find((b) => b.kind === 'before');
      for (const end of ['-wal', '-shm']) {
        // They belong to the old catalog and would be applied to the new one.
        if (fs.existsSync(file + end)) { if (kept) fs.renameSync(file + end, path.join(folder(dir), kept.name + end)); else fs.rmSync(file + end); }
      }
      fs.renameSync(fresh, file);
    } else fs.rmSync(fresh, { force: true }); // nothing had been replaced yet
  }
}

/** Take a restore back, when the library could not be opened with the copy. */
function undo(dir, { kept }) {
  const file = path.join(dir, 'gallery.db');
  const old = path.join(folder(dir), kept);
  if (!fs.existsSync(old)) return;
  for (const end of ['', '-wal', '-shm']) {
    fs.rmSync(file + end, { force: true }); // a copy of a backup that is still there
    if (fs.existsSync(old + end)) fs.renameSync(old + end, file + end);
  }
}

module.exports = { established, elsewhere, bring, setAside, list, make, schedule, restore, settle, undo };
