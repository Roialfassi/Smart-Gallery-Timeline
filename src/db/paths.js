'use strict';

const path = require('path');

/**
 * Path comparison that matches how the operating system sees paths: Windows and
 * macOS ignore case, and Windows accepts either slash. Paths are always compared
 * segment by segment, so C:\Photos never matches C:\Photos2, and characters that
 * are wildcards in SQL (% and _) have no special meaning.
 */

const IGNORE_CASE = process.platform === 'win32' || process.platform === 'darwin';
const isWindowsPath = (p) => /^[A-Za-z]:([\\/]|$)|^\\\\/.test(p);

function segments(p) {
  const windows = process.platform === 'win32' || isWindowsPath(p);
  return p.split(windows ? /[\\/]+/ : /\/+/).filter((s, i) => s || i === 0);
}

/** Key under which two spellings of the same path are equal. */
function foldPath(p) {
  const joined = segments(p).join('/');
  return IGNORE_CASE || isWindowsPath(p) ? joined.toLowerCase() : joined;
}

const samePath = (a, b) => foldPath(a) === foldPath(b);

/**
 * A function returning the segments of a path below `base` ([] for the base
 * itself), or null when the path is not inside it.
 */
function below(base) {
  const fold = IGNORE_CASE || isWindowsPath(base) ? (s) => s.toLowerCase() : (s) => s;
  const parts = segments(base).map(fold);
  return (p) => {
    const other = segments(p);
    if (other.length < parts.length) return null;
    for (let i = 0; i < parts.length; i++) if (fold(other[i]) !== parts[i]) return null;
    return other.slice(parts.length);
  };
}

/** True when `p` is `base` or anywhere inside it. */
const isInside = (base, p) => below(path.resolve(base))(path.resolve(p)) !== null;

module.exports = { foldPath, samePath, below, isInside };
