'use strict';

/* Chooses the photos of a story away from the server's thread, with its own read-only connection; see stories.js. */

const { parentPort, workerData } = require('worker_threads');
const Database = require('better-sqlite3');
const { draft } = require('./stories');

const db = new Database(workerData.file, { readonly: true });
try {
  parentPort.postMessage({ result: draft(Array.from(workerData.ids), workerData.want, db) });
} catch (e) { parentPort.postMessage({ error: e.message, code: e.errorCode }); } finally { db.close(); }
