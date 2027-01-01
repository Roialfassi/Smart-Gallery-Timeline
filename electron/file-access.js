'use strict';

/*
 * File requests from the window. A page bug must not turn these into a way to read,
 * reveal or run arbitrary files, so sources must be inside an allowed folder, and
 * only photos, videos and audio can be saved elsewhere.
 */

const fs = require('fs');
const path = require('path');

const PHOTO_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'tif', 'tiff', 'cr2', 'cr3', 'nef', 'arw', 'dng', 'raf', 'orf', 'rw2'];
const AUDIO_EXTS = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'];
const SAVABLE = new Set([...PHOTO_EXTS, 'gif', 'tif', 'tiff', 'mp4']);

const extOf = (p) => path.extname(p).slice(1).toLowerCase();

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
}

/**
 * The real path of `target` when it exists inside one of `roots`, else null. The text is
 * checked before touching the disk, because just looking at \\server\share contacts that
 * server; the real path is checked after, because of links.
 */
function resolveInside(roots, target) {
  if (typeof target !== 'string' || target.length > 32000 || target.includes('\0') || !path.isAbsolute(target)) return null;
  const full = path.resolve(target);
  if (process.platform === 'win32' && full.slice(2).includes(':')) return null; // alternate data stream
  for (const root of roots) {
    if (!root || !isInside(path.resolve(root), full)) continue;
    try {
      const real = fs.realpathSync.native(full);
      if (isInside(fs.realpathSync.native(root), real)) return real;
    } catch (_) { /* missing or unreadable */ }
  }
  return null;
}

/** A real photo or video file inside `roots`, else null. */
function savableSource(roots, source) {
  const real = resolveInside(roots, source);
  return real && SAVABLE.has(extOf(real)) && fs.statSync(real).isFile() ? real : null;
}

/** A plain file name that keeps the source's extension. */
function safeFileName(name, source) {
  const ext = path.extname(source);
  let stem = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f]/g, '_');
  if (stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length);
  stem = stem.replace(/^[. ]+|[. ]+$/g, '').slice(0, 150);
  return (stem || path.basename(source, ext)) + ext;
}

/** Copy `source` to where the user chose, without ever leaving a half-written file there. */
async function copyTo(source, chosen) {
  let dest = chosen;
  if (extOf(dest) !== extOf(source)) {
    dest += path.extname(source);
    // The save dialog only asked about replacing the name the user typed.
    if (fs.existsSync(dest)) throw new Error(`${path.basename(dest)} already exists there.`);
  }
  if (fs.existsSync(dest) && fs.realpathSync.native(dest) === fs.realpathSync.native(source)) {
    throw new Error('Choose a different place: this is the original file.');
  }
  const part = `${dest}.${process.pid}.sgt-part`;
  try {
    await fs.promises.copyFile(source, part, fs.constants.COPYFILE_EXCL);
    await fs.promises.rename(part, dest);
  } catch (e) {
    if (e.code !== 'EEXIST') await fs.promises.rm(part, { force: true }).catch(() => {});
    throw e;
  }
  return dest;
}

module.exports = { PHOTO_EXTS, AUDIO_EXTS, resolveInside, savableSource, safeFileName, copyTo };
