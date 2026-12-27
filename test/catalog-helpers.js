'use strict';

// A server on a private temp folder plus quick ways to fill a catalog without files.
const http = require('node:http');
const path = require('path');
const { before, after } = require('node:test');
const { TMP, photo, newProject } = require('./library-helpers');
const { getDb } = require('../src/db/database');
const { createApp } = require('../src/api/server');

let base;
let server;
let ready; // started by whoever asks first, as hooks in different files have no fixed order
const start = () => (ready = ready || new Promise((resolve) => {
  server = http.createServer(createApp());
  server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); });
}));
before(start);
after(() => { server.closeAllConnections(); server.close(); });

async function api(method, url, body) {
  await start();
  const res = await fetch(base + url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

let n = 0;
/** Insert a photo row; `at` is local time in UTC. Returns its id. */
function add({ at, folder = 'Camera', file, cc = null, city = null, lat = null, lon = null, camera = null, make = null, favorite = 0, status = 'active', added = null }) {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO directories (id, path, status) VALUES (1, ?, 'idle')").run(path.join(TMP, 'x'));
  n++;
  return Number(db.prepare(`INSERT INTO photos (directory_id, file_path, file_name, folder_name, file_size, mtime, content_hash, format,
      date_taken, date_local, country_code, city, latitude, longitude, camera_model, camera_make, favorite, status, added_at, width, height)
    VALUES (1, ?, ?, ?, 1, 1, ?, 'jpg', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 300, 200)`)
    .run(path.join(TMP, 'x', `${n}.jpg`), file || `IMG_${n}.jpg`, folder, `h${n}`, `${at}.000Z`, at, cc, city, lat, lon, camera, make, favorite, status, added)
    .lastInsertRowid);
}

module.exports = { TMP, photo, newProject, api, add, getDb, url: (p) => base + p };
