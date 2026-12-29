'use strict';

/* Finds the suggestions of a large library away from the server's thread; see curation.js. */

const { parentPort, workerData } = require('worker_threads');
const Database = require('better-sqlite3');
const { compute } = require('./curation');

const db = new Database(workerData.file, { readonly: true });
try { parentPort.postMessage(compute(db)); } finally { db.close(); }
