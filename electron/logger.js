'use strict';

/*
 * Local log file with rotation: main.log, main.1.log (older), main.2.log (oldest).
 * Nothing is ever sent anywhere. Writes are synchronous so the last lines before a
 * crash are kept, and a failed write never breaks the app.
 */

const fs = require('fs');
const path = require('path');
const { format } = require('util');

const MAX_LINE = 8000;

function createLogger(dir, { maxBytes = 1024 * 1024, keep = 3 } = {}) {
  const file = path.join(dir, 'main.log');
  const older = (n) => (n === 0 ? file : path.join(dir, `main.${n}.log`));
  let size = null;

  function write(level, args) {
    try {
      let text = format(...args);
      if (text.length > MAX_LINE) text = text.slice(0, MAX_LINE) + ' …';
      const line = `${new Date().toISOString()} ${level} ${text}\n`;
      const bytes = Buffer.byteLength(line);
      if (size === null) {
        fs.mkdirSync(dir, { recursive: true });
        size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      }
      if (size > 0 && size + bytes > maxBytes) {
        fs.rmSync(older(keep - 1), { force: true });
        for (let n = keep - 2; n >= 0; n--) if (fs.existsSync(older(n))) fs.renameSync(older(n), older(n + 1));
        size = 0;
      }
      fs.appendFileSync(file, line);
      size += bytes;
    } catch (_) { /* logging must never break the app */ }
  }

  const log = {
    dir,
    file,
    info: (...a) => write('INFO', a),
    warn: (...a) => write('WARN', a),
    error: (...a) => write('ERROR', a),
    /** Also record console output, which a packaged app would otherwise lose. */
    captureConsole(target = console) {
      for (const [name, level] of [['log', 'INFO'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
        const original = target[name].bind(target);
        target[name] = (...a) => { write(level, a); original(...a); };
      }
    },
  };
  return log;
}

module.exports = { createLogger };
