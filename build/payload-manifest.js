'use strict';

/*
 * Lists what an installer ships, so the uninstaller can remove exactly that and
 * nothing else. The list is embedded in the uninstaller and also written next to
 * the app, where the next version's installer uses it to clear out stale files.
 *
 * Format: UTF-16LE with BOM and CRLF (NSIS reads it with FileReadUTF16LE).
 *   line 1   SGT-INSTALL-MANIFEST-1|<app name>
 *   F path   a file, relative to the install folder
 *   D path   a folder, removed only if empty; deepest folders come first
 */

const fs = require('fs');
const path = require('path');

const MANIFEST_ID = 'SGT-INSTALL-MANIFEST-1';
const MAX_PATH_CHARS = 900; // NSIS strings hold 1024 characters

// Must stay in step with PathIsSafe in installer.nsi, which skips unsafe lines:
// a file rejected there would be installed but never removed.
function isSafeRelativePath(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= MAX_PATH_CHARS &&
    !p.startsWith('\\') && !p.includes('..') && !/[:*?/\r\n]/.test(p);
}

function manifestText(files, appName) {
  const dirs = new Set();
  const rel = files.map((f) => f.split('/').join('\\'));
  for (const f of rel) {
    if (!isSafeRelativePath(f)) throw new Error('Cannot ship a file with this path: ' + f);
    for (let d = path.win32.dirname(f); d !== '.'; d = path.win32.dirname(d)) dirs.add(d);
  }
  const depth = (d) => d.split('\\').length;
  const lines = [
    `${MANIFEST_ID}|${appName}`,
    ...rel.map((f) => 'F ' + f),
    ...[...dirs].sort((a, b) => depth(b) - depth(a) || (a < b ? -1 : 1)).map((d) => 'D ' + d),
  ];
  return lines.join('\r\n') + '\r\n';
}

function writeManifest(dest, files, appName) {
  fs.writeFileSync(dest, '\ufeff' + manifestText(files, appName), 'utf16le');
}

/** Every file under `root`, with the total size. Links are refused: NSIS would follow them. */
function listPayload(root) {
  const files = [];
  let bytes = 0;
  (function walk(dir, prefix) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs, rel + '/');
      else if (e.isFile()) { files.push(rel); bytes += fs.statSync(abs).size; }
      else throw new Error('Cannot ship a link or special file: ' + abs);
    }
  })(root, '');
  return { files, sizeKb: Math.ceil(bytes / 1024) };
}

function readFileList(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
}

module.exports = { MANIFEST_ID, isSafeRelativePath, manifestText, writeManifest, listPayload, readFileList };
