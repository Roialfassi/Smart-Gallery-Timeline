'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../config');
const { samePath, isInside } = require('../db/paths');
const { established } = require('../db/backups');

/**
 * Host-filesystem browser backing the in-app folder picker (New / Open project).
 *
 * The app is local-first and bound to loopback, so the renderer cannot see real
 * OS paths on its own. These helpers let the same-machine server enumerate
 * folders (drives, quick-access shortcuts, subdirectories) and create one, so the
 * UI can offer a proper folder explorer instead of a typed-path prompt. Only
 * directories are ever listed — never file contents.
 */

const SG_DIR = '.smartgallery';
// Filesystem-reserved characters by char code: < > : " / \ | ? *  (spaces &
// dashes are allowed in folder names, so they are deliberately not included).
const RESERVED = new Set([60, 62, 58, 34, 47, 92, 124, 63, 42]);

// Drop reserved + control characters from a proposed new-folder name.
function cleanName(name) {
  return String(name || '')
    .split('')
    .filter((ch) => { const cc = ch.charCodeAt(0); return cc >= 32 && !RESERVED.has(cc); })
    .join('')
    .trim();
}

function isProjectDir(dir) {
  try {
    const own = path.join(dir, SG_DIR);
    return fs.existsSync(own) && established(own); // also one whose catalog is lost: opening it says so
  } catch (_) {
    return false;
  }
}

// Existing Windows drive roots (C:\, D:\, …); the filesystem root off Windows.
function drives() {
  if (process.platform !== 'win32') {
    return [{ name: '/', path: path.parse(os.homedir()).root, kind: 'drive' }];
  }
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':' + path.sep;
    try {
      if (fs.existsSync(root)) out.push({ name: String.fromCharCode(c) + ':', path: root, kind: 'drive' });
    } catch (_) { /* not ready (e.g. empty card reader) — skip */ }
  }
  return out;
}

// Standard user folders that actually exist, for one-click access.
function shortcuts() {
  const home = os.homedir();
  return [
    { name: 'Home', path: home },
    { name: 'Desktop', path: path.join(home, 'Desktop') },
    { name: 'Documents', path: path.join(home, 'Documents') },
    { name: 'Pictures', path: path.join(home, 'Pictures') },
    { name: 'Downloads', path: path.join(home, 'Downloads') },
  ].filter((s) => {
    try { return fs.statSync(s.path).isDirectory(); } catch (_) { return false; }
  }).map((s) => ({ ...s, kind: 'shortcut' }));
}

const PLACES_TTL_MS = 30 * 1000;
let placesCache = null; // { at, value }

/** Shortcuts and drives. Checking 26 drive letters can stall on a dead mapping, so not on every click. */
function places() {
  if (!placesCache || Date.now() - placesCache.at > PLACES_TTL_MS) {
    placesCache = { at: Date.now(), value: [...shortcuts(), ...drives()] };
  }
  return placesCache.value;
}

/** Folders of the operating system and installed programs. */
function systemFolders() {
  const { env } = process;
  return process.platform === 'win32'
    ? [env.SystemRoot, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramData, env.APPDATA, env.LOCALAPPDATA,
      path.join(os.homedir(), 'AppData')].filter(Boolean)
    : ['/bin', '/etc', '/lib', '/usr', '/var', '/System', '/Library', '/Applications', path.join(os.homedir(), 'Library')];
}

/**
 * The temp folder lies inside AppData but is fine to use. Windows may name it in short form
 * (C:\Users\RUNNER~1\...) where the folder has its full name, so both are looked at.
 */
function inTemp(abs) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch (_) { return p; } };
  const temp = os.tmpdir();
  return isInside(temp, abs) || isInside(real(temp), real(abs));
}

/**
 * Reasons to think twice before making `dir` a project, as [{ code, message, path? }].
 * Advice only: nothing is refused. Codes: DRIVE_ROOT, HOME_FOLDER, SYSTEM_FOLDER,
 * INSIDE_PROJECT, CONTAINS_PROJECT.
 */
function locationWarnings(dir, childProjects = []) {
  const abs = path.resolve(String(dir));
  const warnings = [];
  const warn = (code, message, extra) => warnings.push({ code, message, ...extra });
  if (path.dirname(abs) === abs) {
    warn('DRIVE_ROOT', 'This is a whole drive. Every image on it, including those of programs, would be added.');
  }
  if (systemFolders().some((s) => isInside(s, abs)) && !inTemp(abs)) {
    warn('SYSTEM_FOLDER', 'This folder belongs to Windows or to installed programs. Choose a folder of your own.');
  } else if (isInside(abs, os.homedir()) && path.dirname(abs) !== abs) {
    warn('HOME_FOLDER', samePath(abs, os.homedir())
      ? 'This is your whole user folder. App icons and browser caches would be added too. Choose a photo folder inside it.'
      : 'This folder contains the user folders of this computer. Choose a photo folder instead.');
  }
  for (let up = path.dirname(abs), last = abs; up !== last; last = up, up = path.dirname(up)) {
    if (!isProjectDir(up)) continue;
    warn('INSIDE_PROJECT', `This folder is inside the library "${path.basename(up) || up}". Its photos would disappear from that library.`, { path: up });
    break;
  }
  if (childProjects.length) {
    warn('CONTAINS_PROJECT', 'This folder contains other libraries. Their photos will not be included.', { path: childProjects[0] });
  }
  return warnings;
}

/**
 * Count the photos a project here would start with. Stops at `limit` photos or
 * after `timeMs`, whichever comes first, so it is safe on any folder.
 * @returns {Promise<{count:number, capped:boolean, timedOut:boolean}>} both false when complete
 */
async function countImages(dir, { limit = 5000, timeMs = 1500, signal } = {}) {
  const images = new Set(config.formats.ALL_IMAGES);
  const result = { count: 0, capped: false, timedOut: false };
  const root = path.resolve(String(dir));
  const deadline = Date.now() + timeMs;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeMs); });
  const queue = [root];
  while (queue.length) {
    if (Date.now() >= deadline || (signal && signal.aborted)) { result.timedOut = true; break; }
    const current = queue.shift(); // nearest folders first
    const entries = await Promise.race([fs.promises.readdir(current, { withFileTypes: true }).catch(() => []), timeout]);
    if (!entries) { result.timedOut = true; break; }
    if (current !== root && entries.some((e) => e.name.toLowerCase() === SG_DIR)) continue;
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules' && !ent.name.startsWith('.')) queue.push(path.join(current, ent.name));
      } else if (ent.isFile() && !ent.name.startsWith('._') && images.has(path.extname(ent.name).toLowerCase())) {
        if (result.count >= limit) { result.capped = true; break; }
        result.count++;
      }
    }
    if (result.capped) break;
  }
  clearTimeout(timer);
  return result;
}

/**
 * List the directories inside `dir`. With no `dir` (the "This PC" root) returns
 * just the places (shortcuts + drives). `places` is always included so the UI
 * can render a stable quick-access sidebar, and `warnings` describes what speaks
 * against making this folder a project (see locationWarnings).
 */
function list(dir) {
  if (!dir || !String(dir).trim()) {
    return { path: null, parent: null, name: 'This PC', isProject: false, places: places(), warnings: [], entries: [] };
  }

  const abs = path.resolve(String(dir).trim());
  const st = fs.statSync(abs); // ENOENT here -> handled by the route as 404
  if (!st.isDirectory()) {
    const e = new Error('Not a folder: ' + abs);
    e.fsCode = 'ENOTDIR';
    throw e;
  }

  let dirents;
  try {
    dirents = fs.readdirSync(abs, { withFileTypes: true });
  } catch (_) {
    const e = new Error('Cannot read this folder (permission denied).');
    e.fsCode = 'EACCES';
    throw e;
  }

  const entries = dirents
    .filter((d) => {
      try { if (!d.isDirectory()) return false; } catch (_) { return false; }
      if (d.name === SG_DIR || d.name.startsWith('.')) return false; // hide catalog + dotfolders
      return true;
    })
    .map((d) => {
      const full = path.join(abs, d.name);
      return { name: d.name, path: full, kind: 'dir', isProject: isProjectDir(full) };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parentPath = path.dirname(abs);
  return {
    path: abs,
    parent: parentPath !== abs ? parentPath : null, // null at a drive root
    name: path.basename(abs) || abs,
    isProject: isProjectDir(abs),
    places: places(),
    warnings: locationWarnings(abs, entries.filter((e) => e.isProject).map((e) => e.path)),
    entries,
  };
}

/** Create `name` inside `parent` and return its absolute path. */
function makeDir(parent, name) {
  if (!parent || !String(parent).trim()) {
    const e = new Error('Pick a location first.'); e.fsCode = 'EINVAL'; throw e;
  }
  const clean = cleanName(name);
  if (!clean) {
    const e = new Error('Enter a valid folder name.'); e.fsCode = 'EINVAL'; throw e;
  }
  const absParent = path.resolve(String(parent).trim());
  if (!fs.existsSync(absParent) || !fs.statSync(absParent).isDirectory()) {
    const e = new Error('That location no longer exists.'); e.fsCode = 'ENOENT'; throw e;
  }
  const target = path.join(absParent, clean);
  fs.mkdirSync(target, { recursive: true });
  return { path: target, name: clean };
}

module.exports = { list, makeDir, isProjectDir, locationWarnings, countImages };
