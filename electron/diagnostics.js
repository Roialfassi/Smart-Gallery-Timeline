'use strict';

/*
 * Text for Help > Copy Diagnostics. It is meant to be pasted into a public bug
 * report, so it holds versions and component status but no photo or project paths,
 * and the user's home folder is shortened to "~".
 */

const fs = require('fs');
const os = require('os');

// Loading better-sqlite3 is not enough: it opens its native part on first use.
const PROBES = {
  'better-sqlite3': () => { const D = require('better-sqlite3'); new D(':memory:').close(); return 'ok'; },
  sharp: () => { require('sharp'); return 'ok'; },
  'heic-decode': () => { require('heic-decode'); return 'ok'; },
  ffmpeg: () => (fs.existsSync(require('ffmpeg-static')) ? 'ok (bundled)' : 'not bundled'),
};

function hideHome(text, home = os.homedir()) {
  if (!home) return text;
  const pattern = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\\|\//g, '[\\\\/]');
  return text.replace(new RegExp(pattern, 'gi'), '~');
}

function diagnostics({ appVersion, packaged, projectOpen, logFile }, probes = PROBES) {
  const lines = [
    `Smart Gallery Timeline ${appVersion}${packaged ? '' : ' (from source)'}`,
    `Electron ${process.versions.electron || 'none'}, Node ${process.versions.node}, module version ${process.versions.modules}`,
    `${os.type()} ${os.release()} ${process.arch}, ${Math.round(os.totalmem() / 2 ** 30)} GB memory`,
    `Project open: ${projectOpen ? 'yes' : 'no'}`,
    `Log file: ${logFile}`,
  ];
  for (const [name, probe] of Object.entries(probes)) {
    let status;
    try { status = probe(); } catch (e) { status = 'FAILED: ' + String(e.message).split('\n')[0]; }
    lines.push(`${name}: ${status}`);
  }
  return hideHome(lines.join('\n'));
}

module.exports = { diagnostics, hideHome };
