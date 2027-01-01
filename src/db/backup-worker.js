'use strict';

/* Copies a catalog while the app goes on using it; see backups.js. */

const { parentPort, workerData } = require('worker_threads');
const Database = require('better-sqlite3');
const { backupCatalog } = require('./database');

const conn = new Database(workerData.file, { readonly: true });
try {
  parentPort.postMessage({ file: backupCatalog(conn, workerData.file, conn.pragma('user_version', { simple: true }), workerData.kind) });
} catch (e) { parentPort.postMessage({ error: e.message, code: e.code }); } finally { conn.close(); }
