'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const config = require('../config');
const runtimePaths = require('../runtime-paths');
const database = require('../db/database');
const backups = require('../db/backups');
const lock = require('../db/lock');
const { relocate } = require('../db/relocate');
const { samePath, below } = require('../db/paths');

/**
 * Project lifecycle. A project IS a base folder containing a `.smartgallery/`
 * subfolder (its own SQLite DB + thumbnails + manifest). Opening a project
 * re-points the catalog engine via runtime-paths; the recent-projects registry
 * (the only app-global state) lives in the app cache dir.
 *
 * A LINKED project leaves the photo folder completely alone: its catalog is kept in
 * the app's own data folder (libraries/<name>) and the manifest says where the photos
 * are. It can be opened while that folder is out of reach, and pointed at the folder's
 * new location when a drive comes back under another letter.
 */

const REGISTRY = path.join(config.paths.cacheDir, 'projects.json');
const REGISTRY_MAX = 20;
const MANIFEST_VERSION = 1;

function sgDir(baseDir) {
  return path.join(path.resolve(baseDir), '.smartgallery');
}
function manifestPath(baseDir) {
  return path.join(sgDir(baseDir), 'project.json');
}
function dbPathFor(baseDir) {
  return path.join(sgDir(baseDir), 'gallery.db');
}

const LINKED_ROOT = path.join(config.paths.cacheDir, 'libraries');

/** True if the folder already holds a Smart Gallery project. */
function isProject(baseDir) {
  if (!baseDir) return false;
  return fs.existsSync(manifestPath(baseDir)) || backups.established(sgDir(baseDir));
}

function readManifest(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (_) {
    return null;
  }
}

/** The photo folder a catalog says it belongs to, for when its manifest is lost. */
function photosOf(dir) {
  for (const file of [path.join(dir, 'gallery.db'), ...backups.list(dir).filter((b) => b.usable).map((b) => path.join(dir, 'backups', b.name))]) {
    let conn;
    try {
      conn = new Database(file, { readonly: true, fileMustExist: true });
      const base = database.getMeta(conn, 'base_dir');
      if (base) return base;
    } catch (_) { /* try the next */ } finally { if (conn) conn.close(); }
  }
  return null;
}

/** Catalog folder of the linked project for this photo folder, or null. */
function findLinked(baseDir) {
  if (!baseDir) return null;
  let names = [];
  try { names = fs.readdirSync(LINKED_ROOT); } catch (_) { return null; }
  for (const name of names) {
    const dir = path.join(LINKED_ROOT, name);
    const manifest = readManifest(dir);
    const photos = manifest && typeof manifest.photosDir === 'string' ? manifest.photosDir : photosOf(dir);
    if (photos && samePath(photos, path.resolve(baseDir))) return dir;
  }
  return null;
}

/** Replace a JSON file in one step, so a crash never leaves half of it behind. */
function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flush: true });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* may not exist */ }
    throw err;
  }
}

function coded(errorCode, message, details) {
  const e = new Error(message);
  e.errorCode = errorCode;
  e.details = details || {};
  return e;
}

/**
 * Make sure the manifest exists and carries the project's stable id. The id and
 * name are mirrored in the catalog, so a lost or damaged manifest can be rebuilt.
 */
function ensureManifest(conn, baseDir, name, dir, linked) {
  const manifest = readManifest(dir);
  const id = (manifest && typeof manifest.id === 'string' && manifest.id) ||
    database.getMeta(conn, 'project_id') || crypto.randomUUID();
  const finalName = name || (manifest && manifest.name) ||
    database.getMeta(conn, 'project_name') || path.basename(baseDir) || 'Untitled library';
  if (!manifest || manifest.id !== id || manifest.name !== finalName || (linked && manifest.photosDir !== baseDir)) {
    writeJson(path.join(dir, 'project.json'), {
      version: MANIFEST_VERSION, createdAt: new Date().toISOString(), ...manifest, id, name: finalName,
      ...(linked ? { photosDir: baseDir } : {}),
    });
  }
  if (database.getMeta(conn, 'project_id') !== id) database.setMeta(conn, 'project_id', id);
  if (database.getMeta(conn, 'project_name') !== finalName) database.setMeta(conn, 'project_name', finalName);
  return { id, name: finalName };
}

/** Look countries up again after the offline map data was updated. Never stops a project from opening. */
function refreshCountries(conn) {
  try {
    const { changed, cleared } = require('./geocode').regeocodeAll(conn);
    if (changed || cleared) database.setMeta(conn, 'rollups_dirty', '1');
  } catch (err) {
    console.warn(`[project] countries could not be refreshed: ${err.message}`);
  }
}

/**
 * Open `baseDir` as the current project. Everything that can fail happens on a
 * separate connection first; the project that was open before stays open and
 * untouched unless all of it succeeds. Without `create`, a missing catalog is an error.
 */
function activate(baseDir, name, linkedDir = null, { create = false } = {}) {
  const abs = path.resolve(baseDir);
  const dir = linkedDir || sgDir(abs);
  const file = path.join(dir, 'gallery.db');
  // Lazy require: scanner pulls in sharp/exifr, which project bookkeeping
  // shouldn't load just to be required.
  const scanner = require('./scanner');
  return holding(dir, () => {
    backups.settle(dir);
    const conn = database.openCatalog(file, { create });
    let identity;
    try {
      relocate(conn, abs);
      scanner.resetStaleScanStatus(conn);
      scanner.backfillMissingDates(conn);
      refreshCountries(conn);
      require('./cities').refreshCities(conn);
      identity = ensureManifest(conn, abs, name, dir, !!linkedDir);
    } catch (err) {
      conn.close();
      throw database.friendlyError(err, file);
    }
    closedBy = null;
    database.adopt(conn, file);
    runtimePaths.setActive({ baseDir: abs, sgDir: dir, linked: !!linkedDir, ...identity });
    scanner.rebuildDerivedIfNeeded();
    recordRecent(abs, identity.name, !!linkedDir);
    return getActive();
  });
}

/** Do something with a library that isn't open yet. If it fails, the one that is open is ours again. */
function holding(dir, fn) {
  const previous = runtimePaths.getActive();
  const taken = lock.claim(dir, lostTo);
  try { return fn(); } catch (err) {
    if (taken) {
      lock.release(dir);
      if (previous) try { lock.claim(previous.sgDir, lostTo); } catch (_) { /* somebody was quick */ }
    }
    throw err;
  }
}

/** Another computer opened the library while this one slept: writing on would damage the catalog. */
let closedBy = null;
let onLost = () => {};
function lostTo(host) {
  const { name } = runtimePaths.getActive() || {};
  closedBy = `“${name}” was opened on ${host === require('os').hostname() ? 'this computer by another program' : host}, so it was closed here. Your work is saved.`;
  console.warn(`[project] ${closedBy}`);
  onLost();
}

/** The recent list knows a library here, but nothing of it is left. */
function vanished(abs) {
  const entry = loadRegistry().find((e) => samePath(path.resolve(e.baseDir), abs));
  if (!entry || findLinked(abs) || isProject(abs)) return null;
  return entry;
}
const vanishedError = (entry) => coded('CATALOG_MISSING', entry.linked
  ? `The albums, tags and stories of “${entry.name}” are missing from the app’s folder on this computer. Your photos are not affected.`
  : `The .smartgallery folder with the albums, tags and stories of “${entry.name}” is missing. If it is on an external drive, check that the right drive is connected. Your photos are not affected.`, { path: entry.baseDir });

/** Create a brand-new project at `baseDir` (folder may not exist yet). Indexes nothing. */
function createProject({ baseDir, name, again = false } = {}) {
  if (!baseDir || !String(baseDir).trim()) {
    throw coded('VALIDATION_ERROR', 'Choose a folder for the library.');
  }
  const abs = path.resolve(baseDir);
  if (isProject(abs)) {
    throw coded('ALREADY_A_PROJECT',
      'That folder is already a library. Open it instead.', { path: abs });
  }
  const gone = !again && vanished(abs);
  if (gone && fs.existsSync(abs)) throw vanishedError(gone);
  const dir = sgDir(abs);
  const baseExisted = fs.existsSync(abs);
  const dirExisted = fs.existsSync(dir);
  try {
    fs.mkdirSync(dir, { recursive: true });
    return activate(abs, (name && String(name).trim()) || path.basename(abs) || 'Untitled library', null, { create: true });
  } catch (err) {
    // Leave no half-made project behind. Only what this call created is removed.
    try {
      if (!dirExisted) fs.rmSync(dir, { recursive: true, force: true });
      if (!baseExisted) fs.rmdirSync(abs); // refuses unless empty
    } catch (_) { /* tidy-up only */ }
    throw database.friendlyError(err, abs);
  }
}

const folderExists = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; } };

/**
 * Create a project for an existing photo folder without writing anything into it.
 * Indexes nothing, like createProject().
 */
function linkProject({ baseDir, name, again = false, separate = false } = {}) {
  if (!baseDir || !String(baseDir).trim()) throw coded('VALIDATION_ERROR', 'Choose the folder that holds your photos.');
  const abs = path.resolve(baseDir);
  if (!folderExists(abs)) throw coded('PATH_NOT_FOUND', 'Folder does not exist: ' + abs, { path: abs });
  if (isProject(abs) || findLinked(abs)) {
    throw coded('ALREADY_A_PROJECT', 'That folder is already one of your libraries. Open it instead.', { path: abs });
  }
  const gone = !again && vanished(abs);
  if (gone) throw vanishedError(gone);
  const moved = !again && !separate && movedFrom(abs);
  if (moved) {
    throw coded('LIBRARY_MOVED', `These look like the photos of your library “${moved.name}”, which were in ${moved.baseDir}. Open that library with its albums and tags?`, moved);
  }
  const label = (name && String(name).trim()) || path.basename(abs) || 'Photos';
  const slug = label.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'library';
  const dir = path.join(LINKED_ROOT, `${slug}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    return activate(abs, label, dir, { create: true });
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* tidy-up only */ }
    throw database.friendlyError(err, abs);
  }
}

/** Whether some of the photos a catalog knows below `from` are in `to`: same place, same size. */
function holdsPhotosOf(conn, from, to) {
  const relative = below(from);
  const known = conn.prepare('SELECT file_path, file_size FROM photos ORDER BY status, random() LIMIT 200').all();
  const matches = known.some((p) => {
    const rel = relative(p.file_path);
    try { return !!rel && fs.statSync(path.join(to, ...rel)).size === p.file_size; } catch (_) { return false; }
  });
  return { known: known.length, matches };
}

/** The linked library whose photos are in `abs` now and no longer where they were, e.g. under another drive letter. */
function movedFrom(abs) {
  let names = [];
  try { names = fs.readdirSync(LINKED_ROOT); } catch (_) { return null; }
  for (const name of names) {
    const dir = path.join(LINKED_ROOT, name);
    const manifest = readManifest(dir);
    // A network address that doesn't answer would hold everything up, so those are left out.
    if (!manifest || typeof manifest.photosDir !== 'string' || manifest.photosDir.startsWith('\\\\') || folderExists(manifest.photosDir)) continue;
    let conn;
    try {
      conn = new Database(path.join(dir, 'gallery.db'), { readonly: true, fileMustExist: true });
      if (holdsPhotosOf(conn, manifest.photosDir, abs).matches) return { baseDir: manifest.photosDir, name: manifest.name };
    } catch (_) { /* not that one */ } finally { if (conn) conn.close(); }
  }
  return null;
}

/**
 * Point the open linked project at the place its photos are now. Refused unless some
 * of its photos are really there, so that a wrong folder can't replace the library.
 */
function reconnect(baseDir) {
  const active = runtimePaths.getActive();
  if (!active || !active.linked) throw coded('VALIDATION_ERROR', 'Open the library you want to reconnect first.');
  const abs = path.resolve(String(baseDir || ''));
  if (!baseDir || !folderExists(abs)) throw coded('PATH_NOT_FOUND', 'That folder is not available.', { path: abs });
  const other = findLinked(abs);
  if (isProject(abs) || (other && !samePath(other, active.sgDir))) {
    throw coded('ALREADY_A_PROJECT', 'That folder already belongs to another library.', { path: abs });
  }
  const { known, matches } = holdsPhotosOf(database.getDb(), active.baseDir, abs);
  if (known && !matches) {
    throw coded('DIFFERENT_FOLDER', "None of this library's photos are in that folder. Choose the folder that holds the same photos.", { path: abs });
  }
  const previous = active.baseDir;
  const result = activate(abs, null, active.sgDir);
  if (!samePath(previous, abs)) removeRecent(previous);
  return result;
}

/** Whether the open project's photo folder can be read right now. Never hangs on a dead drive. */
async function isConnected({ timeoutMs = 1500 } = {}) {
  const active = runtimePaths.getActive();
  if (!active) return false;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  const answer = await Promise.race([fs.promises.readdir(active.baseDir).then(() => true, () => false), timeout]);
  clearTimeout(timer);
  return answer;
}

/** Open an existing project folder, or the linked project for that folder. */
function openProject(baseDir) {
  if (!baseDir || !String(baseDir).trim()) throw coded('PATH_NOT_FOUND', 'Choose the folder of a library.');
  const abs = path.resolve(baseDir);
  const linked = findLinked(abs);
  if (linked && !isProject(abs)) return activate(abs, null, linked); // opens even while the folder is away
  const gone = vanished(abs);
  if (gone && (gone.linked || fs.existsSync(abs))) throw vanishedError(gone);
  if (!fs.existsSync(abs)) {
    throw coded('PATH_NOT_FOUND', `${abs} is not available. If it is on an external drive, connect that. If the drive has another letter now, choose Open a library and pick the folder there.`, { path: abs });
  }
  if (!isProject(abs)) {
    throw coded('PATH_NOT_FOUND', 'That folder is not a library. Choose Browse a folder to look at the photos in it.', { path: abs });
  }
  return activate(abs, null);
}

/** The folder of the catalog that belongs to a photo folder, whether or not it can be opened. */
function catalogDirOf(baseDir) {
  if (!baseDir || !String(baseDir).trim()) throw coded('PATH_NOT_FOUND', 'Choose the folder of a library.');
  const abs = path.resolve(baseDir);
  const dir = isProject(abs) ? sgDir(abs) : findLinked(abs);
  if (!dir) throw coded('PATH_NOT_FOUND', 'That folder is not one of your libraries.', { path: abs });
  return dir;
}

/** Copies of a library's catalog, or those in the folder `from`. Works for a library that can't be opened, too. */
const backupsOf = (baseDir, from) => {
  if (from) return backups.elsewhere(from);
  const abs = path.resolve(String(baseDir || ''));
  return baseDir && vanished(abs) ? [] : backups.list(catalogDirOf(baseDir));
};

/** Like catalogDirOf(), and makes the folder again for a library of which nothing is left. */
function rebuiltDirOf(baseDir) {
  const gone = baseDir && vanished(path.resolve(baseDir));
  if (!gone) return catalogDirOf(baseDir);
  const abs = path.resolve(gone.baseDir);
  const dir = gone.linked ? path.join(LINKED_ROOT, `library-${crypto.randomBytes(4).toString('hex')}`) : sgDir(abs);
  if (!gone.linked && !fs.existsSync(abs)) throw coded('PATH_NOT_FOUND', `${abs} is not available. Connect its drive first.`, { path: abs });
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'project.json'), { version: MANIFEST_VERSION, createdAt: new Date().toISOString(), id: crypto.randomUUID(), name: gone.name, ...(gone.linked ? { photosDir: abs } : {}) });
  return dir;
}

/**
 * Begin a new catalog for a library whose own is missing or damaged beyond use. Only ever
 * because somebody chose it: albums, tags, favorites, names and stories start from nothing.
 */
function startAgain(baseDir) {
  const dir = rebuiltDirOf(baseDir);
  const abs = path.resolve(baseDir);
  const active = runtimePaths.getActive();
  if (active && samePath(active.sgDir, dir)) throw coded('ALREADY_A_PROJECT', 'This library is open and works.', { path: abs });
  return holding(dir, () => {
    try { backups.setAside(dir); } catch (err) { throw database.friendlyError(err, dir); }
    return activate(abs, null, samePath(dir, sgDir(abs)) ? null : dir, { create: true });
  });
}

/**
 * Put a copy of the catalog back and open the library with it. What was there becomes a copy
 * itself. If the library can't be opened with it, everything is as it was before.
 */
function restore(baseDir, name, from) {
  // Looked up before anything is made or closed.
  const outside = from ? backups.elsewhere(path.dirname(String(from))).find((b) => samePath(b.file, String(from)) && b.usable) : null;
  if (from && !outside) throw coded('PATH_NOT_FOUND', 'That backup can’t be used. Nothing was changed.');
  const dir = rebuiltDirOf(baseDir);
  if (outside) name = backups.bring(dir, outside);
  const active = runtimePaths.getActive();
  const wasOpen = active && samePath(active.sgDir, dir);
  if (wasOpen) closeProject();
  let result = null;
  try {
    return holding(dir, () => {
      result = backups.restore(dir, name);
      const project = openProject(baseDir);
      // Photo numbers may mean other photos now, so no picture kept by the page may be used again.
      database.setMeta(database.getDb(), 'image_revision', String(Date.now()));
      return { project, ...result };
    });
  } catch (err) {
    if (result) backups.undo(dir, result);
    if (wasOpen && !runtimePaths.getActive()) { try { openProject(baseDir); } catch (_) { /* it could not be opened before either */ } }
    throw err;
  }
}

/** Currently open project, or null. */
function getActive() {
  const a = runtimePaths.getActive();
  if (!a) return null;
  return { id: a.id, baseDir: a.baseDir, name: a.name, ...(a.linked ? { linked: true, catalogDir: a.sgDir } : {}) };
}

function closeProject() {
  database.closeDb();
  runtimePaths.clear();
  lock.release();
}

/* ------------------------------- Recent registry ------------------------------ */

function loadRegistry() {
  try {
    const data = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'));
    return Array.isArray(data) ? data.filter((e) => e && typeof e.baseDir === 'string' && e.baseDir) : [];
  } catch (_) {
    return [];
  }
}

function saveRegistry(list) {
  try {
    fs.mkdirSync(path.dirname(REGISTRY), { recursive: true });
    writeJson(REGISTRY, list);
  } catch (_) { /* registry is best-effort */ }
}

function recordRecent(baseDir, name, linked = false) {
  const abs = path.resolve(baseDir);
  const list = loadRegistry().filter((e) => !samePath(path.resolve(e.baseDir), abs));
  list.unshift({ baseDir: abs, name: name || path.basename(abs), lastOpened: new Date().toISOString(), ...(linked ? { linked } : {}) });
  saveRegistry(list.slice(0, REGISTRY_MAX));
}

/** Take a project off the recent list. Nothing on disk is touched. Returns whether it was listed. */
function removeRecent(baseDir) {
  if (!baseDir) return false;
  const abs = path.resolve(baseDir);
  const list = loadRegistry();
  const rest = list.filter((e) => !samePath(path.resolve(e.baseDir), abs));
  if (rest.length === list.length) return false;
  saveRegistry(rest);
  return true;
}

/*
 * Looking at a disconnected drive or network share can hang for many seconds, so
 * availability is only ever checked in the background. A hung check also holds a
 * file system thread, hence one check per drive and few at once: a dead share
 * must not stop thumbnails from loading.
 */
const MAX_PROBES = 2;
const availability = new Map(); // baseDir -> boolean, from the last finished check
const probes = new Map(); // volume root -> { dirs, promise } of the check in progress
const waiting = [];
let probing = 0;
let access = (p) => fs.promises.access(p);

const exists = (p) => access(p).then(() => true, () => false);

/** A linked project's catalog is always at hand, so what matters is its photo folder. */
const isAvailable = async (dir) => (await exists(manifestPath(dir))) || (await exists(dbPathFor(dir))) ||
  (linkedDirs.has(dir) && exists(dir));
const linkedDirs = new Set();

async function probeVolume(root, dirs) {
  if (probing >= MAX_PROBES) await new Promise((resolve) => waiting.push(resolve));
  probing++;
  try {
    const up = await exists(root);
    for (const dir of dirs) {
      availability.set(dir, up && await isAvailable(dir));
    }
  } finally {
    probing--;
    if (waiting.length) waiting.shift()();
  }
}

function startProbes(list) {
  const byRoot = new Map();
  for (const { baseDir, linked } of list) {
    if (linked) linkedDirs.add(baseDir);
    const root = path.parse(path.resolve(baseDir)).root;
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(baseDir);
  }
  // Network shares last: they are the likeliest to hang and hold up the queue.
  const roots = [...byRoot].sort(([a], [b]) => a.startsWith('\\\\') - b.startsWith('\\\\'));
  return roots.map(([root, dirs]) => {
    const running = probes.get(root);
    const todo = running ? dirs.filter((d) => !running.dirs.includes(d)) : dirs;
    if (!todo.length) return running.promise;
    const entry = { dirs: running ? [...running.dirs, ...todo] : todo };
    entry.promise = (running ? running.promise : Promise.resolve())
      .then(() => probeVolume(root, todo))
      .finally(() => { if (probes.get(root) === entry) probes.delete(root); });
    probes.set(root, entry);
    return entry.promise;
  });
}

const describeRecent = (e, available) => ({
  baseDir: e.baseDir, name: e.name || path.basename(e.baseDir), lastOpened: e.lastOpened, available,
  ...(e.linked ? { linked: true } : {}),
});

/**
 * Recent projects, most recent first. Never blocks and never drops an entry:
 * `available` is the result of the last background check, or null before the
 * first one has finished. Prefer listRecentChecked() where a promise is possible.
 */
function listRecent() {
  const list = loadRegistry();
  startProbes(list);
  return list.map((e) => describeRecent(e, availability.has(e.baseDir) ? availability.get(e.baseDir) : null));
}

/** Like listRecent(), but waits up to `timeoutMs` for real answers. No answer counts as unavailable. */
async function listRecentChecked({ timeoutMs = 1000 } = {}) {
  const list = loadRegistry();
  for (const e of list) availability.delete(e.baseDir);
  let timer;
  await Promise.race([
    Promise.all(startProbes(list)),
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  return list.map((e) => describeRecent(e, availability.get(e.baseDir) === true));
}

module.exports = {
  sgDir, manifestPath, isProject,
  startAgain, closedBy: () => closedBy, onLost: (fn) => { onLost = fn; },
  backupsOf, restore, createProject, linkProject, reconnect, isConnected, findLinked, openProject, activate, getActive, closeProject,
  listRecent, listRecentChecked, removeRecent, recordRecent,
  _setAccessForTests: (fn) => { access = fn || ((p) => fs.promises.access(p)); },
};
