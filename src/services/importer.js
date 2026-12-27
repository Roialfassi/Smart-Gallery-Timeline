'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const runtimePaths = require('../runtime-paths');
const { getDb, getMeta, setMeta } = require('../db/database');
const { foldPath, isInside } = require('../db/paths');
const { discoverTree, scanDirectory, ingestFiles, createLimiter } = require('./scanner');
const { hashBuffer, streamSha256 } = require('./hashing');

/**
 * Import = COPY image files into the active project's base folder and index them.
 * This keeps each project self-contained / portable. Every source file is read
 * once: the same bytes are hashed, checked against the library, written to their
 * new place and indexed. Files are committed in batches as they arrive, so an
 * interrupted import keeps what it has done, and running it again skips it.
 */

const IMAGE_EXT = new Set(config.formats.ALL_IMAGES);
const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g; // Windows-illegal filename characters
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

// Room for the grid thumbnails and catalog rows, plus slack so the disk is never filled to the brim.
const OVERHEAD_PER_PHOTO = 60 * 1024;
const MARGIN_MIN_BYTES = 20 * 1024 * 1024;
const MARGIN_MAX_BYTES = 200 * 1024 * 1024;

/** File operations tests replace to simulate a full disk. */
const io = { statfs: (p) => fsp.statfs(p), writeFile: writeSynced, copyFile: fsp.copyFile };

const isImageFile = (file) => IMAGE_EXT.has(path.extname(file).toLowerCase());
const asList = (v) => (Array.isArray(v) ? v : [v]).filter((p) => typeof p === 'string' && p.trim());

function coded(errorCode, message, details) {
  const e = new Error(message);
  e.errorCode = errorCode;
  e.details = details || {};
  return e;
}

function activeBaseDir() {
  const a = runtimePaths.getActive();
  if (!a) throw coded('NO_ACTIVE_PROJECT', 'No active project. Open or create a project before importing.');
  return a.baseDir;
}

function safeFolderName(name, fallback) {
  const clean = String(name || '').replace(ILLEGAL, '_').trim()
    .replace(/^\.+/, '') // dot folders are never scanned
    .replace(/[. ]+$/, ''); // Windows drops these silently
  if (!clean) return fallback;
  return RESERVED.test(clean) || clean.toLowerCase() === 'node_modules' ? `_${clean}` : clean;
}

function datedFolderName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `Imported ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A subfolder of base that doesn't exist yet and isn't promised to another source. */
function uniqueSubdir(baseDir, name, taken = new Set()) {
  let candidate = path.join(baseDir, name);
  for (let n = 1; fs.existsSync(candidate) || taken.has(foldPath(candidate)); n++) {
    candidate = path.join(baseDir, `${name} (${n})`);
  }
  taken.add(foldPath(candidate));
  return candidate;
}

/** Real location of a path (through links, junctions and substituted drives), if it can be resolved. */
function realPath(p) {
  try { return fs.realpathSync.native(p); } catch (_) { return p; }
}

const isInProject = (baseDir, realBase, p) => isInside(baseDir, p) || isInside(realBase, realPath(p));

/* ----------------------------------- Survey ------------------------------------ */

/**
 * Work out what an import would involve: which files, going where. Paths that
 * can't be read are reported rather than dropped.
 */
async function survey({ sources, files, signal }) {
  const baseDir = activeBaseDir();
  const realBase = realPath(baseDir);
  const out = { items: [], ignored: {}, unreachable: [], issues: [], inProject: [] };
  const problem = (p, stage, reason) => out.issues.push({ path: p, stage, reason });
  const taken = new Set();

  for (const src of asList(sources)) {
    if (signal && signal.aborted) break;
    const abs = path.resolve(src);
    if (isInProject(baseDir, realBase, abs)) { out.inProject.push(abs); continue; }
    const st = await fsp.stat(abs).catch((err) => { problem(abs, 'folder', err.message); return null; });
    if (!st) { out.unreachable.push(abs); continue; }
    if (!st.isDirectory()) { problem(abs, 'folder', 'This is not a folder.'); continue; }
    const found = await discoverTree(abs, { signal });
    out.unreachable.push(...found.unreachable);
    for (const e of found.errors) problem(e.path, e.stage, e.reason);
    for (const [ext, n] of Object.entries(found.ignored)) out.ignored[ext] = (out.ignored[ext] || 0) + n;
    if (!found.files.length) continue;
    const destRoot = uniqueSubdir(baseDir, safeFolderName(path.basename(abs), datedFolderName()), taken);
    for (const f of found.files) out.items.push({ ...f, dest: path.join(destRoot, path.relative(abs, f.path)) });
  }

  const limit = createLimiter(16);
  const single = await Promise.all(asList(files).map((f) => limit(async () => {
    const abs = path.resolve(f);
    if (!isImageFile(abs)) {
      const ext = path.extname(abs).toLowerCase() || '(none)';
      out.ignored[ext] = (out.ignored[ext] || 0) + 1;
      return null;
    }
    if (isInProject(baseDir, realBase, abs)) { out.inProject.push(abs); return null; }
    try {
      const st = await fsp.stat(abs);
      if (!st.isFile()) throw new Error('This is not a file.');
      return { path: abs, size: st.size, mtime: Math.floor(st.mtimeMs) };
    } catch (err) {
      out.unreachable.push(abs);
      problem(abs, 'read', err.message);
      return null;
    }
  })));
  out.items.push(...single.filter(Boolean));
  return out;
}

/**
 * Space an import needs compared to what is free. Files with the name and size of
 * a photo already in the library are most likely duplicates that won't be copied,
 * so importing a mostly known memory card isn't refused for its full size.
 */
async function measureSpace(items, allowDuplicates) {
  const db = getDb();
  const known = db.prepare(
    "SELECT 1 FROM photos WHERE file_name = ? AND file_size = ? AND status = 'active' LIMIT 1");
  // Without an index on the name, one pass over the library beats a lookup per file.
  const names = new Set();
  if (!allowDuplicates && items.length > 20) {
    for (const r of db.prepare("SELECT file_name, file_size FROM photos WHERE status = 'active'").iterate()) {
      names.add(`${r.file_size}/${r.file_name}`);
    }
  }
  const isKnown = (f) => !allowDuplicates && (items.length > 20
    ? names.has(`${f.size}/${path.basename(f.path)}`)
    : !!known.get(path.basename(f.path), f.size));

  let bytes = 0;
  let newBytes = 0;
  let likelyDuplicates = 0;
  for (const f of items) {
    bytes += f.size;
    if (isKnown(f)) likelyDuplicates++;
    else newBytes += f.size + OVERHEAD_PER_PHOTO;
  }
  let freeBytes = null;
  try {
    const fsInfo = await io.statfs(activeBaseDir());
    freeBytes = Number(fsInfo.bavail) * Number(fsInfo.bsize);
  } catch (_) { /* unknown: the copy itself will notice a full disk */ }
  const margin = Math.min(MARGIN_MAX_BYTES, Math.max(MARGIN_MIN_BYTES, newBytes / 10));
  const neededBytes = newBytes ? Math.ceil(newBytes + margin) : 0;
  return {
    bytes, neededBytes, likelyDuplicates, freeBytes, enough: freeBytes == null || freeBytes >= neededBytes,
  };
}

/**
 * What importing these folders and/or files would involve. `unsupported` counts
 * files that are not importable images; `ignored` breaks them down by extension.
 */
async function estimate({ sources = [], files = [], allowDuplicates = false, signal } = {}) {
  const plan = await survey({ sources, files, signal });
  return {
    photos: plan.items.length,
    ...(await measureSpace(plan.items, allowDuplicates)),
    unsupported: Object.values(plan.ignored).reduce((a, b) => a + b, 0),
    ignored: plan.ignored,
    unreachable: plan.unreachable,
    alreadyInProject: plan.inProject,
  };
}

/* ------------------------------------ Copy ------------------------------------- */

/** Write and flush to the device: the source may be erased as soon as we report success. */
async function writeSynced(file, data) {
  const handle = await fsp.open(file, 'wx');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally { await handle.close(); }
}

async function syncFile(file) {
  const handle = await fsp.open(file, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

/** First free name for `dest`, reserved so that parallel copies can't pick the same one. */
function reserveName(dest, reserved) {
  const { dir, name, ext } = path.parse(dest);
  let candidate = dest;
  for (let n = 1; reserved.has(foldPath(candidate)) || fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${name} (${n})${ext}`);
  }
  reserved.add(foldPath(candidate));
  return candidate;
}

/**
 * Copy under a temporary name, then rename: an incomplete copy never carries a
 * photo's name. The modified time is kept because it is the capture date of last
 * resort. Returns the new file as the scanner would describe it.
 */
async function copyInto(item, buffer, reserved) {
  await fsp.mkdir(path.dirname(item.dest), { recursive: true });
  const dest = reserveName(item.dest, reserved);
  const partial = `${dest}.sgt-${crypto.randomBytes(4).toString('hex')}.part`;
  try {
    if (buffer) await io.writeFile(partial, buffer);
    else {
      await io.copyFile(item.path, partial, fs.constants.COPYFILE_EXCL);
      await fsp.chmod(partial, 0o666).catch(() => {}); // a read-only source can't be flushed
      await syncFile(partial);
    }
    const mtime = new Date(item.mtime);
    await fsp.utimes(partial, mtime, mtime).catch(() => {});
    await fsp.rename(partial, dest);
  } catch (err) {
    await fsp.unlink(partial).catch(() => {});
    throw err;
  } finally {
    reserved.delete(foldPath(dest));
  }
  const st = await fsp.stat(dest);
  return { path: dest, size: st.size, mtime: Math.floor(st.mtimeMs) };
}

/** True if the library has this content and the file is really there. */
async function isInLibrary(db, hash) {
  const paths = db.prepare("SELECT file_path FROM photos WHERE content_hash = ? AND status = 'active'").pluck().all(hash);
  for (const p of paths) {
    if (await fsp.stat(p).then((st) => st.isFile(), () => false)) return true;
  }
  return false;
}

/**
 * The scanner's `prepare` step for imports: read, hash, skip known photos, copy.
 * `counts` is updated as it goes.
 */
function createCopier(run, { items, allowDuplicates, counts }) {
  const { db } = run;
  const reserved = new Set();
  const copying = new Map(); // hash -> promise of whether that copy succeeded
  const report = (last) => run.progress(
    { phase: 'copy', copied: counts.copied, attempted: counts.attempted, total: items.length }, last);
  report(true);
  run.afterCommit = () => copying.clear(); // from here on the catalog knows them

  const attempt = async (item) => {
    let source;
    try {
      source = item.size > config.scanning.SCAN_MAX_BUFFERED_FILE_BYTES
        ? { hash: await streamSha256(item.path), buffer: null }
        : await hashBuffer(item.path, path.extname(item.path).slice(1).toLowerCase(), await fsp.readFile(item.path));
    } catch (err) {
      counts.copyFailed++;
      throw Object.assign(err, { stage: 'copy' });
    }
    const { hash, buffer } = source;
    let settle = () => {};
    if (!allowDuplicates) {
      // The same photo twice in one import: wait for the first, take over if it fails.
      while (copying.has(hash)) {
        if (await copying.get(hash)) { counts.skippedDuplicate++; return null; }
      }
      copying.set(hash, new Promise((resolve) => {
        settle = (ok) => { if (!ok) copying.delete(hash); resolve(ok); };
      }));
    }
    try {
      if (!allowDuplicates && await isInLibrary(db, hash)) {
        settle(true);
        counts.skippedDuplicate++;
        return null;
      }
      const file = await copyInto(item, buffer, reserved);
      settle(true);
      counts.copied++;
      return { file, buffer, hash };
    } catch (err) {
      settle(false);
      counts.copyFailed++;
      throw Object.assign(err, { stage: 'copy' });
    }
  };

  return async (item) => {
    try {
      return await attempt(item);
    } finally {
      counts.attempted++;
      report(counts.attempted === items.length);
    }
  };
}

/* ----------------------------------- Import ------------------------------------ */

async function runImport(plan, { onProgress, signal, allowDuplicates }) {
  const baseDir = activeBaseDir();
  const { items } = plan;
  const counts = { copied: 0, attempted: 0, skippedDuplicate: 0, copyFailed: 0 };
  const space = await measureSpace(items, allowDuplicates);
  if (!space.enough) {
    throw coded('DISK_FULL', 'There is not enough free space on the project drive for these photos. Nothing was copied.', space);
  }

  // An import that was cut off may have copied photos it never got to index. Index
  // them first, or they would not be recognised and be copied again.
  if (getMeta(getDb(), 'import_unfinished')) {
    const caughtUp = await scanDirectory(baseDir, { onProgress, signal });
    if (!caughtUp.cancelled) setMeta(getDb(), 'import_unfinished', null);
  }

  let copy;
  const withCounts = (summary) => ({
    ...summary, copied: counts.copied, skippedDuplicate: counts.skippedDuplicate, copyFailed: counts.copyFailed,
  });
  try {
    const summary = await ingestFiles(baseDir, items, {
      onProgress,
      signal,
      setup(run) {
        setMeta(run.db, 'import_unfinished', '1');
        copy = createCopier(run, { items, allowDuplicates, counts });
        run.summary.ignored = plan.ignored;
        run.summary.unreachable.push(...plan.unreachable);
        for (const i of plan.issues) run.issue(i.path, i.stage, i.reason);
      },
      prepare: (item) => copy(item),
    });
    setMeta(getDb(), 'import_unfinished', null);
    return withCounts(summary);
  } catch (err) {
    if (err.summary) {
      err.summary = withCounts(err.summary);
      err.details = { ...err.details, summary: err.summary };
    }
    if (err.errorCode === 'DISK_FULL') {
      err.message = `The disk filled up. ${counts.copied} of ${items.length} photos were imported and kept.`;
    }
    throw err;
  }
}

function refuseEmpty(plan, message) {
  if (plan.items.length) return;
  if (plan.inProject.length) {
    throw coded('VALIDATION_ERROR', 'These photos are already in this project. Use Refresh to pick up changes.',
      { paths: plan.inProject });
  }
  const details = { unreachable: plan.unreachable, ignored: plan.ignored };
  if (plan.unreachable.length) {
    throw coded('PATH_NOT_FOUND', 'The selected photos could not be found or read.', details);
  }
  throw coded('PATH_NOT_FOUND', message, details);
}

/**
 * Copy whole folders into the project. Each source folder becomes its own
 * subfolder under the base dir, preserving the source's internal structure.
 * Resolves with the scan summary plus { copied, skippedDuplicate, copyFailed }.
 */
async function importFolders({ sources = [], onProgress, signal, allowDuplicates = false } = {}) {
  if (onProgress) onProgress({ phase: 'discovery', found: 0, message: 'Looking for photos...' });
  const plan = await survey({ sources, signal });
  if (plan.inProject.length) {
    throw coded('VALIDATION_ERROR',
      'That folder is already part of this project, so there is nothing to import. Use Refresh to pick up changes.',
      { paths: plan.inProject });
  }
  if (!(signal && signal.aborted)) refuseEmpty(plan, 'No images found in the selected folder(s).');
  return runImport(plan, { onProgress, signal, allowDuplicates });
}

/**
 * Copy individually selected image files into one subfolder: `subdir`, or a folder
 * named after today's date that is shared by all of the day's imports.
 */
async function importFiles({ files = [], subdir, onProgress, signal, allowDuplicates = false } = {}) {
  const baseDir = activeBaseDir();
  const plan = await survey({ files, signal });
  refuseEmpty(plan, 'No valid image files selected.');
  const dated = datedFolderName();
  const name = safeFolderName(subdir, dated);
  const destRoot = name === dated ? path.join(baseDir, dated) : uniqueSubdir(baseDir, name);
  for (const item of plan.items) item.dest = path.join(destRoot, path.basename(item.path));
  for (const p of plan.inProject) plan.issues.push({ path: p, stage: 'copy', reason: 'Already in this project.' });
  return runImport(plan, { onProgress, signal, allowDuplicates });
}

module.exports = { importFolders, importFiles, estimate, _io: io };
