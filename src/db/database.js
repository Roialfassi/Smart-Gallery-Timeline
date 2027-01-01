'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const runtimePaths = require('../runtime-paths');
const { MIGRATIONS } = require('./migrations');

let db = null;
let dbPath = null;

const latestVersion = () => MIGRATIONS[MIGRATIONS.length - 1].version;

function coded(errorCode, message, cause, details) {
  const e = new Error(message);
  e.errorCode = errorCode;
  e.details = details || {};
  if (cause) e.cause = cause;
  return e;
}

const isDiskFull = (err) => /^(ENOSPC|EDQUOT|SQLITE_FULL)/.test(String((err && err.code) || ''));

/** What the disk or an open catalog refuses to do, in words that say what helps; null for anything else. */
function refusal(err) {
  const code = String((err && err.code) || '');
  const say = (errorCode, status, message) => ({ errorCode, status, message });
  if (isDiskFull(err)) return say('DISK_FULL', 507, 'The disk is full, so this was not saved. Free some space and try again.');
  if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return say('BUSY', 409, 'The library is busy with something else. Try again in a moment.');
  if (/^(SQLITE_READONLY|EROFS|EACCES|EPERM)/.test(code)) return say('PERMISSION_DENIED', 403, 'This was not saved: the folder is read-only, or access was denied.');
  if (/^SQLITE_(IOERR|CANTOPEN)/.test(code)) return say('DRIVE_UNAVAILABLE', 503, 'The library’s drive doesn’t answer. Check that it is connected, then open the library again.');
  if (/^SQLITE_(CORRUPT|NOTADB)/.test(code)) return say('CATALOG_UNREADABLE', 500, 'The catalog is damaged. Your photos are not affected. Close the library and open it again to put a backup back.');
  return null;
}

/** Turn a raw SQLite or filesystem failure into an error the UI can explain. */
function friendlyError(err, file) {
  if (err && err.errorCode) return err;
  const code = String((err && err.code) || '');
  const details = { path: file, code };
  if (isDiskFull(err)) {
    return coded('DISK_FULL', 'There is not enough free disk space to open this library. Free some space and try again.', err, details);
  }
  if (/^(EACCES|EPERM|EROFS|SQLITE_READONLY|SQLITE_CANTOPEN|SQLITE_PERM|SQLITE_AUTH)/.test(code)) {
    return coded('PERMISSION_DENIED',
      "Can't open this library: its folder is read-only or access was denied. Your photos are not affected.", err, details);
  }
  if (/^(EBUSY|SQLITE_BUSY|SQLITE_LOCKED)/.test(code)) {
    return coded('BUSY', 'This library is in use by another program. Close it there and try again.', err, details);
  }
  if (/^(ENOENT|ENOTDIR)/.test(code)) {
    return coded('PATH_NOT_FOUND', 'The library’s folder is no longer available. If it is on an external drive, connect that first.', err, details);
  }
  return coded('CATALOG_UNREADABLE',
    "Can't read this library's catalog. Your photos are not affected. " +
    'Earlier copies may be in the .smartgallery/backups folder.', err, details);
}

const hasTables = (conn) => !!conn.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();

function hasContent(conn) {
  const tables = conn
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  return tables.some(({ name }) =>
    conn.prepare(`SELECT 1 FROM "${name.replace(/"/g, '""')}" LIMIT 1`).get());
}

function syncFile(file) {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const BACKUPS_KEPT = 3;

/** Keep the oldest backup of a kind (for a version: nothing had touched it yet) and the newest ones. */
function pruneBackups(dir, label) {
  const re = new RegExp(`^gallery-${label}-\\d{8}T\\d{9}Z(-\\d+)?\\.db$`);
  const names = fs.readdirSync(dir).filter((n) => re.test(n)).sort();
  for (const name of names.slice(1, Math.max(1, names.length - (BACKUPS_KEPT - 1)))) {
    try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* tidy-up only */ }
  }
}

/**
 * Write a consistent copy of the catalog next to it. VACUUM INTO reads through
 * the open connection, so changes still sitting in the WAL are included. The copy
 * gets its final name only once it is complete and has been checked.
 */
function backupCatalog(conn, file, version, label = `v${version}`) {
  const dir = path.join(path.dirname(file), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of fs.readdirSync(dir)) {
    if (/^gallery-\w+-.*\.db\.partial$/.test(name)) {
      try { fs.unlinkSync(path.join(dir, name)); } catch (_) { /* tidy-up only */ }
    }
  }

  const stem = path.join(dir, `gallery-${label}-${new Date().toISOString().replace(/[-:.]/g, '')}`);
  let target = `${stem}.db`;
  for (let n = 1; fs.existsSync(target); n++) target = `${stem}-${n}.db`;
  const partial = `${target}.partial`;
  try {
    conn.prepare('VACUUM INTO ?').run(partial);
    const copy = new Database(partial, { readonly: true });
    try {
      const ok = copy.pragma('quick_check', { simple: true });
      if (ok !== 'ok' || copy.pragma('user_version', { simple: true }) !== version) {
        throw coded('CATALOG_UNREADABLE', 'The catalog could not be backed up, so it was not upgraded.');
      }
    } finally { copy.close(); }
    syncFile(partial);
    fs.renameSync(partial, target);
  } catch (err) {
    try { fs.unlinkSync(partial); } catch (_) { /* may not exist */ }
    throw err;
  }
  pruneBackups(dir, label);
  return target;
}

/** Bring a catalog up to date. Returns { from, to, backup }. */
function migrate(conn, file) {
  const from = conn.pragma('user_version', { simple: true });
  const pending = MIGRATIONS.filter((m) => m.version > from);
  if (!pending.length) return { from, to: from, backup: null };

  const backup = hasContent(conn) ? backupCatalog(conn, file, from) : null;
  for (const step of pending) {
    conn.transaction(() => {
      // Another process may have upgraded the catalog while we waited for the lock.
      if (conn.pragma('user_version', { simple: true }) >= step.version) return;
      step.up(conn);
      conn.pragma(`user_version = ${step.version}`);
    }).immediate();
  }
  return { from, to: latestVersion(), backup };
}

const missing = (file) => coded('CATALOG_MISSING',
  'The file with the albums, tags and stories of this library is missing. Your photos are not affected.', null, { path: file });

/**
 * Open a catalog file, check its version and migrate it, without touching the
 * currently open one. Returns the connection; the caller owns it.
 *
 * Only `create` may start a new catalog. Otherwise SQLite would answer a missing file
 * with an empty one, and a whole library would seem to have lost everything.
 */
function openCatalog(file, { create = false } = {}) {
  let conn = null;
  try {
    let size = 0;
    try { size = fs.statSync(file).size; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!size && !create) throw missing(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.join(path.dirname(file), 'thumbnails'), { recursive: true });
    conn = new Database(file);

    // Checked before anything is written: a newer catalog must stay untouched.
    const version = conn.pragma('user_version', { simple: true });
    if (version > latestVersion()) {
      throw coded('CATALOG_TOO_NEW',
        'This library was last used with a newer version of Smart Gallery Timeline. Update the app to open it.',
        null, { path: file, catalogVersion: version, supportedVersion: latestVersion() });
    }
    if (!create && version === 0 && !hasTables(conn)) throw missing(file);
    conn.pragma('journal_mode = WAL');
    conn.pragma('foreign_keys = ON');
    conn.pragma('synchronous = NORMAL');
    migrate(conn, file);
    return conn;
  } catch (err) {
    if (conn) { try { conn.close(); } catch (_) { /* already failing */ } }
    throw friendlyError(err, file);
  }
}

/** Make an opened catalog the active one, closing the previous connection. */
function adopt(conn, file) {
  const previous = db;
  db = conn;
  dbPath = file;
  if (previous && previous !== conn) previous.close();
}

/**
 * The active project's catalog, opened on first use. The target file comes from
 * runtime-paths. With no project open there is no catalog at all (full isolation,
 * never a shared bucket), so this throws rather than opening a default one.
 */
function getDb() {
  const p = runtimePaths.paths();
  if (!p.dbFile) {
    throw coded('NO_ACTIVE_PROJECT', 'No library is open. Open one first.');
  }
  if (db && dbPath === p.dbFile) return db;
  adopt(openCatalog(p.dbFile), p.dbFile);
  return db;
}

function closeDb() {
  if (!db) return;
  const conn = db;
  db = null;
  dbPath = null;
  conn.close();
}

const statements = new WeakMap(); // connection -> Map(sql -> statement)

/**
 * A prepared statement, reused per connection. Use it for anything that runs once
 * per photo: each prepare() holds native memory that the garbage collector is slow
 * to notice, which adds up to gigabytes over a large scan.
 */
function statement(conn, sql) {
  let cache = statements.get(conn);
  if (!cache) statements.set(conn, cache = new Map());
  let stmt = cache.get(sql);
  if (!stmt) cache.set(sql, stmt = conn.prepare(sql));
  return stmt;
}

/* ------------------------------------ meta ------------------------------------ */

function getMeta(conn, key) {
  const row = statement(conn, 'SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

/** Store a meta value; null removes it. */
function setMeta(conn, key, value) {
  if (value == null) statement(conn, 'DELETE FROM meta WHERE key = ?').run(key);
  else {
    statement(conn, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }
}

module.exports = {
  isDiskFull,
  refusal,
  getDb, closeDb, openCatalog, backupCatalog, adopt, statement, getMeta, setMeta, friendlyError, syncFile, latestVersion,
};
