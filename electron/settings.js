'use strict';

/* Small JSON settings file in the user's app data folder. Unreadable means defaults. */

const fs = require('fs');
const path = require('path');

const DEFAULTS = { autoCheck: true, lastCheckAt: 0, skippedVersion: null, updateDir: null, window: null, port: 0 };

function createSettings(file, log = console) {
  let values = { ...DEFAULTS };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of Object.keys(DEFAULTS)) if (saved && k in saved) values[k] = saved[k];
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('[settings] using defaults: ' + e.message);
  }
  return {
    get: (key) => values[key],
    all: () => ({ ...values }),
    set(changes) {
      values = { ...values, ...changes };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file + '.tmp', JSON.stringify(values, null, 2));
        fs.renameSync(file + '.tmp', file);
      } catch (e) {
        log.warn('[settings] could not save: ' + e.message);
      }
    },
  };
}

module.exports = { createSettings };
