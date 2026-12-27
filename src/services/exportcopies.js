'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { getDb } = require('../db/database');
const runtimePaths = require('../runtime-paths');
const { isInside } = require('../db/paths');
const { isDiskFull } = require('./thumbnails');

/**
 * Copy chosen originals to another folder. Originals are only read, and nothing
 * already in the destination is ever replaced: a taken name gets a number.
 */

const fail = (errorCode, message, status = 400) => Object.assign(new Error(message), { errorCode, status });

function checkDestination(destination) {
  if (!destination || !path.isAbsolute(String(destination))) throw fail('VALIDATION_ERROR', 'Choose a folder for the copies.');
  const dir = path.resolve(String(destination));
  let st = null;
  try { st = fs.statSync(dir); } catch (_) { /* below */ }
  if (!st || !st.isDirectory()) throw fail('PATH_NOT_FOUND', 'That folder is not available.', 404);
  const { baseDir, cacheDir } = runtimePaths.paths();
  if (isInside(baseDir, dir) || isInside(cacheDir, dir)) {
    throw fail('VALIDATION_ERROR', 'Choose a folder outside this library, or the copies would show up in it as duplicates.');
  }
  return dir;
}

/** Copy to `dir` under the photo's own name, or the next free "name (2).jpg". */
async function copyOne(source, dir) {
  const { name, ext } = path.parse(source);
  for (let n = 1; n < 10000; n++) {
    const dest = path.join(dir, n === 1 ? `${name}${ext}` : `${name} (${n})${ext}`);
    try {
      await fsp.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
      return dest;
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      if (err.code !== 'ENOENT') await fsp.unlink(dest).catch(() => {}); // ours: it did not exist before
      throw err;
    }
  }
  throw new Error('No free file name');
}

/** Resolves with { copied, failed: [{fileName, reason}], cancelled, destination }. */
async function exportCopies({ photoIds, destination, signal, onProgress = () => {} }) {
  const dir = checkDestination(destination);
  const rows = getDb().prepare('SELECT id, file_path, file_name FROM photos WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(photoIds));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const todo = [...new Set(photoIds)].map((id) => byId.get(id)).filter(Boolean);
  if (!todo.length) throw fail('VALIDATION_ERROR', 'Select some photos first.');
  const result = { copied: 0, failed: [], cancelled: false, destination: dir };
  for (const [i, photo] of todo.entries()) {
    if (signal && signal.aborted) { result.cancelled = true; break; }
    try {
      await copyOne(photo.file_path, dir);
      result.copied++;
    } catch (err) {
      if (isDiskFull(err)) throw fail('DISK_FULL', `The disk is full. ${result.copied} of ${todo.length} photos were copied.`);
      result.failed.push({ fileName: photo.file_name, reason: err.code === 'ENOENT' ? 'The original is not available' : err.message });
    }
    onProgress({ phase: 'copying', done: i + 1, total: todo.length });
  }
  return result;
}

module.exports = { exportCopies, checkDestination };
